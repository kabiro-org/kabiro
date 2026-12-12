package browser

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultVNCAddress   = "127.0.0.1:5900"
	vncMaxChunkBytes    = 128 << 10
	vncMaxSessions      = 4
	vncDialTimeout      = 3 * time.Second
	vncSessionQueueSize = 64
)

type vncStream struct {
	id        string
	conn      net.Conn
	cancel    context.CancelFunc
	closeSent atomic.Bool
}

type vncSessionQueue struct {
	ctx    context.Context
	cancel context.CancelFunc
	frames chan nativeBrowserFrame
}

type vncRelay struct {
	ctx          context.Context
	onBeforeDial func(context.Context) error
	dial         func(context.Context) (net.Conn, error)
	send         func(nativeBrowserFrame) error
	mu           sync.Mutex
	sessions     map[string]*vncStream
	dialing      map[string]context.CancelFunc
	queues       map[string]*vncSessionQueue
	wg           sync.WaitGroup
}

func newVNCRelay(ctx context.Context, addr string, send func(nativeBrowserFrame) error) *vncRelay {
	target := addr
	if target == "" {
		target = defaultVNCAddress
	}
	return &vncRelay{
		ctx: ctx,
		dial: func(dialCtx context.Context) (net.Conn, error) {
			conn, err := (&net.Dialer{Timeout: vncDialTimeout}).DialContext(dialCtx, "tcp", target)
			if err == nil {
				if tcp, ok := conn.(*net.TCPConn); ok {
					_ = tcp.SetNoDelay(true)
				}
			}
			return conn, err
		},
		send:     send,
		sessions: make(map[string]*vncStream),
		dialing:  make(map[string]context.CancelFunc),
		queues:   make(map[string]*vncSessionQueue),
	}
}

// dispatch schedules VNC frames off the caller's WebSocket read loop while
// preserving strict per-session FIFO ordering across vnc-open and vnc-data.
func (relay *vncRelay) dispatch(frame nativeBrowserFrame) error {
	switch frame.Type {
	case "vnc-open":
		if frame.ID == "" {
			return errors.New("VNC stream requires an ID")
		}
		relay.mu.Lock()
		if _, exists := relay.queues[frame.ID]; exists {
			relay.mu.Unlock()
			return nil
		}
		if len(relay.sessions) >= vncMaxSessions || len(relay.queues) >= vncMaxSessions*2 {
			relay.mu.Unlock()
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: frame.ID, Error: "VNC viewer limit reached"})
			return nil
		}
		qCtx, qCancel := context.WithCancel(relay.ctx)
		q := &vncSessionQueue{ctx: qCtx, cancel: qCancel, frames: make(chan nativeBrowserFrame, vncSessionQueueSize)}
		q.frames <- frame
		relay.queues[frame.ID] = q
		relay.wg.Add(1)
		relay.mu.Unlock()
		go relay.runSessionQueue(frame.ID, q)
		return nil
	case "vnc-data":
		relay.mu.Lock()
		q := relay.queues[frame.ID]
		relay.mu.Unlock()
		if q == nil {
			return nil
		}
		select {
		case q.frames <- frame:
			return nil
		default:
			relay.stopQueue(frame.ID)
			relay.closeStream(frame.ID)
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: frame.ID, Error: "VNC viewer queue full"})
			return nil
		}
	case "vnc-close":
		relay.stopQueue(frame.ID)
		relay.closeStream(frame.ID)
		return nil
	default:
		return errors.New("unexpected VNC relay frame")
	}
}

func (relay *vncRelay) stopQueue(id string) {
	relay.mu.Lock()
	q, ok := relay.queues[id]
	if ok {
		delete(relay.queues, id)
	}
	relay.mu.Unlock()
	if ok {
		q.cancel()
	}
}

func (relay *vncRelay) runSessionQueue(id string, q *vncSessionQueue) {
	defer relay.wg.Done()
	defer func() {
		relay.mu.Lock()
		if relay.queues[id] == q {
			delete(relay.queues, id)
		}
		relay.mu.Unlock()
		q.cancel()
	}()
	for {
		select {
		case <-q.ctx.Done():
			return
		case frame := <-q.frames:
			if q.ctx.Err() != nil {
				return
			}
			if frame.Type == "vnc-open" {
				if err := relay.openWithContext(q.ctx, frame.ID); err != nil {
					return
				}
				relay.mu.Lock()
				_, active := relay.sessions[id]
				relay.mu.Unlock()
				if !active {
					return
				}
				continue
			}
			if err := relay.handle(frame); err != nil {
				return
			}
		}
	}
}

func (relay *vncRelay) handle(frame nativeBrowserFrame) error {
	switch frame.Type {
	case "vnc-open":
		return relay.open(frame.ID)
	case "vnc-data":
		return relay.write(frame.ID, frame.Data)
	case "vnc-close":
		relay.closeStream(frame.ID)
		return nil
	default:
		return errors.New("unexpected VNC relay frame")
	}
}

