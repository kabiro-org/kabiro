package sshserver

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"sync"
	"sync/atomic"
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
	sendBinary   atomic.Pointer[func(opcode, flags byte, streamID string, payload []byte) error]
	serverConfig *ssh.ServerConfig

	mutex    sync.Mutex
	sessions map[string]*sshSession
}

func (manager *Manager) SetBinarySender(fn func(opcode, flags byte, streamID string, payload []byte) error) {
	if fn == nil {
		manager.sendBinary.Store(nil)
		return
	}
	manager.sendBinary.Store(&fn)
}

func (manager *Manager) sendBinaryChunk(streamID string, chunk []byte) error {
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if fn := manager.sendBinary.Load(); fn != nil && *fn != nil {
		return (*fn)(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, streamID, chunk)
	}
	return manager.send(protocol.Message{
		Type:        "websocket-message",
		StreamID:    streamID,
		MessageType: websocket.BinaryMessage,
		Data:        base64.StdEncoding.EncodeToString(chunk),
	})
}

type sshSession struct {
	streamID  string
	conn      *streamConn
	cancel    context.CancelFunc
	closeOnce sync.Once
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error) (*Manager, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		return nil, err
	}
	cfg := &ssh.ServerConfig{
		NoClientAuth:  true,
		ServerVersion: "SSH-2.0-KabiroInternal",
	}
	cfg.AddHostKey(signer)
	return &Manager{
		ctx:          ctx,
		assignment:   assignment,
		send:         send,
		serverConfig: cfg,
		sessions:     make(map[string]*sshSession),
	}, nil
}

func (manager *Manager) Attach(message protocol.Message) {
	if message.StreamID == "" {
		return
	}
	manager.mutex.Lock()
	if manager.ctx.Err() != nil {
		manager.mutex.Unlock()
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "SSH server is stopping"})
		return
	}
	if _, exists := manager.sessions[message.StreamID]; exists {
		manager.mutex.Unlock()
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "SSH stream already exists"})
		return
	}
	if len(manager.sessions) >= maxSSHSessions {
		manager.mutex.Unlock()
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "SSH session limit reached"})
		return
	}
	sessionCtx, cancel := context.WithCancel(manager.ctx)
	conn := newStreamConn(message.StreamID, func(chunk []byte) error {
		return manager.sendBinaryChunk(message.StreamID, chunk)
	})
	session := &sshSession{
		streamID: message.StreamID,
		conn:     conn,
		cancel:   cancel,
	}
	manager.sessions[message.StreamID] = session
	manager.mutex.Unlock()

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
	if session != nil {
		delete(manager.sessions, streamID)
	}
	manager.mutex.Unlock()
	if session == nil {
		return false
	}
	session.cancel()
	_ = session.conn.Close()
	session.closeOnce.Do(func() {
		_ = manager.send(protocol.Message{Type: "stream-close", StreamID: streamID})
	})
	return true
}

func (manager *Manager) CloseAll() {
	manager.mutex.Lock()
	sessions := make([]*sshSession, 0, len(manager.sessions))
	for id, session := range manager.sessions {
		sessions = append(sessions, session)
		delete(manager.sessions, id)
	}
	manager.mutex.Unlock()
	for _, session := range sessions {
		session.cancel()
		_ = session.conn.Close()
		session.closeOnce.Do(func() {
			_ = manager.send(protocol.Message{Type: "stream-close", StreamID: session.streamID})
		})
	}
}

func (manager *Manager) serve(ctx context.Context, session *sshSession) {
	defer func() {
		manager.Detach(session.streamID)
	}()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = session.conn.Close()
		case <-done:
		}
	}()

	serverConn, channels, requests, err := ssh.NewServerConn(session.conn, manager.serverConfig)
	if err != nil {
		return
	}
	defer func() { _ = serverConn.Close() }()

	go handleGlobalRequests(requests)

	var wg sync.WaitGroup
	for newChannel := range channels {
		switch newChannel.ChannelType() {
		case "session":
			channel, channelRequests, err := newChannel.Accept()
			if err != nil {
				continue
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				manager.handleSessionChannel(ctx, channel, channelRequests)
			}()
		case "direct-tcpip":
			wg.Add(1)
			go func(ch ssh.NewChannel) {
				defer wg.Done()
				handleDirectTCPIP(ctx, ch)
			}(newChannel)
		default:
			_ = newChannel.Reject(ssh.UnknownChannelType, "unsupported channel type")
		}
	}
	wg.Wait()
}

func handleGlobalRequests(requests <-chan *ssh.Request) {
	for request := range requests {
		switch request.Type {
		case "keepalive@openssh.com", "no-more-sessions@openssh.com":
			if request.WantReply {
				_ = request.Reply(true, nil)
			}
		default:
			if request.WantReply {
				_ = request.Reply(false, nil)
			}
		}
	}
}
