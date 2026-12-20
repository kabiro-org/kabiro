package commands

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	commandOutputBytes    = 32 << 10
	maxConcurrentCommands = 8
	maxRecentCompleted    = 64
)

type workspaceCommand struct {
	view           protocol.CommandView
	command, cwd   string
	env            map[string]string
	process        *exec.Cmd
	stdout, stderr procutil.TailBuffer
	done           chan struct{}
	cancelled      bool
}

type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	mutex      sync.Mutex
	commands   map[string]*workspaceCommand
	completed  []string
	send       func(protocol.Message) error
}

func NewManager(ctx context.Context, a protocol.Assignment, send func(protocol.Message) error) *Manager {
	return &Manager{ctx: ctx, assignment: a, commands: map[string]*workspaceCommand{}, send: send}
}

func (m *Manager) Start(in protocol.CommandRequest) (protocol.CommandView, error) {
	if !procutil.CommandIDPattern.MatchString(in.ID) || in.Command == "" || len(in.Command) > 64<<10 {
		return protocol.CommandView{}, errors.New("invalid command identity or input")
	}
	if in.Digest != "" {
		if _, err := hex.DecodeString(in.Digest); len(in.Digest) != 64 || err != nil {
			return protocol.CommandView{}, errors.New("invalid command digest")
		}
	}
	if in.Cwd == "" {
		in.Cwd = m.assignment.WorkspaceFolder
	}
	if !filepath.IsAbs(in.Cwd) || len(in.Cwd) > 4096 {
		return protocol.CommandView{}, errors.New("command working directory must be absolute")
	}
	m.mutex.Lock()
	if prev := m.commands[in.ID]; prev != nil {
		if prev.command != in.Command || prev.cwd != in.Cwd || prev.view.Digest != in.Digest || !maps.Equal(prev.env, in.Env) {
			m.mutex.Unlock()
			return protocol.CommandView{}, errors.New("command identity already records different input")
		}
		view := snapshotCommand(prev, protocol.CommandRead{})
		m.mutex.Unlock()
		return view, nil
	}
	if m.activeCountLocked() >= maxConcurrentCommands || m.ctx.Err() != nil {
		m.mutex.Unlock()
		return protocol.CommandView{}, errors.New("command execution is unavailable")
	}
	proc := procutil.OwnedCommand(m.ctx, procutil.DefaultShell(), "-lc", in.Command)
	proc.Dir = in.Cwd
	proc.Env = procutil.AssignedEnvironment(procutil.WorkspaceEnvironment(m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, nil, ""), in.Env)
	cmd := &workspaceCommand{
		view:    protocol.CommandView{ID: in.ID, Digest: in.Digest, State: "starting"},
		command: in.Command, cwd: in.Cwd, env: maps.Clone(in.Env), process: proc, done: make(chan struct{}),
	}
	proc.Stdout, proc.Stderr = commandOutputWriter{m, cmd, false}, commandOutputWriter{m, cmd, true}
	m.commands[in.ID] = cmd
	m.mutex.Unlock()

	err := proc.Start()
	m.mutex.Lock()
	if err != nil {
		cmd.view.State, cmd.process, cmd.view.CompletedAt = "failed", nil, time.Now().UTC().Format(time.RFC3339Nano)
		close(cmd.done)
		view := snapshotCommand(cmd, protocol.CommandRead{})
		m.mutex.Unlock()
		m.publish(view)
		return view, nil
	}
	cmd.view.State, cmd.view.PID, cmd.view.StartedAt = "running", proc.Process.Pid, time.Now().UTC().Format(time.RFC3339Nano)
	if cmd.cancelled || m.ctx.Err() != nil {
		cmd.cancelled = true
		procutil.StopAssignedProcess(proc)
	}
	view := snapshotCommand(cmd, protocol.CommandRead{})
	m.mutex.Unlock()
	m.publish(view)
	go m.wait(cmd, proc)
	return view, nil
}

type commandOutputWriter struct {
	manager *Manager
	command *workspaceCommand
	stderr  bool
}

