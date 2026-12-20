package processes

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	processOutputMaxChunk   = 24 << 10
	processRecentLimitBytes = 32 << 10
	maximumAppRestarts      = 5
)

var (
	ansiEscape              = regexp.MustCompile(`(?:\x1b\[|\x{009b})[0-?]*[ -/]*[@-~]`)
	failureTokens           = []string{"error", "failed", "failure", "not found", "denied", "not permitted"}
	errProcessAlreadyActive = errors.New("process is already active")
)

type processStartKind uint8

const (
	explicitProcessStart processStartKind = iota
	scheduledProcessRestart
)

type managedProcess struct {
	opMu, emitMu    sync.Mutex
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
	ctx                                  context.Context
	workspace                            string
	mutex                                sync.Mutex
	control                              *control.Connection
	processes                            map[string]*managedProcess
	order                                []string
	recent                               map[string][]byte
	fatal                                chan error
	development, supervised, supervising bool
	environment                          map[string]string
}

type managedProcessWriter struct {
	name    string
	manager *Manager
}

func (w managedProcessWriter) Write(data []byte) (int, error) {
	w.manager.WriteOutput(w.name, data)
	return len(data), nil
}

func NewManager(ctx context.Context, assignment protocol.Assignment) *Manager {
	m := &Manager{ctx: ctx, fatal: make(chan error, max(len(assignment.Processes), 1))}
	m.applyAssignmentLocked(assignment)
	return m
}

func (m *Manager) applyAssignmentLocked(a protocol.Assignment) {
	m.workspace, m.environment = a.WorkspaceFolder, a.RuntimeEnvironment
	m.development, m.supervised, m.supervising = false, len(a.Channels) > 0, false
	for _, ch := range a.Channels {
		if ch.Kind == "ide" {
			m.development = true
		}
		if ch.Kind != "app" {
			m.supervised = false
		}
	}
	m.processes = make(map[string]*managedProcess, len(a.Processes))
	m.order = make([]string, 0, len(a.Processes))
	m.recent = make(map[string][]byte, len(a.Processes))
	for _, spec := range a.Processes {
		m.processes[spec.Name] = &managedProcess{spec: spec, state: "stopped"}
		m.order = append(m.order, spec.Name)
	}
}

func (m *Manager) Reconfigure(a protocol.Assignment) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	m.applyAssignmentLocked(a)
	for {
		select {
		case err := <-m.fatal:
			_ = err
		default:
			return
		}
	}
}

func (m *Manager) Supervise() { m.mutex.Lock(); m.supervising = m.supervised; m.mutex.Unlock() }

func (m *Manager) process(name string) *managedProcess {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	return m.processes[name]
}

func (m *Manager) Development() bool {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	return m.development
}

func (m *Manager) Fatal() <-chan error { return m.fatal }

func (m *Manager) State(name string) (state string, exitCode *int, done <-chan struct{}) {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	p := m.processes[name]
	if p == nil {
		return "", nil, nil
	}
	if p.exitCode != nil {
		code := *p.exitCode
		exitCode = &code
	}
	return p.state, exitCode, p.done
}

func (m *Manager) WriteOutput(name string, data []byte) {
	if len(data) == 0 {
		return
	}
	if p := m.process(name); p != nil {
		p.emitMu.Lock()
		defer p.emitMu.Unlock()
	}
	m.mutex.Lock()
	recent := append(m.recent[name], data...)
	if len(recent) > processRecentLimitBytes {
		recent = append([]byte(nil), recent[len(recent)-processRecentLimitBytes:]...)
	}
	m.recent[name] = recent
	conn := m.control
	m.mutex.Unlock()
	if conn != nil {
		_, _ = protocol.WriteChunks(data, processOutputMaxChunk, func(chunk []byte) error {
			_ = conn.WriteBinary(protocol.BinaryOpProcessOutput, 0, name, chunk)
			return nil
		})
	}
}

func (m *Manager) StartAll() error {
	m.mutex.Lock()
	names := make([]string, 0, len(m.order))
	for _, name := range m.order {
		if p := m.processes[name]; p != nil && p.spec.ShouldAutoStart() {
			names = append(names, name)
		}
	}
	m.mutex.Unlock()
	for _, name := range names {
		if err := m.Start(name); err != nil && m.failureIsFatal(name) {
			return err
		}
	}
	return nil
}