func (relay *vncRelay) open(id string) error {
	return relay.openWithContext(relay.ctx, id)
}

func (relay *vncRelay) openWithContext(parent context.Context, id string) error {
	if id == "" {
		return errors.New("VNC stream requires an ID")
	}
	streamCtx, cancel := context.WithCancel(parent)
	relay.mu.Lock()
	if len(relay.sessions) >= vncMaxSessions {
		relay.mu.Unlock()
		cancel()
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: "VNC viewer limit reached"})
		return nil
	}
	if _, exists := relay.sessions[id]; exists {
		relay.mu.Unlock()
		cancel()
		return nil
	}
	if _, inFlight := relay.dialing[id]; inFlight {
		relay.mu.Unlock()
		cancel()
		return nil
	}
	relay.dialing[id] = cancel
	relay.mu.Unlock()

	clearDialing := func() {
		relay.mu.Lock()
		delete(relay.dialing, id)
		relay.mu.Unlock()
	}

	if relay.onBeforeDial != nil {
		if err := relay.onBeforeDial(streamCtx); err != nil {
			clearDialing()
			cancel()
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: err.Error()})
			return nil
		}
	}
	conn, err := relay.dial(streamCtx)
	if err != nil {
		clearDialing()
		cancel()
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: "virtual desktop VNC is not running"})
		return nil
	}
	stream := &vncStream{id: id, conn: conn, cancel: cancel}
	relay.mu.Lock()
	delete(relay.dialing, id)
	if relay.ctx.Err() != nil || streamCtx.Err() != nil {
		relay.mu.Unlock()
		_ = conn.Close()
		cancel()
		return nil
	}
	if _, exists := relay.sessions[id]; exists {
		relay.mu.Unlock()
		_ = conn.Close()
		cancel()
		return nil
	}
	if len(relay.sessions) >= vncMaxSessions {
		relay.mu.Unlock()
		_ = conn.Close()
		cancel()
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: "VNC viewer limit reached"})
		return nil
	}
	relay.sessions[id] = stream
	relay.mu.Unlock()

	if err := relay.send(nativeBrowserFrame{Type: "vnc-ready", ID: id}); err != nil {
		relay.closeStream(id)
		return err
	}
	relay.wg.Add(1)
	go func() {
		defer relay.wg.Done()
		relay.pumpFromVNC(streamCtx, stream)
	}()
	return nil
}

func (relay *vncRelay) write(id string, encoded string) error {
	relay.mu.Lock()
	stream := relay.sessions[id]
	relay.mu.Unlock()
	if stream == nil {
		return nil
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		relay.closeStream(id)
		return nil
	}
	if len(raw) == 0 {
		return nil
	}
	_ = stream.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := stream.conn.Write(raw); err != nil {
		relay.closeStream(id)
	}
	return nil
}

func (relay *vncRelay) pumpFromVNC(ctx context.Context, stream *vncStream) {
	defer func() {
		relay.stopQueue(stream.id)
		relay.closeStream(stream.id)
		if !stream.closeSent.Swap(true) {
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: stream.id})
		}
	}()
	buf := make([]byte, vncMaxChunkBytes)
	for {
		if ctx.Err() != nil {
			return
		}
		n, err := stream.conn.Read(buf)
		if n > 0 {
			encoded := base64.StdEncoding.EncodeToString(buf[:n])
			if sendErr := relay.send(nativeBrowserFrame{Type: "vnc-data", ID: stream.id, Data: encoded}); sendErr != nil {
				return
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && ctx.Err() == nil {
				return
			}
			return
		}
	}
}

func (relay *vncRelay) closeStream(id string) {
	relay.mu.Lock()
	stream, ok := relay.sessions[id]
	if ok {
		delete(relay.sessions, id)
	}
	dialCancel, dialing := relay.dialing[id]
	if dialing {
		delete(relay.dialing, id)
	}
	relay.mu.Unlock()
	if dialing {
		dialCancel()
	}
	if ok {
		stream.cancel()
		_ = stream.conn.Close()
	}
}

func (relay *vncRelay) closeAll() {
	relay.mu.Lock()
	queues := make([]*vncSessionQueue, 0, len(relay.queues))
	for id, q := range relay.queues {
		queues = append(queues, q)
		delete(relay.queues, id)
	}
	dials := make([]context.CancelFunc, 0, len(relay.dialing))
	for id, cancel := range relay.dialing {
		dials = append(dials, cancel)
		delete(relay.dialing, id)
	}
	list := make([]*vncStream, 0, len(relay.sessions))
	for id, stream := range relay.sessions {
		list = append(list, stream)
		delete(relay.sessions, id)
	}
	relay.mu.Unlock()
	for _, q := range queues {
		q.cancel()
	}
	for _, cancel := range dials {
		cancel()
	}
	for _, stream := range list {
		stream.cancel()
		_ = stream.conn.Close()
	}
	relay.wg.Wait()
}
