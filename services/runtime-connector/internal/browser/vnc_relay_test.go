package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"net"
	"sync"
	"testing"
	"time"
)

func TestRFBReadOnlyFilterDropsInputButKeepsFramebufferNegotiation(t *testing.T) {
	var filter rfbReadOnlyFilter
	var stream bytes.Buffer
	// Handshake: RFB 3.8 + SecurityType None (1) + ClientInit shared (1)
	stream.WriteString("RFB 003.008\n")
	stream.WriteByte(1)
	stream.WriteByte(1)
	// FramebufferUpdateRequest (type 3, 10 bytes) -> MUST PASS
	fbu := []byte{3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0}
	stream.Write(fbu)
	// KeyEvent (type 4, 8 bytes) -> MUST DROP
	stream.Write([]byte{4, 1, 0, 0, 0, 0, 0, 'a'})
	// PointerEvent (type 5, 6 bytes) -> MUST DROP
	stream.Write([]byte{5, 1, 0, 100, 0, 200})
	// ClientCutText (type 6, 8 + 4 bytes) -> MUST DROP
	cut := make([]byte, 12)
	cut[0] = 6
	binary.BigEndian.PutUint32(cut[4:8], 4)
	copy(cut[8:], "clip")
	stream.Write(cut)
	// SetEncodings (type 2, 1 encoding = 8 bytes) -> MUST PASS
	enc := []byte{2, 0, 0, 1, 0, 0, 0, 7}
	stream.Write(enc)

	// Feed byte-by-byte to verify split-packet framing safety.
	var filtered bytes.Buffer
	for _, b := range stream.Bytes() {
		out, err := filter.Filter([]byte{b})
		if err != nil {
			t.Fatalf("unexpected filter error: %v", err)
		}
		filtered.Write(out)
	}

	var want bytes.Buffer
	want.WriteString("RFB 003.008\n")
	want.WriteByte(1)
	want.WriteByte(1)
	want.Write(fbu)
	want.Write(enc)
	if !bytes.Equal(filtered.Bytes(), want.Bytes()) {
		t.Fatalf("filtered bytes mismatch:\ngot:  %x\nwant: %x", filtered.Bytes(), want.Bytes())
	}
}

func TestRFBReadOnlyFilterFailsClosedOnUnknownMessage(t *testing.T) {
	var filter rfbReadOnlyFilter
	init := append([]byte("RFB 003.008\n"), 1, 1, 250)
	if _, err := filter.Filter(init); err == nil {
		t.Fatal("expected unknown RFB extension message to fail closed in read-only mode")
	}
}

