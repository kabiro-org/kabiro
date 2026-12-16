package processes

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	processOutputFlushInterval = 30 * time.Millisecond
	processOutputFlushBytes    = 16 << 10
	processOutputMaxChunk      = 24 << 10
)

type managedProcess struct {
	opMu            sync.Mutex
	emitMu          sync.Mutex
	spec            protocol.Process
	command         *exec.Cmd
	state           string
	startedAt       time.Time
	exitCode        *int
	intentionalStop bool
	done            chan struct{}
	generation      uint64
	restarts        int
	startError      string
	pendingOutput   []byte
	pendingTimer    *time.Timer
	pendingSeq      uint64
}

type Manager struct {
	ctx         context.Context
	workspace   string
	onMessage   func(protocol.Message)
	mutex       sync.Mutex
	control     *control.Connection
	processes   map[string]*managedProcess
	order       []string
	recent      map[string][]byte
	fatal       chan error
	development bool
	// A shared Staging or Preview runtime has App channels only. Once it is ready, a crashed App
	// restarts with a bounded backoff, because nobody opens a Run bar there.
	supervised  bool
	supervising bool
	environment map[string]string
}

type managedProcessWriter struct {
	name    string
	manager *Manager
}

func NewManager(ctx context.Context, assignment protocol.Assignment) *Manager {
	manager := &Manager{
		ctx:   ctx,
		fatal: make(chan error, max(len(assignment.Processes), 1)),
	}
	manager.applyAssignmentLocked(assignment)
	return manager
}

func (manager *Manager) Development() bool {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.development
}

func (manager *Manager) Fatal() <-chan error {
	return manager.fatal
}

func (manager *Manager) State(name string) (state string, exitCode *int, done <-chan struct{}) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	process := manager.processes[name]
	if process == nil {
		return "", nil, nil
	}
	if process.exitCode != nil {
		code := *process.exitCode
		exitCode = &code
	}
	return process.state, exitCode, process.done
}

func (writer managedProcessWriter) Write(data []byte) (int, error) {
	writer.manager.bufferOutput(writer.name, data)
	return len(data), nil
}

func (manager *Manager) StartAll() error {
	manager.mutex.Lock()
	names := make([]string, 0, len(manager.order))
	for _, name := range manager.order {
		if process := manager.processes[name]; process != nil && process.spec.ShouldAutoStart() {
			names = append(names, name)
		}
	}
	manager.mutex.Unlock()
	for _, name := range names {
		if err := manager.Start(name); err != nil {
			if manager.failureIsFatal(name) {
				return err
			}
		}
	}
	return nil
}

// EnsureRunning starts a configured process if it is not already starting or
// running. Concurrent calls are idempotent and thread-safe.
func (manager *Manager) EnsureRunning(name string) error {
	err := manager.startProcess(name, explicitProcessStart, 0)
	if errors.Is(err, errProcessAlreadyActive) {
		return nil
	}
	return err
}

func (manager *Manager) StartupFailure(assignment protocol.Assignment) error {
	for _, channel := range assignment.Channels {
		manager.mutex.Lock()
		process := manager.processes[channel.Name]
		if process == nil || process.state != "failed" {
			manager.mutex.Unlock()
			continue
		}
		summary := fmt.Sprintf("channel %q process %q failed before readiness", channel.Name, process.spec.Name)
		if process.startError != "" {
			summary = fmt.Sprintf("channel %q process %q could not start (%s) before readiness",
				channel.Name, process.spec.Name, process.startError)
		} else if process.exitCode != nil {
			summary = fmt.Sprintf("channel %q process %q exited with code %d before readiness",
				channel.Name, process.spec.Name, *process.exitCode)
		}
		manager.mutex.Unlock()
		if detail := manager.StartupDiagnostic(channel.Name, assignment); detail != "" {
			summary += ": " + detail
		}
		return errors.New(summary)
	}
	return nil
}

func (manager *Manager) StartupDiagnostic(name string, assignment protocol.Assignment) string {
	manager.mutex.Lock()
	retained := manager.recent[name]
	// The rolling process tail may begin inside a line or credential.
	// Reuse the complete-line rule before making a retained diagnostic.
	output := (&processOutputTail{
		data: retained, truncated: len(retained) >= 32<<10,
	}).String()
	manager.mutex.Unlock()
	if detail := ProcessFailureDiagnostic(output, assignment); detail != "" {
		return detail
	}
	// A nonzero process or failed health probe is already authoritative.
	// CLI badges, version explanations and structured App logs do not need an
	// English "error" keyword to be useful. Label plain output as context.
	// Mask the complete captured output before choosing lines or trimming.
	// Either operation could otherwise remove part of a multiline credential.
	lines := strings.Split(strings.TrimSpace(maskRuntimeDiagnostic(output, assignment)), "\n")
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	if detail := compactRuntimeDiagnostic(strings.Join(lines, " ")); detail != "" {
		return "last App output: " + detail
	}
	return ""
}

