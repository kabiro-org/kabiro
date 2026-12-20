package terminal

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxTerminalSessions    = 8
	maxTerminalScrollback  = 64 << 10
	terminalWriteQueueSize = 64
)

var terminalIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

type TerminalControl struct {
	Type    string `json:"type"`
	Columns uint16 `json:"columns"`
	Rows    uint16 `json:"rows"`
}

type terminalWrite struct {
	data   []byte
	resize *pty.Winsize
}

type terminalSession struct {
	id, attachment string
	file           *os.File
	command        *exec.Cmd
	output         procutil.TailBuffer
	executable     os.FileInfo
	cpu            uint64 //nolint:unused // Read on Linux by terminal_activity_linux.go.
	queue          *procutil.WriteQueue[terminalWrite]
	writeExited    chan struct{}
	closeOnce      sync.Once
}

func (s *terminalSession) closeFile() {
	if s.queue != nil {
		s.queue.Close()
	}
	if s.writeExited != nil {
		<-s.writeExited
	}
	s.closeOnce.Do(func() {
		if s.file != nil {
			_ = s.file.Close()
		}
	})
}

func (s *terminalSession) killProcess() {
	if s.command.Process != nil {
		_ = syscall.Kill(-s.command.Process.Pid, syscall.SIGKILL)
		_ = s.command.Process.Kill()
	}
}

type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	sendBinary protocol.BinarySender
	mutex      sync.Mutex
	sessions   map[string]*terminalSession
	starting   map[string]chan struct{}
	streams    map[string]string
	revision   uint64
	busy       int
}

func NewManager(ctx context.Context, a protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) *Manager {
	return &Manager{
		ctx: ctx, assignment: a, send: send, sendBinary: sendBinary,
		sessions: map[string]*terminalSession{}, starting: map[string]chan struct{}{}, streams: map[string]string{},
	}
}

func (m *Manager) sendWebSocket(streamID string, payload []byte) error {
	if m.ctx.Err() != nil {
		return m.ctx.Err()
	}
	if m.sendBinary == nil {
		return errors.New("binary sender is unavailable")
	}
	return m.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, streamID, payload)
}

func (m *Manager) Observation() protocol.Message {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	count, rev, busy := len(m.sessions), m.revision, 0
	for _, s := range m.sessions {
		if terminalBusy(s) {
			busy++
		}
	}
	if m.busy != busy {
		m.busy = busy
		m.revision++
		rev = m.revision
	}
	return protocol.Message{Type: "terminal-state", TerminalCount: &count, TerminalBusy: &busy, TerminalRevision: &rev}
}

func (m *Manager) Publish() { _ = m.send(m.Observation()) }

func (m *Manager) start(id string) (*terminalSession, error) {
	cmd := exec.CommandContext(m.ctx, procutil.DefaultShell(), "-l")
	file, err := procutil.StartWorkspacePTY(cmd, m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, nil, "xterm-256color", pty.Winsize{Rows: 30, Cols: 100})
	if err != nil {
		return nil, err
	}
	execInfo, _ := os.Stat(cmd.Path)
	return &terminalSession{id: id, file: file, command: cmd, executable: execInfo, queue: procutil.NewWriteQueue[terminalWrite](terminalWriteQueueSize), writeExited: make(chan struct{})}, nil
}

func (m *Manager) startSession(id string) (*terminalSession, error) {
	done := make(chan struct{})
	m.starting[id] = done
	m.mutex.Unlock()
	created, err := m.start(id)
	m.mutex.Lock()
	delete(m.starting, id)
	close(done)
	if err != nil {
		return nil, err
	}
	if m.ctx.Err() != nil {
		m.mutex.Unlock()
		created.queue.Close()
		_ = created.file.Close()
		created.killProcess()
		_ = created.command.Wait()
		m.mutex.Lock()
		return nil, errors.New("terminal execution is unavailable")
	}
	m.sessions[id] = created
	m.revision++
	go m.writeLoop(created)
	return created, nil
}

func (m *Manager) Attach(msg protocol.Message) bool {
	id := strings.TrimPrefix(msg.Path, "/")
	if msg.StreamID == "" || !terminalIDPattern.MatchString(id) {
		_ = m.send(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: "invalid terminal session"})
		return false
	}
	m.mutex.Lock()
	var s *terminalSession
	created := false
	for {
		if s = m.sessions[id]; s != nil {
			break
		}
		if wait := m.starting[id]; wait != nil {
			m.mutex.Unlock()
			select {
			case <-wait:
			case <-m.ctx.Done():
				return false
			}
			m.mutex.Lock()
			continue
		}
		if len(m.sessions)+len(m.starting) >= maxTerminalSessions {
			m.mutex.Unlock()
			_ = m.send(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: "terminal session limit reached"})
			return false
		}
		var err error
		if s, err = m.startSession(id); err != nil {
			m.mutex.Unlock()
			_ = m.send(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: "start terminal"})
			return false
		}
		created = true
		go m.read(s)
		break
	}
	replaced := ""
	if s.attachment != "" && s.attachment != msg.StreamID {
		replaced = s.attachment
		delete(m.streams, replaced)
	}
	s.attachment, m.streams[msg.StreamID] = msg.StreamID, id
	replay := append([]byte(nil), s.output.Data...)
	m.mutex.Unlock()
	if replaced != "" {
		_ = m.send(protocol.Message{Type: "stream-close", StreamID: replaced})
	}
	if created {
		m.Publish()
	}
	if m.send(protocol.Message{Type: "websocket-ready", StreamID: msg.StreamID}) != nil {
		m.Detach(msg.StreamID)
		return false
	}
	if len(replay) > 0 {
		_ = m.sendWebSocket(msg.StreamID, replay)
	}
	return true
}

