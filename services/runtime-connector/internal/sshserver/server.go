package sshserver

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"maps"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxSSHSessions      = 8
	sshWriteChunkBytes  = 64 << 10
	sshReadQueueEntries = 256
	sshDialTimeout      = 10 * time.Second
)

// Manager serves workspace SSH channels over authenticated Kabiro runtime streams
// using standard golang.org/x/crypto/ssh (outer client auth happens at sshgateway).
// It never opens a listening TCP socket inside the sandbox.
type Manager struct {
	ctx          context.Context
	assignment   protocol.Assignment
	send         func(protocol.Message) error
	sendBinary   protocol.BinarySender
	serverConfig *ssh.ServerConfig
	mutex        sync.Mutex
	sessions     map[string]*sshSession
}

type sshSession struct {
	streamID  string
	conn      *streamConn
	cancel    context.CancelFunc
	closeOnce sync.Once
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) (*Manager, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		return nil, err
	}
	cfg := &ssh.ServerConfig{NoClientAuth: true, ServerVersion: "SSH-2.0-KabiroInternal"}
	cfg.AddHostKey(signer)
	return &Manager{
		ctx: ctx, assignment: assignment, send: send, sendBinary: sendBinary,
		serverConfig: cfg, sessions: make(map[string]*sshSession),
	}, nil
}

func (manager *Manager) sendBinaryChunk(streamID string, chunk []byte) error {
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if manager.sendBinary == nil {
		return errors.New("binary sender is unavailable")
	}
	return manager.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, streamID, chunk)
}

func (manager *Manager) closeSession(session *sshSession) {
	session.cancel()
	_ = session.conn.Close()
	session.closeOnce.Do(func() {
		_ = manager.send(protocol.Message{Type: "stream-close", StreamID: session.streamID})
	})
}

func (manager *Manager) Attach(message protocol.Message) {
	if message.StreamID == "" {
		return
	}
	manager.mutex.Lock()
	var attachErr string
	var sessionCtx context.Context
	var session *sshSession
	switch {
	case manager.ctx.Err() != nil:
		attachErr = "SSH server is stopping"
	case manager.sessions[message.StreamID] != nil:
		attachErr = "SSH stream already exists"
	case len(manager.sessions) >= maxSSHSessions:
		attachErr = "SSH session limit reached"
	default:
		var cancel context.CancelFunc
		sessionCtx, cancel = context.WithCancel(manager.ctx)
		conn := &streamConn{
			streamID: message.StreamID,
			send:     func(chunk []byte) error { return manager.sendBinaryChunk(message.StreamID, chunk) },
			incoming: make(chan []byte, sshReadQueueEntries),
			done:     make(chan struct{}),
		}
		session = &sshSession{streamID: message.StreamID, conn: conn, cancel: cancel}
		manager.sessions[message.StreamID] = session
	}
	manager.mutex.Unlock()

	if attachErr != "" {
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: attachErr})
		return
	}
	if err := manager.send(protocol.Message{Type: "websocket-ready", StreamID: message.StreamID}); err != nil {
		manager.Detach(message.StreamID)
		return
	}
	go manager.serve(sessionCtx, session)
}

func (manager *Manager) Write(message protocol.Message) (bool, error) {
	manager.mutex.Lock()
	session := manager.sessions[message.StreamID]
	manager.mutex.Unlock()
	if session == nil {
		return false, nil
	}
	if message.MessageType != websocket.BinaryMessage {
		return true, errors.New("SSH stream requires binary frames")
	}
	data, err := message.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes {
		return true, errors.New("invalid SSH stream frame")
	}
	if !session.conn.push(data) {
		manager.Detach(message.StreamID)
		return true, errors.New("SSH stream buffer exceeded")
	}
	return true, nil
}

func (manager *Manager) Detach(streamID string) bool {
	manager.mutex.Lock()
	session := manager.sessions[streamID]
	delete(manager.sessions, streamID)
	manager.mutex.Unlock()
	if session == nil {
		return false
	}
	manager.closeSession(session)
	return true
}