func (manager *Manager) Action(name string, action string) error {
	if !isAppProcess(name) {
		return errors.New("only declared App processes can be controlled")
	}
	switch action {
	case "process-start":
		return manager.Start(name)
	case "process-stop":
		return manager.Stop(name)
	case "process-restart":
		if err := manager.Stop(name); err != nil {
			return err
		}
		return manager.Start(name)
	default:
		return errors.New("unsupported process action")
	}
}

type processStartKind uint8

const (
	explicitProcessStart processStartKind = iota
	scheduledProcessRestart
)

var errProcessAlreadyActive = errors.New("process is already active")

func (manager *Manager) Start(name string) error {
	return manager.startProcess(name, explicitProcessStart, 0)
}

func (manager *Manager) startProcess(name string, kind processStartKind, failedGeneration uint64) error {
	manager.mutex.Lock()
	process := manager.processes[name]
	manager.mutex.Unlock()
	if process == nil {
		return errors.New("declared process does not exist")
	}
	process.opMu.Lock()
	defer process.opMu.Unlock()

	manager.mutex.Lock()
	if manager.processes[name] != process {
		manager.mutex.Unlock()
		if kind == scheduledProcessRestart {
			return nil
		}
		return errors.New("declared process does not exist")
	}
	// A scheduled restart owns only the failed generation that requested it. Check
	// and claim that generation together, so Stop cannot be overtaken by a timer.
	if kind == scheduledProcessRestart && (manager.ctx.Err() != nil ||
		process.generation != failedGeneration || process.state != "failed") {
		manager.mutex.Unlock()
		return nil
	}
	if process.command != nil || process.state == "starting" || process.state == "running" {
		manager.mutex.Unlock()
		return errProcessAlreadyActive
	}
	process.generation++
	generation := process.generation
	process.state, process.startedAt, process.exitCode, process.startError = "starting", time.Time{}, nil, ""
	process.intentionalStop = false
	process.done = make(chan struct{})
	spec := process.spec
	workspace := manager.workspace
	environment := manager.environment
	manager.mutex.Unlock()
	manager.emitState(name)

	executable := procutil.ResolveWorkspaceExecutable(workspace, spec.Command[0])
	command := procutil.OwnedCommand(manager.ctx, executable, spec.Command[1:]...)
	command.Dir = workspace
	command.Env = procutil.AppendWorkspaceToolPath(workspace, procutil.AssignedEnvironment(os.Environ(), environment))
	for key, value := range spec.Env {
		command.Env = append(command.Env, key+"="+value)
	}
	command.WaitDelay = 3 * time.Second
	output := managedProcessWriter{name: name, manager: manager}
	command.Stdout = output
	command.Stderr = output
	if err := command.Start(); err != nil {
		manager.mutex.Lock()
		if process.generation == generation {
			process.state = "failed"
			code := -1
			process.exitCode = &code
			process.startError = err.Error()
			if len(process.startError) > 200 {
				process.startError = process.startError[:200]
			}
			close(process.done)
		}
		manager.mutex.Unlock()
		manager.emitState(name)
		return fmt.Errorf("start process %q: %w", name, err)
	}

	manager.mutex.Lock()
	process.command = command
	process.state = "running"
	process.startedAt = time.Now().UTC()
	manager.mutex.Unlock()
	manager.emitState(name)
	go manager.wait(name, generation, command)
	return nil
}

func (manager *Manager) wait(name string, generation uint64, command *exec.Cmd) {
	err := command.Wait()
	exitCode := command.ProcessState.ExitCode()
	manager.flushOutput(name)
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil || process.generation != generation {
		manager.mutex.Unlock()
		return
	}
	intentional := process.intentionalStop
	ranFor := time.Since(process.startedAt)
	process.command = nil
	process.exitCode = &exitCode
	if intentional || manager.ctx.Err() != nil {
		process.state = "stopped"
	} else {
		process.state = "failed"
	}
	close(process.done)
	manager.mutex.Unlock()
	manager.emitState(name)
	if !intentional && manager.ctx.Err() == nil && manager.shouldRestart(name) {
		go manager.restartAfterFailure(name, generation, ranFor)
	}
	if !intentional && manager.ctx.Err() == nil && manager.failureIsFatal(name) {
		if err == nil {
			err = fmt.Errorf("process %q exited with code %d", name, exitCode)
		} else {
			err = fmt.Errorf("process %q exited: %w", name, err)
		}
		select {
		case manager.fatal <- err:
		default:
		}
	}
}

