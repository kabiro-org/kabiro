package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func mustOK(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func check(t testing.TB, ok bool, args ...any) {
	t.Helper()
	if !ok {
		t.Fatal(args...)
	}
}

func checkf(t testing.TB, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}

func awaitSig(t testing.TB, ch <-chan struct{}, d time.Duration, msg string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(d):
		t.Fatal(msg)
	}
}

func TestAgentDesktopDriverCommandMapping(t *testing.T) {
	driver := newAgentDesktopDriver(":99", "qa-session")
	if driver.Name() != "agent-desktop" {
		t.Fatalf("unexpected driver name: %s", driver.Name())
	}
	for _, tc := range []struct {
		name, tool, raw string
		want            []string
	}{
		{"snapshot interactive default", "desktop_snapshot", `{"app":"Chromium"}`, []string{"--headed", "--session", "qa-session", "snapshot", "--app", "Chromium", "-i", "--compact"}},
		{"click by ref", "desktop_click", `{"ref":"@s1:e4"}`, []string{"--headed", "--session", "qa-session", "click", "@s1:e4"}},
		{"double click by ref", "desktop_click", `{"ref":"@s1:e4","double":true}`, []string{"--headed", "--session", "qa-session", "double-click", "@s1:e4"}},
		{"click by xy coordinates", "desktop_click", `{"x":320,"y":180,"button":"right"}`, []string{"--headed", "--session", "qa-session", "mouse-click", "--xy", "320,180", "--button", "right"}},
		{"type into ref", "desktop_type", `{"ref":"@s1:e9","text":"hello"}`, []string{"--headed", "--session", "qa-session", "type", "@s1:e9", "hello"}},
		{"scroll down", "desktop_scroll", `{"direction":"down","amount":5}`, []string{"--headed", "--session", "qa-session", "scroll", "--direction", "down", "--amount", "5"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := driver.commandArgs(tc.tool, json.RawMessage(tc.raw))
			mustOK(t, err)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDesktopX11CaptureArgsDrawMouseAndFeedImage2Pipe(t *testing.T) {
	grabArgs, encodeArgs := desktopX11CaptureArgs(":99")
	grab, encode := strings.Join(grabArgs, " "), strings.Join(encodeArgs, " ")
	if !strings.Contains(grab, "-f x11grab") || !strings.Contains(grab, "-draw_mouse 1") || !strings.Contains(grab, ":99.0") || !strings.Contains(grab, "-compression_level 0") {
		t.Fatalf("expected low-CPU x11grab with visible cursor on :99.0, got: %s", grab)
	}
	if !strings.Contains(encode, "-f image2pipe") || !strings.Contains(encode, "-vcodec png") || !strings.Contains(encode, "-vcodec libvpx -deadline realtime -cpu-used 8") {
		t.Fatalf("expected fast realtime VP8 encoder fed by PNG image2pipe, got: %s", encode)
	}
}

func TestTerminalCastRecorderEmitsValidAsciicastV2(t *testing.T) {
	rec := newTerminalCastRecorder(100, 30, "CLI QA")
	t0 := rec.started
	mustOK(t, rec.WriteOutput(t0.Add(250*time.Millisecond), "$ curl /api/ping\r\n"))
	mustOK(t, rec.WriteOutput(t0.Add(750*time.Millisecond), "200 OK\r\n"))
	lines := strings.Split(strings.TrimSpace(string(rec.Bytes())), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected header + 2 events, got %d lines", len(lines))
	}
	var header map[string]any
	mustOK(t, json.Unmarshal([]byte(lines[0]), &header))
	if header["version"] != float64(2) || header["width"] != float64(100) || header["title"] != "CLI QA" {
		t.Fatalf("unexpected header: %v", header)
	}
	var event []any
	mustOK(t, json.Unmarshal([]byte(lines[2]), &event))
	if event[0] != 0.75 || event[1] != "o" || event[2] != "200 OK\r\n" {
		t.Fatalf("unexpected second event: %v", event)
	}
}

func TestExtractBrowserActionCoordinates(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		x, y int
		ok   bool
	}{
		{`{"structuredContent":{"bounds":{"x":100,"y":200,"width":80,"height":40}}}`, 140, 300, true},
		{`{"structuredContent":{"x":320,"y":120}}`, 320, 200, true},
		{`{"content":[]}`, 0, 0, false},
	} {
		x, y, ok := extractBrowserActionCoordinates(json.RawMessage(tc.raw))
		if ok != tc.ok || x != tc.x || y != tc.y {
			t.Fatalf("extractBrowserActionCoordinates(%s) = (%d,%d,%v), want (%d,%d,%v)", tc.raw, x, y, ok, tc.x, tc.y, tc.ok)
		}
	}
}

func TestDesktopSessionStateAtomicPersistenceAndEnv(t *testing.T) {
	path := filepath.Join(t.TempDir(), "desktop-display.json")
	want := desktopSessionState{Display: ":99", DBusAddress: "unix:path=/tmp/kabiro-dbus-session.sock", AgentSessionID: "run-12345", RFBAddress: "127.0.0.1:5900"}
	mustOK(t, writeDesktopSessionState(path, want))
	got, ok := readDesktopSessionState(path)
	if !ok || got != want {
		t.Fatalf("readDesktopSessionState = (%+v, %v), want (%+v, true)", got, ok, want)
	}
	env := got.env()
	for _, entry := range []string{"DISPLAY=:99", "ACCESSIBILITY_ENABLED=1", "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/kabiro-dbus-session.sock", "AGENT_DESKTOP_SESSION=run-12345"} {
		if !slices.Contains(env, entry) {
			t.Fatalf("desktopSessionState.env() missing %q: %v", entry, env)
		}
	}
	args, err := newAgentDesktopDriverFromState(got).commandArgs("desktop_snapshot", nil)
	mustOK(t, err)
	if !slices.Contains(args, "run-12345") {
		t.Fatalf("expected driver args to include persisted agentSessionId, got %v", args)
	}
}

func TestDesktopSessionStateRejectsMalformedFieldsAndSymlinks(t *testing.T) {
	dir := t.TempDir()
	realFile, linkPath := filepath.Join(dir, "real.json"), filepath.Join(dir, "link.json")
	mustOK(t, writeDesktopSessionState(realFile, desktopSessionState{Display: ":99", RFBAddress: "127.0.0.1:5900"}))
	mustOK(t, os.Symlink(realFile, linkPath))
	if _, ok := readDesktopSessionState(linkPath); ok {
		t.Fatal("readDesktopSessionState followed a symlink")
	}
	castTarget, castLink := filepath.Join(dir, "cast-target"), filepath.Join(dir, "cast-link")
	mustOK(t, os.WriteFile(castTarget, []byte("original"), 0600))
	mustOK(t, os.Symlink(castTarget, castLink))
	if writeFileNoFollow(castLink, []byte("overwrite"), 0600) == nil {
		t.Fatal("writeFileNoFollow wrote through a symlink")
	}
	if got, _ := os.ReadFile(castTarget); string(got) != "original" {
		t.Fatal("symlink target was modified")
	}
	for _, tc := range []struct{ name, body string }{
		{"invalid display host", `{"display":"evil:99","rfbAddress":"127.0.0.1:5900"}`},
		{"display injection", `{"display":":99\nFOO=bar","rfbAddress":"127.0.0.1:5900"}`},
		{"agentSession flag injection", `{"display":":99","agentSessionId":"--evil","rfbAddress":"127.0.0.1:5900"}`},
		{"agentSession spaces", `{"display":":99","agentSessionId":"bad id","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus non-unix", `{"display":":99","dbusAddress":"tcp:host=1.2.3.4,port=1234","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus control chars", `{"display":":99","dbusAddress":"unix:path=/tmp/sock\nEVIL=1","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus traversal", `{"display":":99","dbusAddress":"unix:path=/tmp/../etc/passwd","rfbAddress":"127.0.0.1:5900"}`},
		{"non-loopback rfb", `{"display":":99","rfbAddress":"10.0.0.1:5900"}`},
		{"unknown field", `{"display":":99","rfbAddress":"127.0.0.1:5900","extra":1}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(dir, strings.ReplaceAll(tc.name, " ", "_")+".json")
			mustOK(t, os.WriteFile(p, []byte(tc.body), 0600))
			if _, ok := readDesktopSessionState(p); ok {
				t.Fatalf("readDesktopSessionState accepted malformed state: %s", tc.body)
			}
		})
	}
}

func TestAgentDesktopDriverRejectsFlagInjection(t *testing.T) {
	driver := newAgentDesktopDriver(":99", "qa-session")
	for _, tc := range []struct{ name, tool, raw string }{
		{"snapshot app flag", "desktop_snapshot", `{"app":"--exec"}`},
		{"snapshot windowId flag", "desktop_snapshot", `{"windowId":"-w"}`},
		{"click ref flag", "desktop_click", `{"ref":"--help"}`},
		{"click invalid button", "desktop_click", `{"x":10,"y":20,"button":"--bad"}`},
		{"click negative coords", "desktop_click", `{"x":-5,"y":10}`},
		{"type ref flag", "desktop_type", `{"ref":"--bad","text":"hello"}`},
		{"press key flag", "desktop_press_key", `{"key":"--version"}`},
		{"scroll invalid direction", "desktop_scroll", `{"direction":"--up"}`},
		{"scroll ref flag", "desktop_scroll", `{"direction":"down","ref":"-r"}`},
		{"screenshot windowId flag", "desktop_screenshot", `{"windowId":"--all"}`},
		{"launch app flag", "desktop_launch", `{"app":"--evil"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := driver.commandArgs(tc.tool, json.RawMessage(tc.raw)); err == nil {
				t.Fatalf("expected flag injection to be rejected, got args %v", got)
			}
		})
	}
	if got, err := newAgentDesktopDriver(":99", "--evil-session").commandArgs("desktop_snapshot", nil); err == nil {
		t.Fatalf("expected invalid session ID to be rejected, got %v", got)
	}
	got, err := driver.commandArgs("desktop_type", json.RawMessage(`{"ref":"@s1:e9","text":"--dash"}`))
	mustOK(t, err)
	if !slices.Equal(got, []string{"--headed", "--session", "qa-session", "type", "--", "@s1:e9", "--dash"}) {
		t.Fatalf("got %v", got)
	}
}

func TestDesktopSubprocessesApplyPrepareHookAndCapOutput(t *testing.T) {
	origPrepare := prepareDesktopProcess
	t.Cleanup(func() { prepareDesktopProcess = origPrepare })
	prepareCalled := 0
	prepareDesktopProcess = func(*exec.Cmd) error { prepareCalled++; return errors.New("drop privilege failed") }
	if _, err := runDisposableShell(context.Background(), nil, json.RawMessage(`{"command":"echo should-not-run"}`)); err == nil || prepareCalled != 1 {
		t.Fatalf("runDisposableShell must fail closed on prepare error: calls=%d", prepareCalled)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-agent-desktop")
	mustOK(t, os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0755))
	driver := newAgentDesktopDriver(":99", "qa-session")
	driver.binary = fakeBin
	if _, err := driver.Execute(context.Background(), "desktop_snapshot", nil); err == nil || prepareCalled != 2 {
		t.Fatalf("agentDesktopDriver.Execute must fail closed on prepare error: calls=%d", prepareCalled)
	}
	prepareDesktopProcess = func(*exec.Cmd) error { prepareCalled++; return nil }
	res, err := runDisposableShell(context.Background(), nil, json.RawMessage(`{"command":"dd if=/dev/zero bs=4096 count=128 2>/dev/null | tr '\\0' 'A'"}`))
	mustOK(t, err)
	var parsed struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	mustOK(t, json.Unmarshal([]byte(res), &parsed))
	if !strings.HasSuffix(parsed.Output, "\n[output truncated]\n") || len(parsed.Output) > desktopShellMaxBytes+len("\n[output truncated]\n") {
		t.Fatalf("unexpected runaway output: len=%d", len(parsed.Output))
	}
	tmp := t.TempDir()
	realDir, symDir := filepath.Join(tmp, "real"), filepath.Join(tmp, "sym")
	mustOK(t, os.Mkdir(realDir, 0700))
	mustOK(t, os.Symlink(realDir, symDir))
	if _, err := runDisposableShellInDir(context.Background(), nil, symDir, json.RawMessage(`{"command":"pwd"}`)); err == nil {
		t.Fatal("runDisposableShellInDir followed a symlink sandbox directory")
	}
	if out, err := driver.Execute(context.Background(), "desktop_snapshot", nil); err != nil || strings.TrimSpace(string(out)) != "ok" {
		t.Fatalf("agentDesktopDriver.Execute = (%q, %v)", string(out), err)
	}
}

func rfbCutText(payload []byte) []byte {
	cut := make([]byte, 8+len(payload))
	cut[0] = 6
	binary.BigEndian.PutUint32(cut[4:8], uint32(len(payload)))
	copy(cut[8:], payload)
	return cut
}

func TestRFBReadOnlyFilterDropsInputButKeepsFramebufferNegotiation(t *testing.T) {
	var filter rfbReadOnlyFilter
	var stream bytes.Buffer
	fbu := []byte{3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0}
	enc := []byte{2, 0, 0, 1, 0, 0, 0, 7}
	stream.Write(append([]byte("RFB 003.008\n"), 1, 1))
	stream.Write(fbu)
	stream.Write([]byte{4, 1, 0, 0, 0, 0, 0, 'a'})
	stream.Write([]byte{5, 1, 0, 100, 0, 200})
	stream.Write(rfbCutText([]byte("clip")))
	stream.Write(enc)
	var filtered bytes.Buffer
	for _, b := range stream.Bytes() {
		out, err := filter.Filter([]byte{b})
		mustOK(t, err)
		filtered.Write(out)
	}
	want := append(append(append([]byte("RFB 003.008\n"), 1, 1), fbu...), enc...)
	if !bytes.Equal(filtered.Bytes(), want) {
		t.Fatalf("filtered bytes mismatch:\ngot:  %x\nwant: %x", filtered.Bytes(), want)
	}
}

func TestRFBReadOnlyFilterFailsClosedOnUnknownMessage(t *testing.T) {
	var filter rfbReadOnlyFilter
	if _, err := filter.Filter(append([]byte("RFB 003.008\n"), 1, 1, 250)); err == nil {
		t.Fatal("expected unknown RFB extension message to fail closed in read-only mode")
	}
}

func TestRFBReadOnlyFilterCompactsAndCapsPendingBuffer(t *testing.T) {
	var filter rfbReadOnlyFilter
	payload := append(append(append([]byte("RFB 003.008\n"), 1, 1), rfbCutText(make([]byte, 4096))...), 3)
	_, err := filter.Filter(payload)
	mustOK(t, err)
	if len(filter.pending) != 1 || cap(filter.pending) > 64 {
		t.Fatalf("expected compacted pending tail, got len=%d cap=%d", len(filter.pending), cap(filter.pending))
	}
	_, err = filter.Filter(make([]byte, 9))
	mustOK(t, err)
	if filter.pending != nil {
		t.Fatalf("expected nil pending slice when drained, got len=%d cap=%d", len(filter.pending), cap(filter.pending))
	}
	if _, err := filter.Filter(make([]byte, vncMaxFilterPendingBytes+1)); err == nil {
		t.Fatal("expected oversized filter chunk to be rejected")
	}
}

func TestVNCRelayBridgesInteractiveAndEnforcesReadOnly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()
	ready := make(chan struct{}, 1)
	dataCh := make(chan []byte, 4)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		switch frame.Type {
		case "vnc-ready":
			ready <- struct{}{}
		case "vnc-data":
			decoded, _ := base64.StdEncoding.DecodeString(frame.Data)
			dataCh <- decoded
		}
		return nil
	})
	relay.dial = func(context.Context) (net.Conn, error) { return clientSide, nil }
	defer relay.closeAll()
	mustOK(t, relay.handle(nativeBrowserFrame{Type: "vnc-open", ID: "stream-ro", ReadOnly: true}))
	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for vnc-ready")
	}
	go func() { _, _ = serverSide.Write([]byte("RFB 003.008\n")) }()
	select {
	case got := <-dataCh:
		if string(got) != "RFB 003.008\n" {
			t.Fatalf("unexpected banner: %q", string(got))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for vnc-data")
	}
	fbu := []byte{3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0}
	clientPayload := append(append(append([]byte("RFB 003.008\n"), 1, 1), []byte{5, 1, 0, 50, 0, 50}...), fbu...)
	received := make(chan []byte, 1)
	go func() { buf := make([]byte, 24); _, _ = serverSide.Read(buf); received <- buf }()
	mustOK(t, relay.handle(nativeBrowserFrame{Type: "vnc-data", ID: "stream-ro", Data: base64.StdEncoding.EncodeToString(clientPayload)}))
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
	var beforeCalls int
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-close" && frame.Error != "" {
			mu.Lock()
			errorsSeen = append(errorsSeen, frame.Error)
			mu.Unlock()
		}
		return nil
	})
	relay.onBeforeDial = func(context.Context) error { mu.Lock(); beforeCalls++; mu.Unlock(); return nil }
	relay.dial = func(context.Context) (net.Conn, error) {
		a, b := net.Pipe()
		go func() {
			defer a.Close()
			for buf := make([]byte, 64); ; {
				if _, err := a.Read(buf); err != nil {
					return
				}
			}
		}()
		return b, nil
	}
	defer relay.closeAll()
	for i := range vncMaxSessions {
		mustOK(t, relay.handle(nativeBrowserFrame{Type: "vnc-open", ID: "s-" + string(rune('a'+i))}))
	}
	mustOK(t, relay.handle(nativeBrowserFrame{Type: "vnc-open", ID: "overflow", ReadOnly: true}))
	mu.Lock()
	gotErrors, gotBefore := append([]string(nil), errorsSeen...), beforeCalls
	mu.Unlock()
	if gotBefore != vncMaxSessions || len(gotErrors) != 1 || gotErrors[0] != "VNC viewer limit reached" {
		t.Fatalf("limit enforcement mismatch: before=%d errors=%v", gotBefore, gotErrors)
	}
	var wg sync.WaitGroup
	for i := range vncMaxSessions {
		id := "s-" + string(rune('a'+i))
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = relay.handle(nativeBrowserFrame{Type: "vnc-data", ID: id, Data: base64.StdEncoding.EncodeToString([]byte{3, 0, 0, 0, 0, 0, 0, 10, 0, 10})})
		}()
		go func() { defer wg.Done(); _ = relay.handle(nativeBrowserFrame{Type: "vnc-close", ID: id}) }()
	}
	wg.Wait()
}

func TestVNCRelayDispatchIsNonBlockingOrderedAndBoundsConcurrentOpens(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dialStarted, releaseDial := make(chan struct{}), make(chan struct{})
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
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "ordered-1"}))
	<-dialStarted
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: "ordered-1", Data: base64.StdEncoding.EncodeToString([]byte("RFB 003.008\n"))}))
	gotData := make(chan []byte, 1)
	go func() { buf := make([]byte, 12); _, _ = serverSide.Read(buf); gotData <- buf }()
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

	raceCtx, raceCancel := context.WithCancel(context.Background())
	defer raceCancel()
	gate := make(chan struct{})
	raceRelay := newVNCRelay(raceCtx, "", func(nativeBrowserFrame) error { return nil })
	raceRelay.dial = func(context.Context) (net.Conn, error) {
		<-gate
		a, b := net.Pipe()
		go func() { _, _ = a.Read(make([]byte, 16)); _ = a.Close() }()
		return b, nil
	}
	defer raceRelay.closeAll()
	var wg sync.WaitGroup
	for i := range vncMaxSessions + 4 {
		wg.Add(1)
		id := "race-" + string(rune('a'+i))
		go func() { defer wg.Done(); _ = raceRelay.open(id, false) }()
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
