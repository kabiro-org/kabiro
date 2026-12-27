package terminal

import (
	"compress/flate"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxTerminalSessions   = 8
	maxTerminalScrollback = 64 << 10
	terminalWSReadTimeout = 90 * time.Second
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
	id          string
	attachment  *protocol.SafeWS
	file        *os.File
	command     *exec.Cmd
	output      procutil.TailBuffer
	executable  os.FileInfo
	cpu         uint64 //nolint:unused // Read on Linux by terminal_activity_linux.go.
	queue       *procutil.WriteQueue[terminalWrite]
	writeExited chan struct{}
	closeOnce   sync.Once
}

func (s *terminalSession) closeFile() {
	if s.queue != nil {
		s.queue.Close()
	}
	s.closeOnce.Do(func() {
		if s.file != nil {
			_ = s.file.Close()
		}
	})
	if s.writeExited != nil {
		<-s.writeExited
	}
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
	emit       func(protocol.Message)
	mutex      sync.Mutex
	sessions   map[string]*terminalSession
	starting   map[string]chan struct{}
	revision   uint64
	busy       int
}

func NewManager(ctx context.Context, a protocol.Assignment, emit func(protocol.Message)) *Manager {
	return &Manager{ctx: ctx, assignment: a, emit: emit, sessions: map[string]*terminalSession{}, starting: map[string]chan struct{}{}}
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

func (m *Manager) Publish() {
	if m.emit != nil {
		m.emit(m.Observation())
	}
}

func (m *Manager) start(id string) (*terminalSession, error) {
	cmd := exec.CommandContext(m.ctx, procutil.DefaultShell(), "-l")
	file, err := procutil.StartWorkspacePTY(cmd, m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, nil, "xterm-256color", pty.Winsize{Rows: 30, Cols: 100})
	if err != nil {
		return nil, err
	}
	execInfo, _ := os.Stat(cmd.Path)
	return &terminalSession{id: id, file: file, command: cmd, executable: execInfo, queue: procutil.NewWriteQueue[terminalWrite](64), writeExited: make(chan struct{})}, nil
}

func (m *Manager) getOrStart(id string) (*terminalSession, bool, int, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	for {
		if s := m.sessions[id]; s != nil {
			return s, false, 0, nil
		}
		if wait := m.starting[id]; wait != nil {
			m.mutex.Unlock()
			select {
			case <-wait:
			case <-m.ctx.Done():
				m.mutex.Lock()
				return nil, false, http.StatusServiceUnavailable, errors.New("terminal execution is unavailable")
			}
			m.mutex.Lock()
			continue
		}
		if len(m.sessions)+len(m.starting) >= maxTerminalSessions {
			return nil, false, http.StatusTooManyRequests, errors.New("terminal session limit reached")
		}
		done := make(chan struct{})
		m.starting[id] = done
		m.mutex.Unlock()
		created, err := m.start(id)
		m.mutex.Lock()
		delete(m.starting, id)
		close(done)
		if err != nil {
			return nil, false, http.StatusInternalServerError, err
		}
		if m.ctx.Err() != nil {
			m.mutex.Unlock()
			created.queue.Close()
			_ = created.file.Close()
			created.killProcess()
			_ = created.command.Wait()
			m.mutex.Lock()
			return nil, false, http.StatusServiceUnavailable, errors.New("terminal execution is unavailable")
		}
		m.sessions[id] = created
		m.revision++
		go m.writeLoop(created)
		go m.read(created)
		return created, true, 0, nil
	}
}

func (m *Manager) ServeWebSocket(w http.ResponseWriter, r *http.Request, id string) {
	if !terminalIDPattern.MatchString(id) {
		http.Error(w, "invalid terminal session", http.StatusBadRequest)
		return
	}
	s, created, status, err := m.getOrStart(id)
	if err != nil {
		http.Error(w, err.Error(), status)
		return
	}
	if created {
		m.Publish()
	}
	conn, err := protocol.WSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(protocol.MaxMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(terminalWSReadTimeout))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(terminalWSReadTimeout)) })
	_ = conn.SetCompressionLevel(flate.BestSpeed)
	att := &protocol.SafeWS{Conn: conn, Timeout: 10 * time.Second}
	// Hold att.Mu before publishing att so replay always precedes live PTY output.
	att.Mu.Lock()
	m.mutex.Lock()
	if m.sessions[id] != s {
		m.mutex.Unlock()
		att.Mu.Unlock()
		_ = conn.Close()
		return
	}
	prev := s.attachment
	s.attachment = att
	replay := append([]byte(nil), s.output.Data...)
	m.mutex.Unlock()
	var replayErr error
	if len(replay) > 0 {
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		replayErr = conn.WriteMessage(websocket.BinaryMessage, replay)
	}
	att.Mu.Unlock()
	if prev != nil {
		prev.CloseWithCode(4000, "attached elsewhere")
	}
	pingDone := make(chan struct{})
	defer func() {
		close(pingDone)
		m.mutex.Lock()
		if s.attachment == att {
			s.attachment = nil
		}
		m.mutex.Unlock()
		_ = conn.Close()
	}()
	if replayErr != nil {
		return
	}
	go att.PingLoop(m.ctx, pingDone, 30*time.Second, func() { _ = conn.Close() })
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(terminalWSReadTimeout))
		if mt == websocket.TextMessage {
			var ctrl TerminalControl
			if json.Unmarshal(data, &ctrl) != nil || ctrl.Type != "resize" || ctrl.Columns < 2 || ctrl.Rows < 1 ||
				s.queue.Enqueue(terminalWrite{resize: &pty.Winsize{Cols: ctrl.Columns, Rows: ctrl.Rows}}) != nil {
				return
			}
			continue
		}
		if mt != websocket.BinaryMessage || s.queue.Enqueue(terminalWrite{data: append([]byte(nil), data...)}) != nil {
			return
		}
	}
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
			att := s.attachment
			m.mutex.Unlock()
			if att != nil {
				_ = att.Write(websocket.BinaryMessage, content)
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
	}
	att := s.attachment
	s.attachment = nil
	m.mutex.Unlock()
	if current == s {
		m.Publish()
	}
	if att != nil {
		att.CloseWithCode(websocket.CloseNormalClosure, "")
	}
}

func (m *Manager) Close(id string) error {
	if !terminalIDPattern.MatchString(id) {
		return errors.New("invalid terminal session")
	}
	m.mutex.Lock()
	for wait := m.starting[id]; wait != nil; wait = m.starting[id] {
		m.mutex.Unlock()
		<-wait
		m.mutex.Lock()
	}
	s := m.sessions[id]
	if s == nil {
		m.mutex.Unlock()
		return nil
	}
	delete(m.sessions, id)
	m.revision++
	att := s.attachment
	s.attachment = nil
	m.mutex.Unlock()
	m.Publish()
	if s.queue != nil {
		s.queue.Close()
	}
	s.killProcess()
	s.closeFile()
	if att != nil {
		att.CloseWithCode(websocket.CloseNormalClosure, "")
	}
	return nil
}

func (m *Manager) CloseAll() {
	m.mutex.Lock()
	ids := slices.Collect(maps.Keys(m.sessions))
	for id := range m.starting {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	m.mutex.Unlock()
	for _, id := range ids {
		_ = m.Close(id)
	}
}