func TestVNCRelayBridgesInteractiveAndEnforcesReadOnly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()

	var mu sync.Mutex
	var frames []nativeBrowserFrame
	ready := make(chan struct{}, 1)
	dataCh := make(chan []byte, 4)

	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		mu.Lock()
		frames = append(frames, frame)
		mu.Unlock()
		switch frame.Type {
		case "vnc-ready":
			ready <- struct{}{}
		case "vnc-data":
			decoded, _ := base64.StdEncoding.DecodeString(frame.Data)
			dataCh <- decoded
		}
		return nil
	})
	relay.dial = func(context.Context) (net.Conn, error) {
		return clientSide, nil
	}
	defer relay.closeAll()

	if err := relay.handle(nativeBrowserFrame{Type: "vnc-open", ID: "stream-ro", ReadOnly: true}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for vnc-ready")
	}

	// Server sends RFB banner -> must reach Kabiro as vnc-data
	go func() {
		_, _ = serverSide.Write([]byte("RFB 003.008\n"))
	}()
	select {
	case got := <-dataCh:
		if string(got) != "RFB 003.008\n" {
			t.Fatalf("unexpected banner: %q", string(got))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for vnc-data")
	}

	// Client sends handshake + PointerEvent (dropped) + FramebufferUpdateRequest (kept)
	var clientPayload bytes.Buffer
	clientPayload.WriteString("RFB 003.008\n")
	clientPayload.WriteByte(1)
	clientPayload.WriteByte(1)
	clientPayload.Write([]byte{5, 1, 0, 50, 0, 50})
	fbu := []byte{3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0}
	clientPayload.Write(fbu)

	received := make(chan []byte, 1)
	go func() {
		buf := make([]byte, 24)
		_, _ = serverSide.Read(buf)
		received <- buf
	}()

	if err := relay.handle(nativeBrowserFrame{
		Type: "vnc-data",
		ID:   "stream-ro",
		Data: base64.StdEncoding.EncodeToString(clientPayload.Bytes()),
	}); err != nil {
		t.Fatal(err)
	}

	select {
	case got := <-received:
		want := append(append([]byte("RFB 003.008\n"), 1, 1), fbu...)
		if !bytes.Equal(got, want) {
			t.Fatalf("read-only relay leaked pointer event:\ngot:  %x\nwant: %x", got, want)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for filtered client bytes")
	}
}

func TestVNCRelayEnforcesMaxSessionsAndRapidCloseWithoutRace(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	var errorsSeen []string
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-close" && frame.Error != "" {
			mu.Lock()
			errorsSeen = append(errorsSeen, frame.Error)
			mu.Unlock()
		}
		return nil
	})
	var beforeCalls int
	relay.onBeforeDial = func(context.Context) error {
		mu.Lock()
		beforeCalls++
		mu.Unlock()
		return nil
	}
	relay.dial = func(context.Context) (net.Conn, error) {
		a, b := net.Pipe()
		go func() {
			defer a.Close()
			buf := make([]byte, 64)
			for {
				if _, err := a.Read(buf); err != nil {
					return
				}
			}
		}()
		return b, nil
	}
	defer relay.closeAll()

	for i := range vncMaxSessions {
		id := "s-" + string(rune('a'+i))
		if err := relay.handle(nativeBrowserFrame{Type: "vnc-open", ID: id, ReadOnly: false}); err != nil {
			t.Fatal(err)
		}
	}
	// 5th stream exceeds vncMaxSessions and returns a clean vnc-close error.
	if err := relay.handle(nativeBrowserFrame{Type: "vnc-open", ID: "overflow", ReadOnly: true}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	gotErrors := append([]string(nil), errorsSeen...)
	gotBefore := beforeCalls
	mu.Unlock()
	if gotBefore != vncMaxSessions {
		t.Fatalf("expected onBeforeDial called %d times, got %d", vncMaxSessions, gotBefore)
	}
	if len(gotErrors) != 1 || gotErrors[0] != "VNC viewer limit reached" {
		t.Fatalf("expected viewer limit error, got %v", gotErrors)
	}
	// Rapid concurrent close + write must not race.
	var wg sync.WaitGroup
	for i := range vncMaxSessions {
		id := "s-" + string(rune('a'+i))
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = relay.handle(nativeBrowserFrame{
				Type: "vnc-data",
				ID:   id,
				Data: base64.StdEncoding.EncodeToString([]byte{3, 0, 0, 0, 0, 0, 0, 10, 0, 10}),
			})
		}()
		go func() {
			defer wg.Done()
			_ = relay.handle(nativeBrowserFrame{Type: "vnc-close", ID: id})
		}()
	}
	wg.Wait()
}

