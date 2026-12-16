package terminal

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"strings"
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
)

var terminalIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

type TerminalControl struct {
	Type    string `json:"type"`
	Columns uint16 `json:"columns"`
	Rows    uint16 `json:"rows"`
}

type CommandInput struct {
	ID      string `json:"id"`
	Input   []byte `json:"input,omitempty"`
	Columns uint16 `json:"columns,omitempty"`
	Rows    uint16 `json:"rows,omitempty"`
}

type terminalWrite struct {
	data   []byte
	resize *pty.Winsize
}

type terminalSession struct {
	id         string
	file       *os.File
	command    *exec.Cmd
	attachment string
	output     procutil.TailBuffer
	executable os.FileInfo
	cpu        uint64 //nolint:unused // Read on Linux by terminal_activity_linux.go.
	managed    bool
	digest     string
	startedAt  string
	cancelled  bool
	writes      chan terminalWrite
	writeDone   chan struct{}
	writeExited chan struct{}
	stopOnce    sync.Once
	closeOnce   sync.Once
}

func (session *terminalSession) closeWrites() {
	session.stopOnce.Do(func() {
		if session.writeDone != nil {
			close(session.writeDone)
		}
	})
}

func (session *terminalSession) closeFile() {
	session.closeWrites()
	if session.writeExited != nil {
		<-session.writeExited
	}
	session.closeOnce.Do(func() {
		if session.file != nil {
			_ = session.file.Close()
		}
	})
}

func (session *terminalSession) enqueueWrite(item terminalWrite) error {
	select {
	case <-session.writeDone:
		return errors.New("terminal session is closed")
	default:
	}
	select {
	case <-session.writeDone:
		return errors.New("terminal session is closed")
	case session.writes <- item:
		return nil
	default:
		return errors.New("terminal input queue is full")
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
	completed  map[string]protocol.CommandView
	closedIDs  []string
}

func (manager *Manager) sendWebSocket(streamID string, payload []byte) error {
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if manager.sendBinary == nil {
		return errors.New("binary sender is unavailable")
	}
	return manager.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, streamID, payload)
}

func (manager *Manager) Observation() protocol.Message {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	count, revision := len(manager.sessions), manager.revision
	busy := 0
	for _, session := range manager.sessions {
		if terminalBusy(session) {
			busy++
		}
	}
	if manager.busy != busy {
		manager.busy = busy
		manager.revision++
		revision = manager.revision
	}
	return protocol.Message{Type: "terminal-state", TerminalCount: &count, TerminalBusy: &busy, TerminalRevision: &revision}
}

func (manager *Manager) Publish() {
	_ = manager.send(manager.Observation())
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) *Manager {
	return &Manager{
		ctx: ctx, assignment: assignment, send: send, sendBinary: sendBinary,
		sessions:  make(map[string]*terminalSession),
		starting:  make(map[string]chan struct{}),
		streams:   make(map[string]string),
		completed: make(map[string]protocol.CommandView),
	}
}

func stopTerminalSession(session *terminalSession) {
	session.closeWrites()
	_ = session.file.Close()
	if session.command.Process != nil {
		_ = syscall.Kill(-session.command.Process.Pid, syscall.SIGKILL)
		_ = session.command.Process.Kill()
	}
	_ = session.command.Wait()
}

// startSession starts a new terminal outside manager.mutex while holding a
// per-id reservation slot so capacity, deduplication and CloseAll stay race-free.
func (manager *Manager) startSession(id string, managed bool, digest string) (*terminalSession, error) {
	done := make(chan struct{})
	manager.starting[id] = done
	manager.mutex.Unlock()
	created, err := manager.start(id)
	manager.mutex.Lock()
	delete(manager.starting, id)
	close(done)
	if err != nil {
		return nil, err
	}
	if manager.ctx.Err() != nil {
		manager.mutex.Unlock()
		stopTerminalSession(created)
		manager.mutex.Lock()
		return nil, errors.New("terminal execution is unavailable")
	}
	created.managed = managed
	created.digest = digest
	manager.sessions[id] = created
	manager.revision++
	go manager.writeLoop(created)
	return created, nil
}