func (m *Manager) writeLoop(s *terminalSession) {
	defer close(s.writeExited)
	for item, ok := s.queue.Pop(); ok; item, ok = s.queue.Pop() {
		if item.resize != nil {
			_ = pty.Setsize(s.file, item.resize)
		} else if _, err := s.file.Write(item.data); err != nil {
			return
		}
	}
}

func (m *Manager) read(s *terminalSession) {
	defer s.closeFile()
	buf := make([]byte, 32<<10)
	for {
		n, err := s.file.Read(buf)
		if n > 0 {
			content := append([]byte(nil), buf[:n]...)
			m.mutex.Lock()
			s.output.Append(content, maxTerminalScrollback)
			streamID := s.attachment
			m.mutex.Unlock()
			if streamID != "" {
				_ = m.sendWebSocket(streamID, content)
			}
		}
		if err != nil {
			break
		}
	}
	_ = s.command.Wait()
	m.mutex.Lock()
	current := m.sessions[s.id]
	if current == s {
		delete(m.sessions, s.id)
		m.revision++
		if s.attachment != "" {
			delete(m.streams, s.attachment)
		}
	}
	streamID := s.attachment
	m.mutex.Unlock()
	if current == s {
		m.Publish()
	}
	if streamID != "" {
		_ = m.send(protocol.Message{Type: "stream-close", StreamID: streamID})
	}
}

func (m *Manager) Write(msg protocol.Message) (bool, error) {
	data, err := msg.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes {
		return true, errors.New("invalid terminal message")
	}
	m.mutex.Lock()
	id, attached := m.streams[msg.StreamID]
	s := m.sessions[id]
	m.mutex.Unlock()
	if !attached {
		return false, nil
	}
	if s == nil {
		return true, errors.New("terminal session is not attached")
	}
	if msg.MessageType == websocket.TextMessage {
		var ctrl TerminalControl
		if json.Unmarshal(data, &ctrl) != nil || ctrl.Type != "resize" || ctrl.Columns < 2 || ctrl.Rows < 1 {
			return true, errors.New("invalid terminal control")
		}
		return true, s.queue.Enqueue(terminalWrite{resize: &pty.Winsize{Cols: ctrl.Columns, Rows: ctrl.Rows}})
	}
	if msg.MessageType != websocket.BinaryMessage {
		return true, errors.New("invalid terminal message type")
	}
	return true, s.queue.Enqueue(terminalWrite{data: append([]byte(nil), data...)})
}

func (m *Manager) Detach(streamID string) bool {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	id, ok := m.streams[streamID]
	if !ok {
		return false
	}
	delete(m.streams, streamID)
	if s := m.sessions[id]; s != nil && s.attachment == streamID {
		s.attachment = ""
	}
	return true
}

func (m *Manager) DetachAll() {
	m.mutex.Lock()
	clear(m.streams)
	for _, s := range m.sessions {
		s.attachment = ""
	}
	m.mutex.Unlock()
}

func (m *Manager) Close(id string) error {
	if !terminalIDPattern.MatchString(id) {
		return errors.New("invalid terminal session")
	}
	m.mutex.Lock()
	s := m.sessions[id]
	if s == nil {
		m.mutex.Unlock()
		return nil
	}
	delete(m.sessions, id)
	m.revision++
	streamID := s.attachment
	if streamID != "" {
		delete(m.streams, streamID)
		s.attachment = ""
	}
	m.mutex.Unlock()
	m.Publish()
	if s.queue != nil {
		s.queue.Close()
	}
	s.killProcess()
	s.closeFile()
	if streamID != "" {
		_ = m.send(protocol.Message{Type: "stream-close", StreamID: streamID})
	}
	return nil
}

func (m *Manager) CloseAll() {
	for {
		m.mutex.Lock()
		waits := slices.Collect(maps.Values(m.starting))
		if len(waits) == 0 {
			ids := slices.Collect(maps.Keys(m.sessions))
			m.mutex.Unlock()
			for _, id := range ids {
				_ = m.Close(id)
			}
			return
		}
		m.mutex.Unlock()
		for _, ch := range waits {
			<-ch
		}
	}
}