func TestRFBReadOnlyFilterCompactsAndCapsPendingBuffer(t *testing.T) {
	var filter rfbReadOnlyFilter
	// Complete handshake + 4 KiB ClientCutText + 1 trailing byte of next FramebufferUpdateRequest.
	payload := append([]byte("RFB 003.008\n"), 1, 1)
	cut := make([]byte, 8+4096)
	cut[0] = 6
	binary.BigEndian.PutUint32(cut[4:8], 4096)
	payload = append(payload, cut...)
	payload = append(payload, 3) // first byte of incomplete FramebufferUpdateRequest
	if _, err := filter.Filter(payload); err != nil {
		t.Fatalf("unexpected filter error: %v", err)
	}
	if len(filter.pending) != 1 || cap(filter.pending) > 64 {
		t.Fatalf("expected compacted pending tail, got len=%d cap=%d", len(filter.pending), cap(filter.pending))
	}
	// Finish FramebufferUpdateRequest -> pending must reset to nil.
	if _, err := filter.Filter(make([]byte, 9)); err != nil {
		t.Fatalf("unexpected filter error: %v", err)
	}
	if filter.pending != nil {
		t.Fatalf("expected nil pending slice when drained, got len=%d cap=%d", len(filter.pending), cap(filter.pending))
	}
	// Oversized pending input must fail before allocating unbounded memory.
	oversize := make([]byte, vncMaxFilterPendingBytes+1)
	if _, err := filter.Filter(oversize); err == nil {
		t.Fatal("expected oversized filter chunk to be rejected")
	}
}

func TestVNCRelayDispatchIsNonBlockingOrderedAndBoundsConcurrentOpens(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. Dispatch must not block caller on slow dial, and must preserve vnc-open -> vnc-data ordering.
	dialStarted := make(chan struct{})
	releaseDial := make(chan struct{})
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()

	readyCh := make(chan string, 8)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-ready" {
			readyCh <- frame.ID
		}
		return nil
	})
	relay.dial = func(dialCtx context.Context) (net.Conn, error) {
		close(dialStarted)
		select {
		case <-releaseDial:
			return clientSide, nil
		case <-dialCtx.Done():
			return nil, dialCtx.Err()
		}
	}
	defer relay.closeAll()

	if err := relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "ordered-1", ReadOnly: false}); err != nil {
		t.Fatal(err)
	}
	<-dialStarted
	// Enqueue data BEFORE dial completes; it must be delivered after open finishes.
	if err := relay.dispatch(nativeBrowserFrame{
		Type: "vnc-data", ID: "ordered-1",
		Data: base64.StdEncoding.EncodeToString([]byte("RFB 003.008\n")),
	}); err != nil {
		t.Fatal(err)
	}
	gotData := make(chan []byte, 1)
	go func() {
		buf := make([]byte, 12)
		_, _ = serverSide.Read(buf)
		gotData <- buf
	}()
	close(releaseDial)
	select {
	case id := <-readyCh:
		if id != "ordered-1" {
			t.Fatalf("unexpected ready id: %s", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async vnc-ready")
	}
	select {
	case b := <-gotData:
		if string(b) != "RFB 003.008\n" {
			t.Fatalf("ordered vnc-data lost or corrupted: %q", string(b))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ordered vnc-data")
	}

	// 2. Concurrent open() racing past vncMaxSessions must re-check under lock and close excess conns.
	raceCtx, raceCancel := context.WithCancel(context.Background())
	defer raceCancel()
	gate := make(chan struct{})
	var mu sync.Mutex
	var closedExcess int
	raceRelay := newVNCRelay(raceCtx, "", func(frame nativeBrowserFrame) error { return nil })
	raceRelay.dial = func(context.Context) (net.Conn, error) {
		<-gate
		a, b := net.Pipe()
		go func() {
			buf := make([]byte, 16)
			_, _ = a.Read(buf)
			_ = a.Close()
			mu.Lock()
			closedExcess++
			mu.Unlock()
		}()
		return b, nil
	}
	defer raceRelay.closeAll()
	var wg sync.WaitGroup
	const racers = vncMaxSessions + 4
	for i := range racers {
		wg.Add(1)
		id := "race-" + string(rune('a'+i))
		go func() {
			defer wg.Done()
			_ = raceRelay.open(id, false)
		}()
	}
	time.Sleep(20 * time.Millisecond)
	close(gate)
	wg.Wait()
	raceRelay.mu.Lock()
	active := len(raceRelay.sessions)
	raceRelay.mu.Unlock()
	if active != vncMaxSessions {
		t.Fatalf("concurrent open exceeded vncMaxSessions: got %d, want %d", active, vncMaxSessions)
	}
}