func (m *Manager) EnsureRunning(name string) error {
	if err := m.startProcess(name, explicitProcessStart, 0); !errors.Is(err, errProcessAlreadyActive) {
		return err
	}
	return nil
}

func (m *Manager) StartupFailure(a protocol.Assignment) error {
	for _, ch := range a.Channels {
		m.mutex.Lock()
		p := m.processes[ch.Name]
		if p == nil || p.state != "failed" {
			m.mutex.Unlock()
			continue
		}
		reason := "failed"
		if p.startError != "" {
			reason = fmt.Sprintf("could not start (%s)", p.startError)
		} else if p.exitCode != nil {
			reason = fmt.Sprintf("exited with code %d", *p.exitCode)
		}
		summary := fmt.Sprintf("channel %q process %q %s before readiness", ch.Name, p.spec.Name, reason)
		m.mutex.Unlock()
		if detail := m.StartupDiagnostic(ch.Name, a); detail != "" {
			summary += ": " + detail
		}
		return errors.New(summary)
	}
	return nil
}

func (m *Manager) StartupDiagnostic(name string, a protocol.Assignment) string {
	m.mutex.Lock()
	raw := m.recent[name]
	m.mutex.Unlock()
	output := string(raw)
	if len(raw) >= processRecentLimitBytes {
		_, output, _ = strings.Cut(output, "\n")
	}
	if detail := ProcessFailureDiagnostic(output, a); detail != "" {
		return detail
	}
	lines := strings.Split(strings.TrimSpace(maskRuntimeDiagnostic(output, a)), "\n")
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	if detail := compactRuntimeDiagnostic(strings.Join(lines, " ")); detail != "" {
		return "last App output: " + detail
	}
	return ""
}

func (m *Manager) Action(name, action string) error {
	if !isAppProcess(name) {
		return errors.New("only declared App processes can be controlled")
	}
	switch action {
	case "process-start":
		return m.Start(name)
	case "process-stop":
		return m.Stop(name)
	case "process-restart":
		if err := m.Stop(name); err != nil {
			return err
		}
		return m.Start(name)
	default:
		return errors.New("unsupported process action")
	}
}

func (m *Manager) Start(name string) error { return m.startProcess(name, explicitProcessStart, 0) }

func (m *Manager) startProcess(name string, kind processStartKind, failedGen uint64) error {
	p := m.process(name)
	if p == nil {
		return errors.New("declared process does not exist")
	}
	p.opMu.Lock()
	defer p.opMu.Unlock()

	m.mutex.Lock()
	if m.processes[name] != p {
		m.mutex.Unlock()
		if kind == scheduledProcessRestart {
			return nil
		}
		return errors.New("declared process does not exist")
	}
	if kind == scheduledProcessRestart && (m.ctx.Err() != nil || p.generation != failedGen || p.state != "failed") {
		m.mutex.Unlock()
		return nil
	}
	if p.command != nil || p.state == "starting" || p.state == "running" {
		m.mutex.Unlock()
		return errProcessAlreadyActive
	}
	p.generation++
	gen := p.generation
	p.state, p.startedAt, p.exitCode, p.startError, p.intentionalStop, p.done = "starting", time.Time{}, nil, "", false, make(chan struct{})
	spec, workspace, env := p.spec, m.workspace, m.environment
	m.mutex.Unlock()
	m.emitState(name)

	cmd := procutil.OwnedCommand(m.ctx, procutil.ResolveWorkspaceExecutable(workspace, spec.Command[0]), spec.Command[1:]...)
	cmd.Dir, cmd.WaitDelay = workspace, 3*time.Second
	cmd.Env = procutil.AppendWorkspaceToolPath(workspace, procutil.AssignedEnvironment(os.Environ(), env))
	for k, v := range spec.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	out := managedProcessWriter{name: name, manager: m}
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		m.mutex.Lock()
		if p.generation == gen {
			code := -1
			p.state, p.exitCode, p.startError = "failed", &code, err.Error()
			if len(p.startError) > 200 {
				p.startError = p.startError[:200]
			}
			close(p.done)
		}
		m.mutex.Unlock()
		m.emitState(name)
		return fmt.Errorf("start process %q: %w", name, err)
	}
	m.mutex.Lock()
	p.command, p.state, p.startedAt = cmd, "running", time.Now().UTC()
	m.mutex.Unlock()
	m.emitState(name)
	go m.wait(name, gen, cmd)
	return nil
}

