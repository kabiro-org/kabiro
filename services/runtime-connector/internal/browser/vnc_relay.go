package browser

import (
	"bytes"
	"context"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	defaultVNCAddress         = "127.0.0.1:5900"
	vncMaxChunkBytes          = 128 << 10
	vncMaxSessions            = 4
	vncDialTimeout            = 3 * time.Second
	vncSessionQueueSize       = 64
	nativeBrowserBinVNCData   = byte(0x01)
	nativeBrowserBinAppData   = byte(0x02)
	nativeBrowserBinAppSocket = byte(0x03)
)

func decodeNativeBrowserBinary(raw []byte) (nativeBrowserFrame, error) {
	if len(raw) < 2 {
		return nativeBrowserFrame{}, errors.New("native Browser binary frame too short")
	}
	switch raw[0] {
	case nativeBrowserBinVNCData, nativeBrowserBinAppData:
		id, payload, err := protocol.DecodeBinaryStreamFrame(raw)
		if err != nil {
			return nativeBrowserFrame{}, err
		}
		kind := "vnc-data"
		if raw[0] == nativeBrowserBinAppData {
			kind = "app-data"
		}
		return nativeBrowserFrame{Type: kind, ID: id, RawData: payload}, nil
	case nativeBrowserBinAppSocket:
		flags, id, payload, err := protocol.DecodeBinarySocketFrame(raw)
		if err != nil {
			return nativeBrowserFrame{}, err
		}
		mt := websocket.TextMessage
		if flags == protocol.BinaryFlagWSBinary {
			mt = websocket.BinaryMessage
		}
		return nativeBrowserFrame{Type: "app-socket-message", ID: id, MessageType: mt, RawData: payload}, nil
	default:
		return nativeBrowserFrame{}, errors.New("unknown native Browser binary frame opcode")
	}
}

func readNativeBrowserFrame(conn *websocket.Conn) (nativeBrowserFrame, error) {
	kind, data, err := conn.ReadMessage()
	if err != nil {
		return nativeBrowserFrame{}, err
	}
	switch kind {
	case websocket.TextMessage:
		frame, err := protocol.DecodeStrictJSON[nativeBrowserFrame](bytes.NewReader(data))
		if err != nil || frame.Type == "vnc-data" || frame.Type == "app-data" || frame.Type == "app-socket-message" {
			return nativeBrowserFrame{}, errors.New("invalid native Browser text frame")
		}
		return frame, nil
	case websocket.BinaryMessage:
		return decodeNativeBrowserBinary(data)
	default:
		return nativeBrowserFrame{}, errors.New("unsupported native Browser frame kind")
	}
}

func encodeNativeBrowserWireFrame(frame nativeBrowserFrame) (int, []byte, error) {
	switch frame.Type {
	case "vnc-data":
		wire, err := protocol.EncodeBinaryStreamFrame(nativeBrowserBinVNCData, frame.ID, frame.RawData)
		return websocket.BinaryMessage, wire, err
	case "app-socket-message":
		flags := protocol.BinaryFlagWSText
		if frame.MessageType == websocket.BinaryMessage {
			flags = protocol.BinaryFlagWSBinary
		}
		wire, err := protocol.EncodeBinarySocketFrame(nativeBrowserBinAppSocket, flags, frame.ID, frame.RawData)
		return websocket.BinaryMessage, wire, err
	}
	return 0, nil, nil
}

type vncSession struct {
	id        string
	ctx       context.Context
	cancel    context.CancelFunc
	frames    chan []byte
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
	if addr == "" {
		addr = defaultVNCAddress
	}
	return &vncRelay{
		ctx: ctx, send: send, sessions: make(map[string]*vncSession),
		dial: func(dialCtx context.Context) (net.Conn, error) {
			conn, err := (&net.Dialer{Timeout: vncDialTimeout}).DialContext(dialCtx, "tcp", addr)
			if tcp, ok := conn.(*net.TCPConn); err == nil && ok {
				_ = tcp.SetNoDelay(true)
			}
			return conn, err
		},
	}
}

func (relay *vncRelay) sendClose(s *vncSession, errText string) {
	if !s.closeSent.Swap(true) {
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: s.id, Error: errText})
	}
}

func (relay *vncRelay) closeSession(id, errText string) {
	relay.mu.Lock()
	s, ok := relay.sessions[id]
	delete(relay.sessions, id)
	relay.mu.Unlock()
	if ok {
		if errText != "" {
			relay.sendClose(s, errText)
		}
		s.stop()
	}
}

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
		s := &vncSession{id: frame.ID, ctx: sCtx, cancel: sCancel, frames: make(chan []byte, vncSessionQueueSize)}
		relay.sessions[frame.ID] = s
		relay.wg.Add(1)
		relay.mu.Unlock()
		go relay.runSession(s)
	case "vnc-data":
		relay.mu.Lock()
		s := relay.sessions[frame.ID]
		relay.mu.Unlock()
		if s != nil {
			select {
			case s.frames <- frame.RawData:
			default:
				relay.closeSession(frame.ID, "VNC viewer queue full")
			}
		}
	case "vnc-close":
		relay.closeSession(frame.ID, "")
	default:
		return errors.New("unexpected VNC relay frame")
	}
	return nil
}

func (relay *vncRelay) runSession(s *vncSession) {
	defer relay.wg.Done()
	defer func() {
		relay.mu.Lock()
		if relay.sessions[s.id] == s {
			delete(relay.sessions, s.id)
		}
		relay.mu.Unlock()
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
		defer func() { s.stop(); relay.sendClose(s, ""); close(readDone) }()
		_ = protocol.StreamChunks(conn, vncMaxChunkBytes, 0, func(chunk []byte) error {
			if s.ctx.Err() != nil {
				return s.ctx.Err()
			}
			return relay.send(nativeBrowserFrame{Type: "vnc-data", ID: s.id, RawData: chunk})
		})
	}()
	defer func() { s.stop(); <-readDone }()
	for {
		select {
		case <-s.ctx.Done():
			return
		case raw := <-s.frames:
			if s.ctx.Err() != nil {
				return
			}
			if len(raw) > 0 {
				_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
				if _, err := conn.Write(raw); err != nil {
					return
				}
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