func (manager *Manager) Attach(message protocol.Message) {
	id := strings.TrimPrefix(message.Path, "/")
	if message.StreamID == "" || !terminalIDPattern.MatchString(id) {
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "invalid terminal session"})
		return
	}
	manager.mutex.Lock()
	var session *terminalSession
	createdSession := false
	for {
		if session = manager.sessions[id]; session != nil {
			break
		}
		if wait := manager.starting[id]; wait != nil {
			manager.mutex.Unlock()
			select {
			case <-wait:
			case <-manager.ctx.Done():
				return
			}
			manager.mutex.Lock()
			continue
		}
		if len(manager.sessions)+len(manager.starting) >= maxTerminalSessions {
			manager.mutex.Unlock()
			_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "terminal session limit reached"})
			return
		}
		var err error
		session, err = manager.startSession(id, false, "")
		if err != nil {
			manager.mutex.Unlock()
			_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "start terminal"})
			return
		}
		createdSession = true
		go manager.read(session)
		break
	}
	replacedStream := ""
	if session.attachment != "" && session.attachment != message.StreamID {
		replacedStream = session.attachment
		delete(manager.streams, replacedStream)
	}
	session.attachment = message.StreamID
	manager.streams[message.StreamID] = id
	replay := append([]byte(nil), session.output.Data...)
	manager.mutex.Unlock()
	if replacedStream != "" {
		_ = manager.send(protocol.Message{Type: "stream-close", StreamID: replacedStream})
	}
	if createdSession {
		manager.Publish()
	}
	if err := manager.send(protocol.Message{Type: "websocket-ready", StreamID: message.StreamID}); err != nil {
		manager.Detach(message.StreamID)
		return
	}
	if len(replay) > 0 {
		_ = manager.sendWebSocket(message.StreamID, replay)
	}
}

func (manager *Manager) start(id string) (*terminalSession, error) {
	command := exec.CommandContext(manager.ctx, procutil.DefaultShell(), "-l")
	command.Dir = manager.assignment.WorkspaceFolder
	command.Env = append(procutil.AppendWorkspaceToolPath(manager.assignment.WorkspaceFolder, procutil.AssignedEnvironment(os.Environ(), manager.assignment.RuntimeEnvironment)), "TERM=xterm-256color")
	file, err := pty.StartWithSize(command, &pty.Winsize{Rows: 30, Cols: 100})
	if err != nil {
		return nil, err
	}
	executable, _ := os.Stat(command.Path)
	return &terminalSession{
		id:         id,
		file:       file,
		command:    command,
		executable: executable,
		startedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		writes:      make(chan terminalWrite, terminalWriteQueueSize),
		writeDone:   make(chan struct{}),
		writeExited: make(chan struct{}),
	}, nil
}

func (manager *Manager) writeLoop(session *terminalSession) {
	defer close(session.writeExited)
	for {
		select {
		case <-session.writeDone:
			return
		case item := <-session.writes:
			select {
			case <-session.writeDone:
				return
			default:
			}
			if item.resize != nil {
				_ = pty.Setsize(session.file, item.resize)
				continue
			}
			if _, err := session.file.Write(item.data); err != nil {
				return
			}
		}
	}
}

