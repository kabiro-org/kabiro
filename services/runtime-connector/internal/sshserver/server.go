package sshserver

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"maps"
	"slices"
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

	mutex    sync.Mutex
	sessions map[string]*sshSession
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
		ctx:          ctx,
		assignment:   assignment,
		send:         send,
		sendBinary:   sendBinary,
		serverConfig: cfg,
		sessions:     make(map[string]*sshSession),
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
		conn := newStreamConn(message.StreamID, func(chunk []byte) error {
			return manager.sendBinaryChunk(message.StreamID, chunk)
		})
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

	go handleGlobalRequests(requests)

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

func handleGlobalRequests(requests <-chan *ssh.Request) {
	for request := range requests {
		replyRequest(request, request.Type == "keepalive@openssh.com" || request.Type == "no-more-sessions@openssh.com")
	}
}
