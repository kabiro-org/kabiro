package commands

import (
	"context"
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

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

func (m *Manager) Start(in protocol.CommandRequest) (protocol.CommandView, error) {
	if !procutil.CommandIDPattern.MatchString(in.ID) || in.Command == "" || len(in.Command) > 64<<10 {
		return protocol.CommandView{}, errors.New("invalid command identity or input")
	}
	if in.Cwd == "" {
		in.Cwd = m.assignment.WorkspaceFolder
	}
	if !filepath.IsAbs(in.Cwd) || len(in.Cwd) > 4096 {
		return protocol.CommandView{}, errors.New("command working directory must be absolute")
	}
	m.mutex.Lock()
	if prev := m.commands[in.ID]; prev != nil {
		same := prev.command == in.Command && prev.cwd == in.Cwd && maps.Equal(prev.env, in.Env)
		view := snapshotCommand(prev, protocol.CommandRead{})
		m.mutex.Unlock()
		if !same {
			return protocol.CommandView{}, errors.New("command identity already records different input")
		}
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
		view:    protocol.CommandView{ID: in.ID, State: "starting"},
		command: in.Command, cwd: in.Cwd, env: maps.Clone(in.Env), process: proc, done: make(chan struct{}),
	}
	proc.Stdout, proc.Stderr = writerFunc(func(p []byte) (int, error) { m.mutex.Lock(); cmd.stdout.Append(p, commandOutputBytes); m.mutex.Unlock(); return len(p), nil }), writerFunc(func(p []byte) (int, error) { m.mutex.Lock(); cmd.stderr.Append(p, commandOutputBytes); m.mutex.Unlock(); return len(p), nil })
	m.commands[in.ID] = cmd
	m.mutex.Unlock()

	err := proc.Start()
	m.mutex.Lock()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err != nil {
		cmd.view.State, cmd.process, cmd.view.CompletedAt = "failed", nil, now
		close(cmd.done)
	} else {
		cmd.view.State, cmd.view.PID, cmd.view.StartedAt = "running", proc.Process.Pid, now
		if cmd.cancelled || m.ctx.Err() != nil {
			cmd.cancelled = true
			procutil.StopAssignedProcess(proc)
		}
	}
	view := snapshotCommand(cmd, protocol.CommandRead{})
	m.mutex.Unlock()
	m.publish(view)
	if err == nil {
		go m.wait(cmd, proc)
	}
	return view, nil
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
	if cmd.view.State == "running" || cmd.view.State == "starting" {
		cmd.cancelled = true
		if cmd.view.State == "running" {
			procutil.StopAssignedProcess(cmd.process)
		}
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

func (m *Manager) commandMessage(view protocol.CommandView, count int) (protocol.Message, bool) {
	view.Stdout, view.Stderr = nil, nil
	data, err := json.Marshal(view)
	if err != nil {
		return protocol.Message{}, false
	}
	return protocol.Message{Type: "command-state", Data: string(data), CommandCount: &count}, true
}

func (m *Manager) publish(view protocol.CommandView) {
	if m.send == nil {
		return
	}
	if msg, ok := m.commandMessage(view, m.ActiveCount()); ok {
		_ = m.send(msg)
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

func (m *Manager) ActiveCount() int { m.mutex.Lock(); defer m.mutex.Unlock(); return m.activeCountLocked() }

func (m *Manager) Snapshot() []protocol.Message {
	m.mutex.Lock()
	count := m.activeCountLocked()
	views := make([]protocol.CommandView, 0, len(m.commands))
	for _, c := range m.commands {
		views = append(views, snapshotCommand(c, protocol.CommandRead{}))
	}
	m.mutex.Unlock()
	msgs := make([]protocol.Message, 0, len(views))
	for _, v := range views {
		if msg, ok := m.commandMessage(v, count); ok {
			msgs = append(msgs, msg)
		}
	}
	return msgs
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
