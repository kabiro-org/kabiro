package browser

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

const (
	defaultVNCAddress  = "127.0.0.1:5900"
	vncMaxChunkBytes   = 128 << 10
	vncMaxSessions     = 4
	vncDialTimeout     = 3 * time.Second
	vncMaxCutTextBytes = 1 << 20
)

// rfbReadOnlyFilter enforces server-side read-only VNC viewing per RFC 6143
// (RFB 3.8). After the protocol handshake (version + security + ClientInit),
// it forwards framebuffer/encoding negotiation messages while dropping all
// client pointer, keyboard, and clipboard mutation messages.
type rfbReadOnlyFilter struct {
	stage   int // 0: client version (12B), 1: security type (1B), 2: client init (1B), 3: messages
	pending []byte
}

func (f *rfbReadOnlyFilter) Filter(chunk []byte) ([]byte, error) {
	if len(chunk) == 0 {
		return nil, nil
	}
	f.pending = append(f.pending, chunk...)
	var out []byte
	for len(f.pending) > 0 {
		switch f.stage {
		case 0:
			if len(f.pending) < 12 {
				return out, nil
			}
			out = append(out, f.pending[:12]...)
			f.pending = f.pending[12:]
			f.stage = 1
		case 1:
			// RFB 3.8 security type selection (1 byte for SecurityType None=1).
			if len(f.pending) < 1 {
				return out, nil
			}
			out = append(out, f.pending[0])
			f.pending = f.pending[1:]
			f.stage = 2
		case 2:
			// ClientInit (1 byte shared-flag).
			if len(f.pending) < 1 {
				return out, nil
			}
			out = append(out, f.pending[0])
			f.pending = f.pending[1:]
			f.stage = 3
		case 3:
			msgType := f.pending[0]
			switch msgType {
			case 0: // SetPixelFormat (20 bytes)
				if len(f.pending) < 20 {
					return out, nil
				}
				out = append(out, f.pending[:20]...)
				f.pending = f.pending[20:]
			case 2: // SetEncodings (4 + 4*numEncodings bytes)
				if len(f.pending) < 4 {
					return out, nil
				}
				count := int(binary.BigEndian.Uint16(f.pending[2:4]))
				total := 4 + count*4
				if len(f.pending) < total {
					return out, nil
				}
				out = append(out, f.pending[:total]...)
				f.pending = f.pending[total:]
			case 3: // FramebufferUpdateRequest (10 bytes)
				if len(f.pending) < 10 {
					return out, nil
				}
				out = append(out, f.pending[:10]...)
				f.pending = f.pending[10:]
			case 4: // KeyEvent (8 bytes) - DROPPED in read-only mode
				if len(f.pending) < 8 {
					return out, nil
				}
				f.pending = f.pending[8:]
			case 5: // PointerEvent (6 bytes) - DROPPED in read-only mode
				if len(f.pending) < 6 {
					return out, nil
				}
				f.pending = f.pending[6:]
			case 6: // ClientCutText (8 + length bytes) - DROPPED in read-only mode
				if len(f.pending) < 8 {
					return out, nil
				}
				length := int(binary.BigEndian.Uint32(f.pending[4:8]))
				if length > vncMaxCutTextBytes {
					return nil, errors.New("VNC clipboard message exceeds bound")
				}
				total := 8 + length
				if len(f.pending) < total {
					return out, nil
				}
				f.pending = f.pending[total:]
			default:
				// Unknown/extended client message: fail closed so read-only viewers
				// cannot smuggle input via vendor extensions.
				return nil, errors.New("unsupported RFB message in read-only VNC session")
			}
		}
	}
	return out, nil
}

type vncStream struct {
	id       string
	conn     net.Conn
	readOnly bool
	filter   rfbReadOnlyFilter
	cancel   context.CancelFunc
}

type vncRelay struct {
	ctx          context.Context
	onBeforeDial func(context.Context) error
	dial         func(context.Context) (net.Conn, error)
	send         func(nativeBrowserFrame) error
	mu           sync.Mutex
	sessions     map[string]*vncStream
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
	}
}

func (relay *vncRelay) handle(frame nativeBrowserFrame) error {
	switch frame.Type {
	case "vnc-open":
		return relay.open(frame.ID, frame.ReadOnly)
	case "vnc-data":
		return relay.write(frame.ID, frame.Data)
	case "vnc-close":
		relay.closeStream(frame.ID)
		return nil
	default:
		return errors.New("unexpected VNC relay frame")
	}
}

func (relay *vncRelay) open(id string, readOnly bool) error {
	if id == "" {
		return errors.New("VNC stream requires an ID")
	}
	relay.mu.Lock()
	if len(relay.sessions) >= vncMaxSessions {
		relay.mu.Unlock()
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: "VNC viewer limit reached"})
		return nil
	}
	if _, exists := relay.sessions[id]; exists {
		relay.mu.Unlock()
		return nil
	}
	relay.mu.Unlock()

	streamCtx, cancel := context.WithCancel(relay.ctx)
	if relay.onBeforeDial != nil {
		if err := relay.onBeforeDial(streamCtx); err != nil {
			cancel()
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: err.Error()})
			return nil
		}
	}
	conn, err := relay.dial(streamCtx)
	if err != nil {
		cancel()
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: "virtual desktop VNC is not running"})
		return nil
	}
	stream := &vncStream{id: id, conn: conn, readOnly: readOnly, cancel: cancel}
	relay.mu.Lock()
	if relay.ctx.Err() != nil {
		relay.mu.Unlock()
		conn.Close()
		cancel()
		return nil
	}
	relay.sessions[id] = stream
	relay.mu.Unlock()

	if err := relay.send(nativeBrowserFrame{Type: "vnc-ready", ID: id, ReadOnly: readOnly}); err != nil {
		relay.closeStream(id)
		return err
	}
	go relay.pumpFromVNC(streamCtx, stream)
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
	payload := raw
	if stream.readOnly {
		filtered, filterErr := stream.filter.Filter(raw)
		if filterErr != nil {
			relay.closeStream(id)
			_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: id, Error: filterErr.Error()})
			return nil
		}
		payload = filtered
	}
	if len(payload) == 0 {
		return nil
	}
	_ = stream.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := stream.conn.Write(payload); err != nil {
		relay.closeStream(id)
	}
	return nil
}

func (relay *vncRelay) pumpFromVNC(ctx context.Context, stream *vncStream) {
	defer func() {
		relay.closeStream(stream.id)
		_ = relay.send(nativeBrowserFrame{Type: "vnc-close", ID: stream.id})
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
	relay.mu.Unlock()
	if ok {
		stream.cancel()
		_ = stream.conn.Close()
	}
}

func (relay *vncRelay) closeAll() {
	relay.mu.Lock()
	list := make([]*vncStream, 0, len(relay.sessions))
	for id, stream := range relay.sessions {
		list = append(list, stream)
		delete(relay.sessions, id)
	}
	relay.mu.Unlock()
	for _, stream := range list {
		stream.cancel()
		_ = stream.conn.Close()
	}
}