func (m *Manager) wait(name string, gen uint64, cmd *exec.Cmd) {
	err := cmd.Wait()
	exitCode := cmd.ProcessState.ExitCode()
	m.mutex.Lock()
	p := m.processes[name]
	if p == nil || p.generation != gen {
		m.mutex.Unlock()
		return
	}
	intentional, ranFor := p.intentionalStop, time.Since(p.startedAt)
	p.command, p.exitCode = nil, &exitCode
	if intentional || m.ctx.Err() != nil {
		p.state = "stopped"
	} else {
		p.state = "failed"
	}
	shouldRestart := !intentional && m.ctx.Err() == nil && m.supervising && isAppProcess(name)
	close(p.done)
	m.mutex.Unlock()
	m.emitState(name)

	if intentional || m.ctx.Err() != nil {
		return
	}
	if shouldRestart {
		go m.restartAfterFailure(name, gen, ranFor)
	}
	if m.failureIsFatal(name) {
		if err == nil {
			err = fmt.Errorf("process %q exited with code %d", name, exitCode)
		} else {
			err = fmt.Errorf("process %q exited: %w", name, err)
		}
		select {
		case m.fatal <- err:
		default:
		}
	}
}

func (m *Manager) restartAfterFailure(name string, gen uint64, ranFor time.Duration) {
	m.mutex.Lock()
	p := m.processes[name]
	if p == nil || p.generation != gen || p.state != "failed" {
		m.mutex.Unlock()
		return
	}
	if ranFor >= time.Minute {
		p.restarts = 0
	}
	p.restarts++
	attempt := p.restarts
	m.mutex.Unlock()
	if attempt > maximumAppRestarts {
		m.WriteOutput(name, []byte("Kabiro stopped restarting this App after repeated failures. Restart the runtime to retry.\n"))
		return
	}
	delay := min(time.Duration(1<<attempt)*time.Second, 30*time.Second)
	m.WriteOutput(name, fmt.Appendf(nil, "The App exited. Kabiro restarts it in %d seconds (attempt %d of %d).\n", int(delay/time.Second), attempt, maximumAppRestarts))
	select {
	case <-m.ctx.Done():
		return
	case <-time.After(delay):
	}
	_ = m.startProcess(name, scheduledProcessRestart, gen)
}

func (m *Manager) retireFailedRestartLocked(p *managedProcess) {
	if p.state == "failed" && m.supervising && isAppProcess(p.spec.Name) {
		p.generation++
	}
}

func (m *Manager) Stop(name string) error {
	p := m.process(name)
	if p == nil {
		return errors.New("declared process does not exist")
	}
	p.opMu.Lock()
	defer p.opMu.Unlock()

	m.mutex.Lock()
	cmd, done, state := p.command, p.done, p.state
	if cmd == nil {
		m.retireFailedRestartLocked(p)
		m.mutex.Unlock()
		if state == "stopped" || state == "failed" {
			return nil
		}
		return errors.New("process is not running")
	}
	p.intentionalStop, p.state = true, "stopping"
	m.mutex.Unlock()
	m.emitState(name)

	procutil.TerminateAssignedProcess(cmd)
	select {
	case <-done:
		return nil
	case <-time.After(2 * time.Second):
		procutil.StopAssignedProcess(cmd)
	case <-m.ctx.Done():
		procutil.StopAssignedProcess(cmd)
		return m.ctx.Err()
	}
	select {
	case <-done:
		return nil
	case <-m.ctx.Done():
		return m.ctx.Err()
	case <-time.After(3 * time.Second):
		return errors.New("process did not stop")
	}
}

