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
	maxTerminalSessions    = 8
	maxTerminalScrollback  = 64 << 10
	terminalWriteQueueSize = 64
	terminalWSWriteTimeout = 10 * time.Second
	terminalWSPingInterval = 30 * time.Second
	terminalWSReadTimeout  = 90 * time.Second
)

var (
	terminalIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	wsUpgrader = websocket.Upgrader{
		CheckOrigin:       func(*http.Request) bool { return true },
		EnableCompression: true,
	}
)

type TerminalControl struct {
	Type    string `json:"type"`
	Columns uint16 `json:"columns"`
	Rows    uint16 `json:"rows"`
}

type terminalWrite struct {
	data   []byte
	resize *pty.Winsize
}

type terminalAttachment struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
}

func (a *terminalAttachment) sendBinary(data []byte) error {
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	_ = a.conn.SetWriteDeadline(time.Now().Add(terminalWSWriteTimeout))
	return a.conn.WriteMessage(websocket.BinaryMessage, data)
}

func (a *terminalAttachment) sendPing() error {
	a.writeMu.Lock()
	defer a.writeMu.Unlock()
	_ = a.conn.SetWriteDeadline(time.Now().Add(terminalWSWriteTimeout))
	return a.conn.WriteMessage(websocket.PingMessage, nil)
}

func (a *terminalAttachment) closeWithCode(code int, reason string) {
	a.writeMu.Lock()
	_ = a.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_ = a.conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason))
	a.writeMu.Unlock()
	_ = a.conn.Close()
}

func (a *terminalAttachment) closeNormal() {
	a.closeWithCode(websocket.CloseNormalClosure, "")
}

func (a *terminalAttachment) closeReplaced() {
	a.closeWithCode(4000, "attached elsewhere")
}

func (a *terminalAttachment) close() { _ = a.conn.Close() }

type terminalSession struct {
	id          string
	attachment  *terminalAttachment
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
	return &Manager{
		ctx: ctx, assignment: a, emit: emit,
		sessions: map[string]*terminalSession{}, starting: map[string]chan struct{}{},
	}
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

func (m *Manager) ServeWebSocket(w http.ResponseWriter, r *http.Request, id string) {
	if !terminalIDPattern.MatchString(id) {
		http.Error(w, "invalid terminal session", http.StatusBadRequest)
		return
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
				http.Error(w, "terminal execution is unavailable", http.StatusServiceUnavailable)
				return
			}
			m.mutex.Lock()
			continue
		}
		if len(m.sessions)+len(m.starting) >= maxTerminalSessions {
			m.mutex.Unlock()
			http.Error(w, "terminal session limit reached", http.StatusTooManyRequests)
			return
		}
		var err error
		if s, err = m.startSession(id); err != nil {
			m.mutex.Unlock()
			http.Error(w, "start terminal", http.StatusInternalServerError)
			return
		}
		created = true
		go m.read(s)
		break
	}
	m.mutex.Unlock()
	if created {
		m.Publish()
	}

	conn, err := wsUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(protocol.MaxMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(terminalWSReadTimeout))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(terminalWSReadTimeout))
	})
	_ = conn.SetCompressionLevel(flate.BestSpeed)
	att := &terminalAttachment{conn: conn}
	// Hold att.writeMu before publishing att so replay always precedes live PTY output.
	att.writeMu.Lock()
	m.mutex.Lock()
	if m.sessions[id] != s {
		m.mutex.Unlock()
		att.writeMu.Unlock()
		att.close()
		return
	}
	prev := s.attachment
	s.attachment = att
	replay := append([]byte(nil), s.output.Data...)
	m.mutex.Unlock()
	var replayErr error
	if len(replay) > 0 {
		_ = att.conn.SetWriteDeadline(time.Now().Add(terminalWSWriteTimeout))
		replayErr = att.conn.WriteMessage(websocket.BinaryMessage, replay)
	}
	att.writeMu.Unlock()
	if prev != nil {
		prev.closeReplaced()
	}
	pingDone := make(chan struct{})
	defer func() {
		close(pingDone)
		m.mutex.Lock()
		if s.attachment == att {
			s.attachment = nil
		}
		m.mutex.Unlock()
		att.close()
	}()
	if replayErr != nil {
		return
	}
	go func() {
		ticker := time.NewTicker(terminalWSPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-pingDone:
				return
			case <-m.ctx.Done():
				return
			case <-ticker.C:
				if att.sendPing() != nil {
					att.close()
					return
				}
			}
		}
	}()
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(terminalWSReadTimeout))
		if mt == websocket.TextMessage {
			var ctrl TerminalControl
			if json.Unmarshal(data, &ctrl) != nil || ctrl.Type != "resize" || ctrl.Columns < 2 || ctrl.Rows < 1 {
				return
			}
			if s.queue.Enqueue(terminalWrite{resize: &pty.Winsize{Cols: ctrl.Columns, Rows: ctrl.Rows}}) != nil {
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
				_ = att.sendBinary(content)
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
		att.closeNormal()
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
		att.closeNormal()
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