func (manager *Manager) Stop(name string) error {
	manager.mutex.Lock()
	process := manager.processes[name]
	manager.mutex.Unlock()
	if process == nil {
		return errors.New("declared process does not exist")
	}
	process.opMu.Lock()
	defer process.opMu.Unlock()

	manager.mutex.Lock()
	command, done, state := process.command, process.done, process.state
	if command == nil {
		// No waiter owns a failed generation now. Retire only its pending restart,
		// without erasing the crash or invalidating an active waiter.
		if state == "failed" && manager.supervising && isAppProcess(name) {
			process.generation++
		}
		manager.mutex.Unlock()
		if state == "stopped" || state == "failed" {
			return nil
		}
		return errors.New("process is not running")
	}
	process.intentionalStop = true
	process.state = "stopping"
	manager.mutex.Unlock()
	manager.emitState(name)
	procutil.TerminateAssignedProcess(command)
	select {
	case <-done:
		return nil
	case <-time.After(2 * time.Second):
		procutil.StopAssignedProcess(command)
	case <-manager.ctx.Done():
		procutil.StopAssignedProcess(command)
		return manager.ctx.Err()
	}
	select {
	case <-done:
		return nil
	case <-manager.ctx.Done():
		return manager.ctx.Err()
	case <-time.After(3 * time.Second):
		return errors.New("process did not stop")
	}
}

func (manager *Manager) StopAll() {
	manager.mutex.Lock()
	procs := make([]*managedProcess, 0, len(manager.processes))
	for _, process := range manager.processes {
		procs = append(procs, process)
	}
	manager.mutex.Unlock()

	commands := make([]*exec.Cmd, 0, len(procs))
	waitChans := make([]<-chan struct{}, 0, len(procs))
	for _, process := range procs {
		process.opMu.Lock()
		manager.mutex.Lock()
		if process.command != nil {
			process.intentionalStop = true
			commands = append(commands, process.command)
			if process.done != nil {
				waitChans = append(waitChans, process.done)
			}
		} else if process.state == "failed" && manager.supervising && isAppProcess(process.spec.Name) {
			process.generation++
		}
		manager.mutex.Unlock()
		process.opMu.Unlock()
	}
	for _, command := range commands {
		procutil.StopAssignedProcess(command)
	}
	if len(waitChans) > 0 {
		deadline := time.NewTimer(5 * time.Second)
		defer deadline.Stop()
		for _, done := range waitChans {
			select {
			case <-done:
			case <-deadline.C:
				return
			}
		}
	}
}

func (manager *Manager) Connect(conn *control.Connection) {
	manager.mutex.Lock()
	manager.control = conn
	if conn == nil {
		manager.mutex.Unlock()
		return
	}
	names := append([]string(nil), manager.order...)
	manager.mutex.Unlock()
	for _, name := range names {
		manager.emitState(name)
		manager.connectOutput(name, conn)
	}
}

func (manager *Manager) connectOutput(name string, conn *control.Connection) {
	manager.mutex.Lock()
	process := manager.processes[name]
	manager.mutex.Unlock()
	if process != nil {
		process.emitMu.Lock()
		defer process.emitMu.Unlock()
	}
	manager.mutex.Lock()
	var pending []byte
	if process != nil {
		pending = process.drainPendingLocked()
	}
	output := append([]byte(nil), manager.recent[name]...)
	onMessage := manager.onMessage
	manager.mutex.Unlock()
	if len(pending) > 0 && onMessage != nil {
		emitProcessOutput(name, pending, nil, onMessage)
	}
	if len(output) > 0 {
		_ = conn.Write(protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(output)})
	}
}

func (manager *Manager) emitState(name string) {
	manager.mutex.Lock()
	process := manager.processes[name]
	conn := manager.control
	onMessage := manager.onMessage
	if process == nil {
		manager.mutex.Unlock()
		return
	}
	message := protocol.Message{Type: "process-state", Process: name, ProcessLabel: process.spec.Label, ProcessState: process.state}
	if !process.startedAt.IsZero() {
		message.StartedAt = process.startedAt.Format(time.RFC3339Nano)
	}
	if process.exitCode != nil {
		code := *process.exitCode
		message.ExitCode = &code
	}
	manager.mutex.Unlock()
	if onMessage != nil {
		onMessage(message)
	}
	if conn != nil {
		_ = conn.Write(message)
	}
}

func isAppProcess(name string) bool {
	return name == "app" || strings.HasPrefix(name, "app-")
}

func (manager *Manager) failureIsFatal(name string) bool {
	return !isAppProcess(name) && !(manager.Development() && name == "agent")
}
