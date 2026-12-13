package browser

import (
	"context"
	"encoding/base64"
	"errors"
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

type vncSession struct {
	id        string
	ctx       context.Context
	cancel    context.CancelFunc
	frames    chan string
	mu        sync.Mutex
	conn      net.Conn
	closeSent atomic.Bool
}

func (s *vncSession) stop() {
	s.cancel()
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	s.mu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
}

type vncRelay struct {
	ctx          context.Context
	onBeforeDial func(context.Context) error
	dial         func(context.Context) (net.Conn, error)
	send         func(nativeBrowserFrame) error
	mu           sync.Mutex
	sessions     map[string]*vncSession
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
		sessions: make(map[string]*vncSession),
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
		if _, exists := relay.sessions[frame.ID]; exists {
			relay.mu.Unlock()
			return nil
		}
		if len(relay.sessions) >= vncMaxSessions {
			relay.mu.Unlock()
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: frame.ID, Error: "VNC viewer limit reached"})
			return nil
		}
		sCtx, sCancel := context.WithCancel(relay.ctx)
		s := &vncSession{id: frame.ID, ctx: sCtx, cancel: sCancel, frames: make(chan string, vncSessionQueueSize)}
		relay.sessions[frame.ID] = s
		relay.wg.Add(1)
		relay.mu.Unlock()
		go relay.runSession(s)
		return nil
	case "vnc-data":
		relay.mu.Lock()
		s := relay.sessions[frame.ID]
		relay.mu.Unlock()
		if s == nil {
			return nil
		}
		select {
		case s.frames <- frame.Data:
		default:
			relay.closeSession(frame.ID, "VNC viewer queue full")
		}
		return nil
	case "vnc-close":
		relay.closeSession(frame.ID, "")
		return nil
	default:
		return errors.New("unexpected VNC relay frame")
	}
}

func (relay *vncRelay) sendClose(s *vncSession, errText string) {
	if !s.closeSent.Swap(true) {
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: s.id, Error: errText})
	}
}

func (relay *vncRelay) removeSession(s *vncSession) {
	relay.mu.Lock()
	if relay.sessions[s.id] == s {
		delete(relay.sessions, s.id)
	}
	relay.mu.Unlock()
}

func (relay *vncRelay) closeSession(id, errText string) {
	relay.mu.Lock()
	s, ok := relay.sessions[id]
	if ok {
		delete(relay.sessions, id)
	}
	relay.mu.Unlock()
	if !ok {
		return
	}
	if errText != "" {
		relay.sendClose(s, errText)
	}
	s.stop()
}

func (relay *vncRelay) runSession(s *vncSession) {
	defer relay.wg.Done()
	defer func() {
		relay.removeSession(s)
		s.stop()
	}()
	if relay.onBeforeDial != nil {
		if err := relay.onBeforeDial(s.ctx); err != nil {
			relay.sendClose(s, err.Error())
			return
		}
	}
	conn, err := relay.dial(s.ctx)
	if err != nil {
		if s.ctx.Err() == nil {
			relay.sendClose(s, "virtual desktop VNC is not running")
		}
		return
	}
	s.mu.Lock()
	if s.ctx.Err() != nil {
		s.mu.Unlock()
		_ = conn.Close()
		return
	}
	s.conn = conn
	s.mu.Unlock()

	if relay.send(nativeBrowserFrame{Type: "vnc-ready", ID: s.id}) != nil {
		return
	}

	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer func() {
			s.stop()
			relay.sendClose(s, "")
		}()
		buf := make([]byte, vncMaxChunkBytes)
		for s.ctx.Err() == nil {
			n, err := conn.Read(buf)
			if n > 0 {
				if relay.send(nativeBrowserFrame{
					Type: "vnc-data", ID: s.id,
					Data: base64.StdEncoding.EncodeToString(buf[:n]),
				}) != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	defer func() {
		s.stop()
		<-readDone
	}()

	for {
		select {
		case <-s.ctx.Done():
			return
		case encoded := <-s.frames:
			if s.ctx.Err() != nil {
				return
			}
			raw, err := base64.StdEncoding.DecodeString(encoded)
			if err != nil {
				return
			}
			if len(raw) == 0 {
				continue
			}
			_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if _, err := conn.Write(raw); err != nil {
				return
			}
		}
	}
}

func (relay *vncRelay) closeAll() {
	relay.mu.Lock()
	list := make([]*vncSession, 0, len(relay.sessions))
	for id, s := range relay.sessions {
		list = append(list, s)
		delete(relay.sessions, id)
	}
	relay.mu.Unlock()
	for _, s := range list {
		s.stop()
	}
	relay.wg.Wait()
}
