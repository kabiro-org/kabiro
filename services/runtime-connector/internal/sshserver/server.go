package sshserver

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxSSHSessions      = 8
	sshWriteChunkBytes  = 32 << 10
	sshReadQueueEntries = 256
	sshDialTimeout      = 10 * time.Second
)

// Manager runs an embedded pure-Go SSH2 server over Kabiro runtime streams.
// It never opens a listening TCP socket inside the sandbox; every connection
// arrives through Kabiro's OAuth- and writer-authorized WebSocket hub.
type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	hostSigner ssh.Signer

	mutex    sync.Mutex
	sessions map[string]*sshSession
}

type sshSession struct {
	streamID  string
	conn      *streamConn
	cancel    context.CancelFunc
	closeOnce sync.Once
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error) (*Manager, error) {
	_, privateKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	signer, err := ssh.NewSignerFromKey(privateKey)
	if err != nil {
		return nil, err
	}
	return &Manager{
		ctx:        ctx,
		assignment: assignment,
		send:       send,
		hostSigner: signer,
		sessions:   make(map[string]*sshSession),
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
	conn := newStreamConn(message.StreamID, manager.send)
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
	data, err := base64.StdEncoding.DecodeString(message.Data)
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

func (manager *Manager) ActiveCount() int {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return len(manager.sessions)
}

func (manager *Manager) serve(ctx context.Context, session *sshSession) {
	defer func() {
		manager.Detach(session.streamID)
	}()

	config := &ssh.ServerConfig{
		NoClientAuth:  true,
		ServerVersion: "SSH-2.0-Kabiro",
	}
	config.AddHostKey(manager.hostSigner)

	serverConn, channels, requests, err := ssh.NewServerConn(session.conn, config)
	if err != nil {
		return
	}
	defer func() { _ = serverConn.Close() }()

	go func() {
		<-ctx.Done()
		_ = serverConn.Close()
	}()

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