func (manager *Manager) CloseAll() {
	manager.mutex.Lock()
	sessions := slices.Collect(maps.Values(manager.sessions))
	clear(manager.sessions)
	manager.mutex.Unlock()
	for _, session := range sessions {
		manager.closeSession(session)
	}
}

func (manager *Manager) serve(ctx context.Context, session *sshSession) {
	defer manager.Detach(session.streamID)
	stopCancel := context.AfterFunc(ctx, func() { _ = session.conn.Close() })
	defer stopCancel()

	serverConn, channels, requests, err := ssh.NewServerConn(session.conn, manager.serverConfig)
	if err != nil {
		return
	}
	defer func() { _ = serverConn.Close() }()

	go func() {
		for req := range requests {
			replyRequest(req, req.Type == "keepalive@openssh.com" || req.Type == "no-more-sessions@openssh.com")
		}
	}()

	var wg sync.WaitGroup
	for newChannel := range channels {
		switch newChannel.ChannelType() {
		case "session":
			channel, channelRequests, err := newChannel.Accept()
			if err != nil {
				continue
			}
			wg.Go(func() { manager.handleSessionChannel(ctx, channel, channelRequests) })
		case "direct-tcpip":
			wg.Go(func() { handleDirectTCPIP(ctx, newChannel) })
		default:
			_ = newChannel.Reject(ssh.UnknownChannelType, "unsupported channel type")
		}
	}
	wg.Wait()
}

func replyRequest(request *ssh.Request, ok bool) {
	if request.WantReply {
		_ = request.Reply(ok, nil)
	}
}

func handleDirectTCPIP(ctx context.Context, newChannel ssh.NewChannel) {
	var req struct {
		DestHost string
		DestPort uint32
		OrigHost string
		OrigPort uint32
	}
	if err := ssh.Unmarshal(newChannel.ExtraData(), &req); err != nil {
		_ = newChannel.Reject(ssh.Prohibited, "invalid direct-tcpip payload")
		return
	}
	host := strings.TrimSpace(strings.ToLower(req.DestHost))
	ip := net.ParseIP(host)
	if (host != "localhost" && (ip == nil || !ip.IsLoopback())) || req.DestPort == 0 || req.DestPort > 65535 {
		_ = newChannel.Reject(ssh.Prohibited, "port forwarding is restricted to loopback addresses")
		return
	}
	target, err := (&net.Dialer{Timeout: sshDialTimeout}).DialContext(ctx, "tcp", net.JoinHostPort(req.DestHost, strconv.Itoa(int(req.DestPort))))
	if err != nil {
		_ = newChannel.Reject(ssh.ConnectionFailed, "loopback connection failed")
		return
	}
	channel, requests, err := newChannel.Accept()
	if err != nil {
		_ = target.Close()
		return
	}
	go ssh.DiscardRequests(requests)
	stopCancel := context.AfterFunc(ctx, func() { _ = target.Close(); _ = channel.Close() })
	defer stopCancel()

	var wg sync.WaitGroup
	wg.Go(func() {
		_, _ = io.Copy(target, channel)
		if tcpConn, ok := target.(*net.TCPConn); ok {
			_ = tcpConn.CloseWrite()
		}
	})
	wg.Go(func() { _, _ = io.Copy(channel, target); _ = channel.CloseWrite() })
	wg.Wait()
	_ = target.Close()
	_ = channel.Close()
}

type streamConn struct {
	streamID  string
	send      func([]byte) error
	incoming  chan []byte
	done      chan struct{}
	closeOnce sync.Once
	readMu    sync.Mutex
	pending   []byte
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

func (conn *streamConn) Close() error                       { conn.closeOnce.Do(func() { close(conn.done) }); return nil }
func (conn *streamConn) LocalAddr() net.Addr                { return streamAddr("kabiro-actor") }
func (conn *streamConn) RemoteAddr() net.Addr               { return streamAddr(conn.streamID) }
func (conn *streamConn) SetDeadline(_ time.Time) error      { return nil }
func (conn *streamConn) SetReadDeadline(_ time.Time) error  { return nil }
func (conn *streamConn) SetWriteDeadline(_ time.Time) error { return nil }

type streamAddr string

func (a streamAddr) Network() string { return "kabiro-stream" }
func (a streamAddr) String() string  { return string(a) }
