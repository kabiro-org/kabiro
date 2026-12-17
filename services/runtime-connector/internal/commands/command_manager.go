package commands

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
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
)

// SnapshotView reads bounded output windows from optional tail buffers into view.
func SnapshotView(view protocol.CommandView, stdout, stderr *procutil.TailBuffer, cursor protocol.CommandRead, maxChunk uint64) protocol.CommandView {
	var lostOut, lostErr bool
	if stdout != nil {
		view.Stdout, view.StdoutFrom, view.StdoutNext, lostOut = stdout.Read(cursor.Stdout, maxChunk)
	}
	if stderr != nil {
		view.Stderr, view.StderrFrom, view.StderrNext, lostErr = stderr.Read(cursor.Stderr, maxChunk)
	}
	view.OutputLost = lostOut || lostErr
	if view.ExitCode != nil {
		code := *view.ExitCode
		view.ExitCode = &code
	}
	return view
}

// FinishView records exit metadata on view.
func FinishView(view *protocol.CommandView, exitCode int, cancelled bool) {
	view.ExitCode = &exitCode
	view.State = "exited"
	if cancelled {
		view.State = "cancelled"
	}
	view.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
}

// PublishView emits a compact command-state message without buffered output payloads.
func PublishView(send func(protocol.Message) error, view protocol.CommandView, activeCount *int) {
	if send == nil {
		return
	}
	view.Stdout, view.Stderr = nil, nil
	if data, err := json.Marshal(view); err == nil {
		_ = send(protocol.Message{Type: "command-state", Data: string(data), CommandCount: activeCount})
	}
}

// TrackCompleted appends id and returns IDs whose output (>128) or entry (>512) should be evicted.
func TrackCompleted(order *[]string, id string) (evictOutput, evictEntry string) {
	*order = append(*order, id)
	if len(*order) > 128 {
		evictOutput = (*order)[len(*order)-129]
	}
	if len(*order) > 512 {
		evictEntry = (*order)[0]
		*order = (*order)[1:]
	}
	return evictOutput, evictEntry
}

type workspaceCommand struct {
	view       protocol.CommandView
	definition string
	process    *exec.Cmd
	stdout     procutil.TailBuffer
	stderr     procutil.TailBuffer
	done       chan struct{}
	cancelled  bool
}

type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	mutex      sync.Mutex
	commands   map[string]*workspaceCommand
	completed  []string
	send       func(protocol.Message) error
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error) *Manager {
	return &Manager{ctx: ctx, assignment: assignment, commands: make(map[string]*workspaceCommand), send: send}
}

func (manager *Manager) Start(input protocol.CommandRequest) (protocol.CommandView, error) {
	if !procutil.CommandIDPattern.MatchString(input.ID) || input.Command == "" || len(input.Command) > 64<<10 {
		return protocol.CommandView{}, errors.New("invalid command identity or input")
	}
	if input.Digest != "" {
		if len(input.Digest) != 64 {
			return protocol.CommandView{}, errors.New("invalid command digest")
		}
		if _, err := hex.DecodeString(input.Digest); err != nil {
			return protocol.CommandView{}, errors.New("invalid command digest")
		}
	}
	if input.Cwd == "" {
		input.Cwd = manager.assignment.WorkspaceFolder
	}
	if !filepath.IsAbs(input.Cwd) || len(input.Cwd) > 4096 {
		return protocol.CommandView{}, errors.New("command working directory must be absolute")
	}
	definition, err := json.Marshal(input)
	if err != nil || len(definition) > 256<<10 {
		return protocol.CommandView{}, errors.New("invalid command definition")
	}
	hash := sha256.Sum256(definition)
	fingerprint := hex.EncodeToString(hash[:])
	manager.mutex.Lock()
	if previous := manager.commands[input.ID]; previous != nil {
		if previous.definition != fingerprint {
			manager.mutex.Unlock()
			return protocol.CommandView{}, errors.New("command identity already records different input")
		}
		view := manager.snapshot(previous, protocol.CommandRead{})
		manager.mutex.Unlock()
		return view, nil
	}
	if manager.activeCountLocked() >= maxConcurrentCommands || manager.ctx.Err() != nil {
		manager.mutex.Unlock()
		return protocol.CommandView{}, errors.New("command execution is unavailable")
	}
	process := procutil.OwnedCommand(manager.ctx, procutil.DefaultShell(), "-lc", input.Command)
	process.Dir = input.Cwd
	environment := procutil.AppendWorkspaceToolPath(manager.assignment.WorkspaceFolder, procutil.AssignedEnvironment(os.Environ(), manager.assignment.RuntimeEnvironment))
	process.Env = procutil.AssignedEnvironment(environment, input.Env)
	command := &workspaceCommand{
		view:       protocol.CommandView{ID: input.ID, Digest: input.Digest, State: "starting"},
		definition: fingerprint, process: process, done: make(chan struct{}),
	}
	process.Stdout = commandOutputWriter{manager: manager, command: command}
	process.Stderr = commandOutputWriter{manager: manager, command: command, stderr: true}
	// Keep the execution key before Start. Kabiro separately records dispatch intent durably.
	manager.commands[input.ID] = command
	manager.mutex.Unlock()

	err = process.Start()

	manager.mutex.Lock()
	if err != nil {
		command.view.State = "failed"
		command.process = nil
		command.view.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
		close(command.done)
		view := manager.snapshot(command, protocol.CommandRead{})
		manager.mutex.Unlock()
		manager.publish(view)
		return view, nil
	}
	command.view.State = "running"
	command.view.PID = process.Process.Pid
	command.view.StartedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if command.cancelled || manager.ctx.Err() != nil {
		command.cancelled = true
		procutil.StopAssignedProcess(process)
	}
	view := manager.snapshot(command, protocol.CommandRead{})
	manager.mutex.Unlock()
	manager.publish(view)
	go manager.wait(command, process)
	return view, nil
}