func (m *Manager) StopAll() {
	m.mutex.Lock()
	procs := slices.Collect(maps.Values(m.processes))
	m.mutex.Unlock()
	var cmds []*exec.Cmd
	var waits []<-chan struct{}
	for _, p := range procs {
		p.opMu.Lock()
		m.mutex.Lock()
		if p.command != nil {
			p.intentionalStop = true
			cmds = append(cmds, p.command)
			if p.done != nil {
				waits = append(waits, p.done)
			}
		} else {
			m.retireFailedRestartLocked(p)
		}
		m.mutex.Unlock()
		p.opMu.Unlock()
	}
	for _, cmd := range cmds {
		procutil.StopAssignedProcess(cmd)
	}
	if len(waits) == 0 {
		return
	}
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for _, done := range waits {
		select {
		case <-done:
		case <-deadline.C:
			return
		}
	}
}

func (m *Manager) Connect(conn *control.Connection) {
	if conn == nil {
		m.mutex.Lock()
		m.control = nil
		m.mutex.Unlock()
		return
	}
	m.mutex.Lock()
	names := slices.Clone(m.order)
	procs := make([]*managedProcess, 0, len(names))
	for _, name := range names {
		if p := m.processes[name]; p != nil {
			procs = append(procs, p)
		}
	}
	m.mutex.Unlock()
	// Hold every process emitMu in deterministic order before publishing m.control
	// so replayed history strictly precedes live output without duplicates.
	for _, p := range procs {
		p.emitMu.Lock()
	}
	defer func() {
		for _, p := range procs {
			p.emitMu.Unlock()
		}
	}()
	m.mutex.Lock()
	m.control = conn
	replays := make([][]byte, len(names))
	for i, name := range names {
		replays[i] = slices.Clone(m.recent[name])
	}
	m.mutex.Unlock()
	for i, name := range names {
		m.emitState(name)
		if output := replays[i]; len(output) > 0 {
			_, _ = protocol.WriteChunks(output, processOutputMaxChunk, func(chunk []byte) error {
				_ = conn.WriteBinary(protocol.BinaryOpProcessOutput, 0, name, chunk)
				return nil
			})
		}
	}
}

func (m *Manager) emitState(name string) {
	m.mutex.Lock()
	p, conn := m.processes[name], m.control
	if p == nil {
		m.mutex.Unlock()
		return
	}
	msg := protocol.Message{Type: "process-state", Process: name, ProcessLabel: p.spec.Label, ProcessState: p.state}
	if !p.startedAt.IsZero() {
		msg.StartedAt = p.startedAt.Format(time.RFC3339Nano)
	}
	if p.exitCode != nil {
		code := *p.exitCode
		msg.ExitCode = &code
	}
	m.mutex.Unlock()
	if conn != nil {
		_ = conn.Write(msg)
	}
}

func isAppProcess(name string) bool { return name == "app" || strings.HasPrefix(name, "app-") }
func (m *Manager) failureIsFatal(name string) bool {
	return !isAppProcess(name) && !(m.Development() && name == "agent")
}

func ProcessFailureDiagnostic(output string, a protocol.Assignment) string {
	var failures []string
	for _, line := range strings.Split(ansiEscape.ReplaceAllString(strings.ReplaceAll(output, "\r", "\n"), ""), "\n") {
		lower := strings.ToLower(line)
		if slices.ContainsFunc(failureTokens, func(tok string) bool { return strings.Contains(lower, tok) }) {
			failures = append(failures, line)
		}
	}
	if len(failures) > 4 {
		failures = failures[len(failures)-4:]
	}
	slices.Reverse(failures)
	return compactRuntimeDiagnostic(maskRuntimeDiagnostic(strings.Join(failures, " "), a))
}

func maskRuntimeDiagnostic(text string, a protocol.Assignment) string {
	text = ansiEscape.ReplaceAllString(text, "")
	values := slices.Collect(maps.Values(a.RuntimeEnvironment))
	for _, p := range a.Processes {
		values = slices.AppendSeq(values, maps.Values(p.Env))
	}
	slices.SortFunc(values, func(a, b string) int { return len(b) - len(a) })
	for _, v := range values {
		if len(v) >= 6 {
			text = strings.ReplaceAll(text, v, "[REDACTED]")
		}
	}
	return text
}

func compactRuntimeDiagnostic(text string) string {
	text = strings.Join(strings.Fields(text), " ")
	if len(text) > 1024 {
		text = text[:1021]
		for !utf8.ValidString(text) {
			text = text[:len(text)-1]
		}
		text += "..."
	}
	return text
}
