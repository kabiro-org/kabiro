package processes

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	processOutputMaxChunk   = 24 << 10
	processRecentLimitBytes = 32 << 10
	maximumAppRestarts      = 5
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
	manager := &Manager{ctx: ctx, fatal: make(chan error, max(len(assignment.Processes), 1))}
	manager.applyAssignmentLocked(assignment)
	return manager
}

func (manager *Manager) applyAssignmentLocked(assignment protocol.Assignment) {
	manager.workspace, manager.environment = assignment.WorkspaceFolder, assignment.RuntimeEnvironment
	manager.development, manager.supervised, manager.supervising = false, len(assignment.Channels) > 0, false
	for _, ch := range assignment.Channels {
		if ch.Kind == "ide" {
			manager.development = true
		}
		if ch.Kind != "app" {
			manager.supervised = false
		}
	}
	manager.processes = make(map[string]*managedProcess, len(assignment.Processes))
	manager.order = make([]string, 0, len(assignment.Processes))
	manager.recent = make(map[string][]byte, len(assignment.Processes))
	for _, spec := range assignment.Processes {
		manager.processes[spec.Name] = &managedProcess{spec: spec, state: "stopped"}
		manager.order = append(manager.order, spec.Name)
	}
}

// Reconfigure replaces declared process specs, workspace, supervision mode, and
// environment after StopAll() has stopped previous processes.
func (manager *Manager) Reconfigure(assignment protocol.Assignment) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	manager.applyAssignmentLocked(assignment)
	for {
		select {
		case err := <-manager.fatal:
			_ = err
		default:
			return
		}
	}
}

// Supervise turns restarts on after the runtime reported its Apps ready, so a failing start is
// still reported as a start failure instead of being retried behind the caller's back.
func (manager *Manager) Supervise() {
	manager.mutex.Lock()
	manager.supervising = manager.supervised
	manager.mutex.Unlock()
}

func (manager *Manager) process(name string) *managedProcess {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.processes[name]
}

func (manager *Manager) Development() bool {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.development
}

func (manager *Manager) Fatal() <-chan error { return manager.fatal }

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
	writer.manager.WriteOutput(writer.name, data)
	return len(data), nil
}

func emitProcessOutput(name string, data []byte, conn *control.Connection, onMessage func(protocol.Message)) {
	if len(data) == 0 || (conn == nil && onMessage == nil) {
		return
	}
	_, _ = protocol.WriteChunks(data, processOutputMaxChunk, func(chunk []byte) error {
		deliverMessage(protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(chunk)}, conn, onMessage)
		return nil
	})
}

func (manager *Manager) WriteOutput(name string, data []byte) {
	if len(data) == 0 {
		return
	}
	process := manager.process(name)
	if process != nil {
		process.emitMu.Lock()
		defer process.emitMu.Unlock()
	}
	manager.mutex.Lock()
	recent := append(manager.recent[name], data...)
	if len(recent) > processRecentLimitBytes {
		recent = append([]byte(nil), recent[len(recent)-processRecentLimitBytes:]...)
	}
	manager.recent[name] = recent
	conn, onMessage := manager.control, manager.onMessage
	manager.mutex.Unlock()
	emitProcessOutput(name, data, conn, onMessage)
}

func (manager *Manager) StartAll() error {
	manager.mutex.Lock()
	names := make([]string, 0, len(manager.order))
	for _, name := range manager.order {
		if p := manager.processes[name]; p != nil && p.spec.ShouldAutoStart() {
			names = append(names, name)
		}
	}
	manager.mutex.Unlock()
	for _, name := range names {
		if err := manager.Start(name); err != nil && manager.failureIsFatal(name) {
			return err
		}
	}
	return nil
}

func (manager *Manager) EnsureRunning(name string) error {
	if err := manager.startProcess(name, explicitProcessStart, 0); !errors.Is(err, errProcessAlreadyActive) {
		return err
	}
	return nil
}

