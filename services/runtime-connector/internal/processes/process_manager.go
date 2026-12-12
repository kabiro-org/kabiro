package processes

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type managedProcess struct {
	spec            protocol.Process
	command         *exec.Cmd
	state           string
	startedAt       time.Time
	exitCode        *int
	intentionalStop bool
	stopRequested   bool
	startCancel     context.CancelFunc
	done            chan struct{}
	generation      uint64
	restarts        int
	startError      string
}

type Manager struct {
	ctx         context.Context
	workspace   string
	output      io.Writer
	outputMu    sync.Mutex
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

func NewManager(ctx context.Context, assignment protocol.Assignment, output io.Writer) *Manager {
	manager := &Manager{
		ctx:         ctx,
		workspace:   assignment.WorkspaceFolder,
		output:      output,
		processes:   make(map[string]*managedProcess, len(assignment.Processes)),
		order:       make([]string, 0, len(assignment.Processes)),
		recent:      make(map[string][]byte, len(assignment.Processes)),
		fatal:       make(chan error, len(assignment.Processes)),
		environment: assignment.RuntimeEnvironment,
	}
	manager.supervised = len(assignment.Channels) > 0
	for _, channel := range assignment.Channels {
		if channel.Kind == "ide" {
			manager.development = true
		}
		if channel.Kind != "app" {
			manager.supervised = false
		}
	}
	for _, spec := range assignment.Processes {
		manager.processes[spec.Name] = &managedProcess{spec: spec, state: "stopped"}
		manager.order = append(manager.order, spec.Name)
	}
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
	for start := 0; start < len(data); start += 24 << 10 {
		end := min(start+(24<<10), len(data))
		if err := writer.manager.WriteOutput(writer.name, data[start:end]); err != nil {
			return 0, err
		}
	}
	return len(data), nil
}

func (manager *Manager) StartAll() error {
	manager.mutex.Lock()
	names := append([]string(nil), manager.order...)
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

func (manager *Manager) Start(name string) error {
	return manager.startProcess(name, explicitProcessStart, 0)
}

func (manager *Manager) startProcess(name string, kind processStartKind, failedGeneration uint64) error {
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil {
		manager.mutex.Unlock()
		return errors.New("declared process does not exist")
	}
	// A scheduled restart owns only the failed generation that requested it. Check
	// and claim that generation together, so Stop cannot be overtaken by a timer.
	if kind == scheduledProcessRestart && (manager.ctx.Err() != nil ||
		process.generation != failedGeneration || process.state != "failed") {
		manager.mutex.Unlock()
		return nil
	}
	if process.command != nil || process.state == "starting" || process.state == "running" || process.state == "stopping" {
		manager.mutex.Unlock()
		return errors.New("process is already active")
	}
	process.generation++
	generation := process.generation
	startCtx, startCancel := context.WithCancel(manager.ctx)
	process.state, process.startedAt, process.exitCode, process.startError = "starting", time.Time{}, nil, ""
	process.intentionalStop, process.stopRequested, process.startCancel = false, false, startCancel
	process.done = make(chan struct{})
	spec := process.spec
	manager.mutex.Unlock()
	manager.emitState(name)

	manager.mutex.Lock()
	aborted := process.generation != generation || process.stopRequested
	if aborted && process.generation == generation {
		process.state = "stopped"
		process.stopRequested = false
		process.startCancel = nil
		close(process.done)
	}
	manager.mutex.Unlock()
	if aborted {
		startCancel()
		manager.emitState(name)
		return errors.New("process stop requested while starting")
	}

	command := procutil.OwnedCommand(startCtx, spec.Command[0], spec.Command[1:]...)
	command.Dir = manager.workspace
	command.Env = procutil.AssignedEnvironment(os.Environ(), manager.environment)
	for key, value := range spec.Env {
		command.Env = append(command.Env, key+"="+value)
	}
	command.WaitDelay = 3 * time.Second
	output := managedProcessWriter{name: name, manager: manager}
	command.Stdout = output
	command.Stderr = output
	manager.mutex.Lock()
	stopped := process.generation != generation || process.stopRequested
	manager.mutex.Unlock()
	var startErr error
	if stopped {
		startErr = context.Canceled
	} else {
		startErr = command.Start()
	}
	if err := startErr; err != nil {
		startCancel()
		manager.mutex.Lock()
		stopRequested := false
		if process.generation == generation {
			process.startCancel = nil
			if process.stopRequested {
				stopRequested = true
				process.state = "stopped"
				process.stopRequested = false
			} else {
				process.state = "failed"
				code := -1
				process.exitCode = &code
				process.startError = err.Error()
				if len(process.startError) > 200 {
					process.startError = process.startError[:200]
				}
			}
			close(process.done)
		}
		manager.mutex.Unlock()
		manager.emitState(name)
		if stopRequested {
			return errors.New("process stop requested while starting")
		}
		return fmt.Errorf("start process %q: %w", name, err)
	}

	manager.mutex.Lock()
	if process.generation != generation || process.stopRequested {
		stopRequested := process.generation == generation && process.stopRequested
		if stopRequested {
			process.startCancel = nil
			process.stopRequested = false
		}
		manager.mutex.Unlock()
		startCancel()
		procutil.StopAssignedProcess(command)
		_ = command.Wait()
		if !stopRequested {
			return errors.New("process generation changed while starting")
		}
		manager.mutex.Lock()
		if process.generation == generation {
			process.state = "stopped"
			process.stopRequested = false
			close(process.done)
		}
		manager.mutex.Unlock()
		manager.emitState(name)
		return errors.New("process stop requested while starting")
	}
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
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil || process.generation != generation {
		manager.mutex.Unlock()
		return
	}
	intentional := process.intentionalStop
	ranFor := time.Since(process.startedAt)
	startCancel := process.startCancel
	process.startCancel = nil
	process.stopRequested = false
	process.command = nil
	process.exitCode = &exitCode
	if intentional || manager.ctx.Err() != nil {
		process.state = "stopped"
	} else {
		process.state = "failed"
	}
	close(process.done)
	manager.mutex.Unlock()
	if startCancel != nil {
		startCancel()
	}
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

// Supervise turns restarts on after the runtime reported its Apps ready, so a failing start is
// still reported as a start failure instead of being retried behind the caller's back.
func (manager *Manager) Supervise() {
	manager.mutex.Lock()
	manager.supervising = manager.supervised
	manager.mutex.Unlock()
}

func (manager *Manager) shouldRestart(name string) bool {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.supervising && isAppProcess(name)
}

const maximumAppRestarts = 5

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
		_ = manager.WriteOutput(name, []byte("Kabiro stopped restarting this App after repeated failures. Restart the runtime to retry.\n"))
		return
	}
	delay := min(time.Duration(1<<attempt)*time.Second, 30*time.Second)
	_ = manager.WriteOutput(name, []byte(fmt.Sprintf("The App exited. Kabiro restarts it in %d seconds (attempt %d of %d).\n", int(delay/time.Second), attempt, maximumAppRestarts)))
	select {
	case <-manager.ctx.Done():
		return
	case <-time.After(delay):
	}
	_ = manager.startProcess(name, scheduledProcessRestart, generation)
}

func (manager *Manager) Stop(name string) error {
	manager.mutex.Lock()
	process := manager.processes[name]
	if process == nil {
		manager.mutex.Unlock()
		return errors.New("declared process does not exist")
	}
	command, done := process.command, process.done
	state, generation := process.state, process.generation
	if command == nil {
		if state == "starting" || state == "stopping" {
			process.intentionalStop = true
			process.stopRequested = true
			startCancel := process.startCancel
			alreadyStopping := state == "stopping"
			process.state = "stopping"
			manager.mutex.Unlock()
			if startCancel != nil {
				startCancel()
			}
			if !alreadyStopping {
				manager.emitState(name)
			}
			if done == nil {
				return nil
			}
			select {
			case <-done:
				return nil
			case <-manager.ctx.Done():
				return manager.ctx.Err()
			case <-time.After(5 * time.Second):
				return errors.New("process did not stop")
			}
		}
		// No waiter owns a failed generation now. Retire only its pending restart,
		// without erasing the crash or invalidating an active or starting waiter.
		if state == "failed" && manager.supervising && isAppProcess(name) {
			process.generation = generation + 1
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
	commands := make([]*exec.Cmd, 0, len(manager.processes))
	cancels := make([]context.CancelFunc, 0, len(manager.processes))
	waitChans := make([]<-chan struct{}, 0, len(manager.processes))
	for _, process := range manager.processes {
		if process.command != nil {
			process.intentionalStop = true
			commands = append(commands, process.command)
			if process.done != nil {
				waitChans = append(waitChans, process.done)
			}
		} else if process.state == "starting" || process.state == "stopping" {
			process.intentionalStop = true
			process.stopRequested = true
			if process.startCancel != nil {
				cancels = append(cancels, process.startCancel)
			}
			if process.done != nil {
				waitChans = append(waitChans, process.done)
			}
		} else if process.state == "failed" && manager.supervising && isAppProcess(process.spec.Name) {
			process.generation++
		}
	}
	manager.mutex.Unlock()
	for _, cancel := range cancels {
		cancel()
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

// Reconfigure replaces declared process specs, workspace, supervision mode, and
// environment after StopAll() has stopped previous processes.
func (manager *Manager) Reconfigure(assignment protocol.Assignment) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	manager.workspace = assignment.WorkspaceFolder
	manager.environment = assignment.RuntimeEnvironment
	manager.development = false
	manager.supervised = len(assignment.Channels) > 0
	for _, channel := range assignment.Channels {
		if channel.Kind == "ide" {
			manager.development = true
		}
		if channel.Kind != "app" {
			manager.supervised = false
		}
	}
	manager.supervising = false
	manager.processes = make(map[string]*managedProcess, len(assignment.Processes))
	manager.order = make([]string, 0, len(assignment.Processes))
	manager.recent = make(map[string][]byte, len(assignment.Processes))
	for _, spec := range assignment.Processes {
		manager.processes[spec.Name] = &managedProcess{spec: spec, state: "stopped"}
		manager.order = append(manager.order, spec.Name)
	}
	for {
		select {
		case err := <-manager.fatal:
			_ = err
		default:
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
	names := append([]string(nil), manager.order...)
	manager.mutex.Unlock()
	for _, name := range names {
		manager.emitState(name)
		manager.mutex.Lock()
		output := append([]byte(nil), manager.recent[name]...)
		manager.mutex.Unlock()
		if len(output) > 0 {
			_ = conn.Write(protocol.Message{Type: "process-output", Process: name, Data: base64.StdEncoding.EncodeToString(output)})
		}
	}
}

func (manager *Manager) writeOutputLine(format string, args ...any) error {
	manager.outputMu.Lock()
	defer manager.outputMu.Unlock()
	if manager.output == nil {
		return nil
	}
	_, err := fmt.Fprintf(manager.output, format, args...)
	return err
}

func (manager *Manager) emitState(name string) {
	manager.mutex.Lock()
	process := manager.processes[name]
	conn := manager.control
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
	_ = manager.writeOutputLine("KABIRO_PROCESS_STATE %s %s\n", name, message.ProcessState)
	if conn != nil {
		_ = conn.Write(message)
	}
}

func (manager *Manager) WriteOutput(name string, data []byte) error {
	manager.mutex.Lock()
	manager.recent[name] = append(manager.recent[name], data...)
	if len(manager.recent[name]) > 32<<10 {
		manager.recent[name] = append([]byte(nil), manager.recent[name][len(manager.recent[name])-(32<<10):]...)
	}
	conn := manager.control
	manager.mutex.Unlock()
	encoded := base64.StdEncoding.EncodeToString(data)
	if err := manager.writeOutputLine("KABIRO_PROCESS_OUTPUT %s %s\n", name, encoded); err != nil {
		return err
	}
	if conn != nil {
		_ = conn.Write(protocol.Message{Type: "process-output", Process: name, Data: encoded})
	}
	return nil
}

func isAppProcess(name string) bool {
	return name == "app" || strings.HasPrefix(name, "app-")
}

func (manager *Manager) failureIsFatal(name string) bool {
	return !isAppProcess(name) && !(manager.Development() && name == "agent")
}