type commandOutputWriter struct {
	manager *Manager
	command *workspaceCommand
	stderr  bool
}

func (writer commandOutputWriter) Write(data []byte) (int, error) {
	writer.manager.mutex.Lock()
	if writer.stderr {
		writer.command.stderr.Append(data, commandOutputBytes)
	} else {
		writer.command.stdout.Append(data, commandOutputBytes)
	}
	writer.manager.mutex.Unlock()
	return len(data), nil
}

func (manager *Manager) snapshot(command *workspaceCommand, cursor protocol.CommandRead) protocol.CommandView {
	return SnapshotView(command.view, &command.stdout, &command.stderr, cursor, 0)
}

func (manager *Manager) Read(input protocol.CommandRead) (protocol.CommandView, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	command := manager.commands[input.ID]
	if command == nil {
		return protocol.CommandView{}, errors.New("command outcome is unavailable in this runtime")
	}
	return manager.snapshot(command, input), nil
}

func (manager *Manager) wait(command *workspaceCommand, process *exec.Cmd) {
	_ = process.Wait()
	manager.mutex.Lock()
	FinishView(&command.view, process.ProcessState.ExitCode(), command.cancelled || manager.ctx.Err() != nil)
	command.process = nil
	if outID, delID := TrackCompleted(&manager.completed, command.view.ID); outID != "" {
		if oldest := manager.commands[outID]; oldest != nil {
			oldest.stdout.Data, oldest.stderr.Data = nil, nil
		}
		if delID != "" {
			delete(manager.commands, delID)
		}
	}
	view := manager.snapshot(command, protocol.CommandRead{})
	close(command.done)
	manager.mutex.Unlock()
	manager.publish(view)
}

func cancelLocked(command *workspaceCommand) {
	if command.view.State == "running" {
		command.cancelled = true
		procutil.StopAssignedProcess(command.process)
	} else if command.view.State == "starting" {
		command.cancelled = true
	}
}

func (manager *Manager) Cancel(id string) (protocol.CommandView, error) {
	manager.mutex.Lock()
	command := manager.commands[id]
	if command == nil {
		manager.mutex.Unlock()
		return protocol.CommandView{}, errors.New("command outcome is unavailable in this runtime")
	}
	cancelLocked(command)
	view := manager.snapshot(command, protocol.CommandRead{})
	manager.mutex.Unlock()
	return view, nil
}

func (manager *Manager) publish(view protocol.CommandView) {
	// Transport loss never cancels an admitted command. Reconnect republishes compact state.
	count := manager.ActiveCount()
	PublishView(manager.send, view, &count)
}

func (manager *Manager) activeCountLocked() int {
	count := 0
	for _, command := range manager.commands {
		if command.view.State == "starting" || command.view.State == "running" {
			count++
		}
	}
	return count
}

func (manager *Manager) ActiveCount() int {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.activeCountLocked()
}

func (manager *Manager) Reconnect() {
	manager.mutex.Lock()
	views := make([]protocol.CommandView, 0, len(manager.commands))
	for _, command := range manager.commands {
		views = append(views, manager.snapshot(command, protocol.CommandRead{}))
	}
	manager.mutex.Unlock()
	for _, view := range views {
		manager.publish(view)
	}
}

func (manager *Manager) Close() {
	manager.mutex.Lock()
	commands := make([]*workspaceCommand, 0, len(manager.commands))
	for _, command := range manager.commands {
		cancelLocked(command)
		commands = append(commands, command)
	}
	manager.mutex.Unlock()
	for _, command := range commands {
		<-command.done
	}
}