func (manager *Manager) StartupFailure(assignment protocol.Assignment) error {
	for _, channel := range assignment.Channels {
		manager.mutex.Lock()
		process := manager.processes[channel.Name]
		if process == nil || process.state != "failed" {
			manager.mutex.Unlock()
			continue
		}
		reason := "failed"
		if process.startError != "" {
			reason = fmt.Sprintf("could not start (%s)", process.startError)
		} else if process.exitCode != nil {
			reason = fmt.Sprintf("exited with code %d", *process.exitCode)
		}
		summary := fmt.Sprintf("channel %q process %q %s before readiness", channel.Name, process.spec.Name, reason)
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
	output := completeTailLines(manager.recent[name])
	manager.mutex.Unlock()
	if detail := ProcessFailureDiagnostic(output, assignment); detail != "" {
		return detail
	}
	lines := strings.Split(strings.TrimSpace(maskRuntimeDiagnostic(output, assignment)), "\n")
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	if detail := compactRuntimeDiagnostic(strings.Join(lines, " ")); detail != "" {
		return "last App output: " + detail
	}
	return ""
}

func (manager *Manager) Action(name, action string) error {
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
	process := manager.process(name)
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
	spec, workspace, environment := process.spec, manager.workspace, manager.environment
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
	command.Stdout, command.Stderr = output, output
	if err := command.Start(); err != nil {
		manager.mutex.Lock()
		if process.generation == generation {
			code := -1
			process.state, process.exitCode = "failed", &code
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
	process.command, process.state, process.startedAt = command, "running", time.Now().UTC()
	manager.mutex.Unlock()
	manager.emitState(name)
	go manager.wait(name, generation, command)
	return nil
}

func (manager *Manager) wait(name string, generation uint64, command *exec.Cmd) {
	err := command.Wait()
	exitCode := command.ProcessState.ExitCode()
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil || process.generation != generation {
		manager.mutex.Unlock()
		return
	}
	intentional := process.intentionalStop
	ranFor := time.Since(process.startedAt)
	process.command, process.exitCode = nil, &exitCode
	if intentional || manager.ctx.Err() != nil {
		process.state = "stopped"
	} else {
		process.state = "failed"
	}
	shouldRestart := !intentional && manager.ctx.Err() == nil && manager.supervising && isAppProcess(name)
	close(process.done)
	manager.mutex.Unlock()
	manager.emitState(name)

	if intentional || manager.ctx.Err() != nil {
		return
	}
	if shouldRestart {
		go manager.restartAfterFailure(name, generation, ranFor)
	}
	if manager.failureIsFatal(name) {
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

func (manager *Manager) restartAfterFailure(name string, generation uint64, ranFor time.Duration) {
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil || process.generation != generation || process.state != "failed" {
		manager.mutex.Unlock()
		return
	}
	if ranFor >= time.Minute {
		process.restarts = 0
	}
	process.restarts++
	attempt := process.restarts
	manager.mutex.Unlock()
	if attempt > maximumAppRestarts {
		manager.WriteOutput(name, []byte("Kabiro stopped restarting this App after repeated failures. Restart the runtime to retry.\n"))
		return
	}
	delay := min(time.Duration(1<<attempt)*time.Second, 30*time.Second)
	manager.WriteOutput(name, fmt.Appendf(nil, "The App exited. Kabiro restarts it in %d seconds (attempt %d of %d).\n", int(delay/time.Second), attempt, maximumAppRestarts))
	select {
	case <-manager.ctx.Done():
		return
	case <-time.After(delay):
	}
	_ = manager.startProcess(name, scheduledProcessRestart, generation)
}

func (manager *Manager) retireFailedRestartLocked(process *managedProcess) {
	if process.state == "failed" && manager.supervising && isAppProcess(process.spec.Name) {
		process.generation++
	}
}

func (manager *Manager) Stop(name string) error {
	process := manager.process(name)
	if process == nil {
		return errors.New("declared process does not exist")
	}
	process.opMu.Lock()
	defer process.opMu.Unlock()

	manager.mutex.Lock()
	command, done, state := process.command, process.done, process.state
	if command == nil {
		manager.retireFailedRestartLocked(process)
		manager.mutex.Unlock()
		if state == "stopped" || state == "failed" {
			return nil
		}
		return errors.New("process is not running")
	}
	process.intentionalStop, process.state = true, "stopping"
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
	procs := slices.Collect(maps.Values(manager.processes))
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
		} else {
			manager.retireFailedRestartLocked(process)
		}
		manager.mutex.Unlock()
		process.opMu.Unlock()
	}
	for _, command := range commands {
		procutil.StopAssignedProcess(command)
	}
	if len(waitChans) == 0 {
		return
	}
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

func (manager *Manager) Connect(conn *control.Connection) {
	manager.mutex.Lock()
	manager.control = conn
	if conn == nil {
		manager.mutex.Unlock()
		return
	}
	names := slices.Clone(manager.order)
	manager.mutex.Unlock()
	for _, name := range names {
		manager.emitState(name)
		process := manager.process(name)
		if process != nil {
			process.emitMu.Lock()
		}
		manager.mutex.Lock()
		output := slices.Clone(manager.recent[name])
		manager.mutex.Unlock()
		if len(output) > 0 {
			_ = conn.Write(protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(output)})
		}
		if process != nil {
			process.emitMu.Unlock()
		}
	}
}

func deliverMessage(message protocol.Message, conn *control.Connection, onMessage func(protocol.Message)) {
	if onMessage != nil {
		onMessage(message)
	}
	if conn != nil {
		_ = conn.Write(message)
	}
}

func (manager *Manager) emitState(name string) {
	manager.mutex.Lock()
	process, conn, onMessage := manager.processes[name], manager.control, manager.onMessage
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
	deliverMessage(message, conn, onMessage)
}

func isAppProcess(name string) bool {
	return name == "app" || strings.HasPrefix(name, "app-")
}

func (manager *Manager) failureIsFatal(name string) bool {
	return !isAppProcess(name) && !(manager.Development() && name == "agent")
}