func (w commandOutputWriter) Write(data []byte) (int, error) {
	w.manager.mutex.Lock()
	if w.stderr {
		w.command.stderr.Append(data, commandOutputBytes)
	} else {
		w.command.stdout.Append(data, commandOutputBytes)
	}
	w.manager.mutex.Unlock()
	return len(data), nil
}

func snapshotCommand(c *workspaceCommand, cur protocol.CommandRead) protocol.CommandView {
	v := c.view
	var lostOut, lostErr bool
	v.Stdout, v.StdoutFrom, v.StdoutNext, lostOut = c.stdout.Read(cur.Stdout, 0)
	v.Stderr, v.StderrFrom, v.StderrNext, lostErr = c.stderr.Read(cur.Stderr, 0)
	v.OutputLost = lostOut || lostErr
	if v.ExitCode != nil {
		code := *v.ExitCode
		v.ExitCode = &code
	}
	return v
}

func (m *Manager) Read(in protocol.CommandRead) (protocol.CommandView, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	cmd := m.commands[in.ID]
	if cmd == nil {
		return protocol.CommandView{}, errors.New("command outcome is unavailable in this runtime")
	}
	return snapshotCommand(cmd, in), nil
}

func (m *Manager) wait(cmd *workspaceCommand, proc *exec.Cmd) {
	_ = proc.Wait()
	m.mutex.Lock()
	code := proc.ProcessState.ExitCode()
	cmd.view.ExitCode, cmd.view.State = &code, "exited"
	if cmd.cancelled || m.ctx.Err() != nil {
		cmd.view.State = "cancelled"
	}
	cmd.view.CompletedAt, cmd.process = time.Now().UTC().Format(time.RFC3339Nano), nil
	m.completed = append(m.completed, cmd.view.ID)
	if len(m.completed) > maxRecentCompleted {
		delete(m.commands, m.completed[0])
		m.completed = m.completed[1:]
	}
	view := snapshotCommand(cmd, protocol.CommandRead{})
	close(cmd.done)
	m.mutex.Unlock()
	m.publish(view)
}

func cancelLocked(cmd *workspaceCommand) {
	if cmd.view.State == "running" {
		cmd.cancelled = true
		procutil.StopAssignedProcess(cmd.process)
	} else if cmd.view.State == "starting" {
		cmd.cancelled = true
	}
}

func (m *Manager) Cancel(id string) (protocol.CommandView, error) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	cmd := m.commands[id]
	if cmd == nil {
		return protocol.CommandView{}, errors.New("command outcome is unavailable in this runtime")
	}
	cancelLocked(cmd)
	return snapshotCommand(cmd, protocol.CommandRead{}), nil
}

func (m *Manager) publish(view protocol.CommandView) {
	if m.send == nil {
		return
	}
	count := m.ActiveCount()
	view.Stdout, view.Stderr = nil, nil
	if data, err := json.Marshal(view); err == nil {
		_ = m.send(protocol.Message{Type: "command-state", Data: string(data), CommandCount: &count})
	}
}

func (m *Manager) activeCountLocked() int {
	n := 0
	for _, c := range m.commands {
		if c.view.State == "starting" || c.view.State == "running" {
			n++
		}
	}
	return n
}

func (m *Manager) ActiveCount() int {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	return m.activeCountLocked()
}

func (m *Manager) Reconnect() {
	m.mutex.Lock()
	views := make([]protocol.CommandView, 0, len(m.commands))
	for _, c := range m.commands {
		views = append(views, snapshotCommand(c, protocol.CommandRead{}))
	}
	m.mutex.Unlock()
	for _, v := range views {
		m.publish(v)
	}
}

func (m *Manager) Close() {
	m.mutex.Lock()
	cmds := make([]*workspaceCommand, 0, len(m.commands))
	for _, c := range m.commands {
		cancelLocked(c)
		cmds = append(cmds, c)
	}
	m.mutex.Unlock()
	for _, c := range cmds {
		<-c.done
	}
}
