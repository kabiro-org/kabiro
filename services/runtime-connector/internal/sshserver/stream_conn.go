package sshserver

import (
	"io"
	"net"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// streamConn adapts runtime-connector's message-framed WebSocket stream to net.Conn.
type streamConn struct {
	streamID  string
	send      func([]byte) error
	incoming  chan []byte
	done      chan struct{}
	closeOnce sync.Once
	readMu    sync.Mutex
	pending   []byte
}

func newStreamConn(streamID string, send func([]byte) error) *streamConn {
	return &streamConn{
		streamID: streamID,
		send:     send,
		incoming: make(chan []byte, sshReadQueueEntries),
		done:     make(chan struct{}),
	}
}

func (conn *streamConn) push(data []byte) bool {
	if len(data) == 0 {
		return true
	}
	copied := append([]byte(nil), data...)
	select {
	case <-conn.done:
		return false
	default:
	}
	select {
	case <-conn.done:
		return false
	case conn.incoming <- copied:
		return true
	default:
		return false
	}
}

func (conn *streamConn) Read(p []byte) (int, error) {
	conn.readMu.Lock()
	defer conn.readMu.Unlock()
	for len(conn.pending) == 0 {
		select {
		case chunk := <-conn.incoming:
			conn.pending = chunk
		case <-conn.done:
			return 0, io.EOF
		}
	}
	n := copy(p, conn.pending)
	conn.pending = conn.pending[n:]
	return n, nil
}

func (conn *streamConn) Write(p []byte) (int, error) {
	select {
	case <-conn.done:
		return 0, net.ErrClosed
	default:
	}
	return protocol.WriteChunks(p, sshWriteChunkBytes, conn.send)
}

func (conn *streamConn) Close() error {
	conn.closeOnce.Do(func() { close(conn.done) })
	return nil
}

type streamAddr string

func (a streamAddr) Network() string { return "kabiro-stream" }
func (a streamAddr) String() string  { return string(a) }

func (conn *streamConn) LocalAddr() net.Addr                { return streamAddr("kabiro-actor") }
func (conn *streamConn) RemoteAddr() net.Addr               { return streamAddr(conn.streamID) }
func (conn *streamConn) SetDeadline(_ time.Time) error      { return nil }
func (conn *streamConn) SetReadDeadline(_ time.Time) error  { return nil }
func (conn *streamConn) SetWriteDeadline(_ time.Time) error { return nil }