func (manager *Manager) read(session *terminalSession) {
	defer session.closeFile()
	buffer := make([]byte, 32<<10)
	for {
		count, err := session.file.Read(buffer)
		if count > 0 {
			content := append([]byte(nil), buffer[:count]...)
			manager.mutex.Lock()
			session.output.Append(content, maxTerminalScrollback)
			streamID := session.attachment
			manager.mutex.Unlock()
			if streamID != "" {
				_ = manager.sendWebSocket(streamID, content)
			}
		}
		if err != nil {
			break
		}
	}
	_ = session.command.Wait()
	manager.mutex.Lock()
	var final *protocol.CommandView
	if session.managed {
		view := manager.commandSnapshot(session, session.output.Total-uint64(len(session.output.Data)))
		view.Stdout = append([]byte(nil), session.output.Data...)
		view.StdoutNext = session.output.Total
		view.State = "exited"
		if session.cancelled || manager.ctx.Err() != nil {
			view.State = "cancelled"
		}
		view.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
		code := session.command.ProcessState.ExitCode()
		view.ExitCode = &code
		manager.completed[session.id] = view
		manager.closedIDs = append(manager.closedIDs, session.id)
		if len(manager.closedIDs) > 128 {
			if old, ok := manager.completed[manager.closedIDs[len(manager.closedIDs)-129]]; ok {
				old.Stdout = nil
				old.StdoutFrom = old.StdoutNext
				manager.completed[old.ID] = old
			}
		}
		if len(manager.closedIDs) > 512 {
			delete(manager.completed, manager.closedIDs[0])
			manager.closedIDs = manager.closedIDs[1:]
		}
		final = &view
	}
	current := manager.sessions[session.id]
	if current == session {
		delete(manager.sessions, session.id)
		manager.revision++
		if session.attachment != "" {
			delete(manager.streams, session.attachment)
		}
	}
	streamID := session.attachment
	manager.mutex.Unlock()
	if final != nil {
		final.Stdout = nil
		data, _ := json.Marshal(final)
		_ = manager.send(protocol.Message{Type: "command-state", Data: string(data)})
	}
	if current == session {
		manager.Publish()
	}
	if streamID != "" {
		_ = manager.send(protocol.Message{Type: "stream-close", StreamID: streamID})
	}
}

func (manager *Manager) Write(message protocol.Message) (bool, error) {
	data, err := message.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes {
		return true, errors.New("invalid terminal message")
	}
	manager.mutex.Lock()
	id, attached := manager.streams[message.StreamID]
	session := manager.sessions[id]
	manager.mutex.Unlock()
	if !attached {
		return false, nil
	}
	if session == nil {
		return true, errors.New("terminal session is not attached")
	}
	if message.MessageType == websocket.TextMessage {
		var control TerminalControl
		if json.Unmarshal(data, &control) != nil || control.Type != "resize" || control.Columns < 2 || control.Rows < 1 {
			return true, errors.New("invalid terminal control")
		}
		return true, session.enqueueWrite(terminalWrite{resize: &pty.Winsize{Cols: control.Columns, Rows: control.Rows}})
	}
	if message.MessageType != websocket.BinaryMessage {
		return true, errors.New("invalid terminal message type")
	}
	return true, session.enqueueWrite(terminalWrite{data: append([]byte(nil), data...)})
}

func (manager *Manager) Detach(streamID string) bool {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	id, exists := manager.streams[streamID]
	if !exists {
		return false
	}
	delete(manager.streams, streamID)
	if session := manager.sessions[id]; session != nil && session.attachment == streamID {
		session.attachment = ""
	}
	return true
}

func (manager *Manager) DetachAll() {
	manager.mutex.Lock()
	manager.streams = make(map[string]string)
	for _, session := range manager.sessions {
		session.attachment = ""
	}
	manager.mutex.Unlock()
}

func (manager *Manager) Close(id string) error {
	if !terminalIDPattern.MatchString(id) {
		return errors.New("invalid terminal session")
	}
	manager.mutex.Lock()
	session := manager.sessions[id]
	if session == nil {
		manager.mutex.Unlock()
		return nil
	}
	delete(manager.sessions, id)
	session.cancelled = true
	manager.revision++
	streamID := session.attachment
	if streamID != "" {
		delete(manager.streams, streamID)
		session.attachment = ""
	}
	manager.mutex.Unlock()
	manager.Publish()
	session.closeWrites()
	if session.command.Process != nil {
		_ = syscall.Kill(-session.command.Process.Pid, syscall.SIGKILL)
		_ = session.command.Process.Kill()
	}
	session.closeFile()
	if streamID != "" {
		_ = manager.send(protocol.Message{Type: "stream-close", StreamID: streamID})
	}
	return nil
}

func (manager *Manager) CloseAll() {
	for {
		manager.mutex.Lock()
		var waits []chan struct{}
		for _, ch := range manager.starting {
			waits = append(waits, ch)
		}
		if len(waits) == 0 {
			ids := make([]string, 0, len(manager.sessions))
			for id := range manager.sessions {
				ids = append(ids, id)
			}
			manager.mutex.Unlock()
			for _, id := range ids {
				_ = manager.Close(id)
			}
			return
		}
		manager.mutex.Unlock()
		for _, ch := range waits {
			<-ch
		}
	}
}
