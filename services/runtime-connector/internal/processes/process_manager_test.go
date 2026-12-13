package processes

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func validAssignment() protocol.Assignment {
	return protocol.Assignment{
		Version: protocol.AssignmentVersion, RuntimeAttemptID: "runtime-test", Generation: 1,
		WorkspaceFolder: "/workspace/outer",
		RepositoryURL:   "file:///kabiro/source/project.bundle", RepositoryIdentity: "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision: "main", ActorTemplatePath: ".kabiro/actor-template.json",
		ControlURL: "wss://kabiro.example.test/runtime/connect",
		Channels:   []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

type processTestWriter func([]byte) (int, error)

func (w processTestWriter) Write(data []byte) (int, error) { return w(data) }

func awaitProcessTestSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for process lifecycle transition")
	}
}

func supervisedAssignment(t *testing.T, kinds ...string) (protocol.Assignment, string) {
	t.Helper()
	marker := filepath.Join(t.TempDir(), "starts")
	a := validAssignment()
	a.WorkspaceFolder, a.Channels = t.TempDir(), nil
	for _, k := range kinds {
		a.Channels = append(a.Channels, protocol.Channel{Name: k, Kind: k})
	}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "echo start >> " + marker + "; exit 1"}}}
	return a, marker
}

func starts(marker string) int {
	data, _ := os.ReadFile(marker)
	return strings.Count(string(data), "start")
}

func TestProcessStopConcurrentFailedStarts(t *testing.T) {
	a := validAssignment()
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"kabiro-missing-process-race-command"}}}
	mgr := NewManager(context.Background(), a, io.Discard)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for range 1000 {
			if mgr.Start("app") == nil {
				t.Error("missing command unexpectedly started")
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 10000 {
			_ = mgr.Stop("app")
		}
	}()
	wg.Wait()
}

func TestProcessStopIdleLifecycle(t *testing.T) {
	for _, tc := range []struct {
		name, state, process string
		supervising          bool
	}{
		{"stopped", "stopped", "app", true},
		{"failed unsupervised App", "failed", "app", false},
		{"failed supervised App", "failed", "app", true},
		{"failed non-App", "failed", "agent", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := validAssignment()
			a.Processes = []protocol.Process{{Name: tc.process}}
			mgr := NewManager(context.Background(), a, io.Discard)
			mgr.supervising = tc.supervising
			p := mgr.processes[tc.process]
			p.state, p.generation, p.done = tc.state, 7, make(chan struct{})
			done := p.done
			close(done)
			must(t, mgr.Stop(tc.process))
			wantGen := uint64(7)
			if tc.state == "failed" && tc.supervising && isAppProcess(tc.process) {
				wantGen++
			}
			if p.state != tc.state || p.generation != wantGen || p.done != done || p.intentionalStop {
				t.Fatalf("Stop changed ownership beyond the failed restart: %+v", p)
			}
			if mgr.Stop("unknown") == nil {
				t.Fatal("Stop accepted an undeclared process")
			}
		})
	}
}

func TestProcessStopDuringStartCancelsInFlightStart(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "spawned")
	a := validAssignment()
	a.WorkspaceFolder = dir
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "touch " + marker + "; sleep 30"}}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	starting, stopping, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var startingOnce, stoppingOnce, releaseOnce sync.Once
	releaseStart := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseStart()

	mgr := NewManager(ctx, a, processTestWriter(func(data []byte) (int, error) {
		switch string(data) {
		case "KABIRO_PROCESS_STATE app starting\n":
			startingOnce.Do(func() {
				close(starting)
				<-release
			})
		case "KABIRO_PROCESS_STATE app stopping\n":
			stoppingOnce.Do(func() { close(stopping) })
		}
		return len(data), nil
	}))
	defer mgr.StopAll()

	started := make(chan error, 1)
	go func() { started <- mgr.Start("app") }()
	awaitProcessTestSignal(t, starting)

	mgr.mutex.Lock()
	p := mgr.processes["app"]
	gen, done := p.generation, p.done
	mgr.mutex.Unlock()

	stopped := make(chan error, 1)
	go func() { stopped <- mgr.Stop("app") }()
	// Stop marks the process stopping before emitting state, while Start holds outputMu
	// inside the paused starting write. Wait for the state transition, then release Start.
	for deadline := time.Now().Add(5 * time.Second); ; {
		if state, _, _ := mgr.State("app"); state == "stopping" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Stop did not mark in-flight start as stopping")
		}
		time.Sleep(5 * time.Millisecond)
	}

	releaseStart()
	awaitProcessTestSignal(t, stopping)

	select {
	case err := <-stopped:
		must(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("Stop during start did not return")
	}
	select {
	case err := <-started:
		if err == nil {
			t.Fatal("cancelled Start unexpectedly succeeded")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled Start did not return")
	}
	awaitProcessTestSignal(t, done)

	mgr.mutex.Lock()
	ok := p.state == "stopped" && p.generation == gen && p.command == nil && p.startCancel == nil && !p.stopRequested
	mgr.mutex.Unlock()
	if !ok {
		t.Fatalf("unexpected process state after cancelling start: %+v", p)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("cancelled start still spawned process: %v", err)
	}

	// A subsequent start and stop on the same process must still work cleanly.
	must(t, mgr.Start("app"))
	must(t, mgr.Stop("app"))
}

func TestProcessStopWaitsForItsOriginalGeneration(t *testing.T) {
	a := validAssignment()
	a.WorkspaceFolder = t.TempDir()
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app"}}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "sleep 30"}}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stopping, release := make(chan struct{}), make(chan struct{})
	var stoppingOnce, releaseOnce sync.Once
	releaseStop := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseStop()
	mgr := NewManager(ctx, a, processTestWriter(func(data []byte) (int, error) {
		if string(data) == "KABIRO_PROCESS_STATE app stopping\n" {
			stoppingOnce.Do(func() { close(stopping); <-release })
		}
		return len(data), nil
	}))
	defer mgr.StopAll()
	mgr.Supervise()
	must(t, mgr.Start("app"))
	mgr.mutex.Lock()
	p := mgr.processes["app"]
	cmd, done, gen := p.command, p.done, p.generation
	mgr.mutex.Unlock()
	stopped := make(chan error, 1)
	go func() { stopped <- mgr.Stop("app") }()
	awaitProcessTestSignal(t, stopping)
	mgr.mutex.Lock()
	unchanged := p.generation == gen && p.done == done && p.intentionalStop
	mgr.mutex.Unlock()
	if !unchanged {
		t.Fatal("Stop invalidated the active waiter")
	}
	procutil.StopAssignedProcess(cmd)
	awaitProcessTestSignal(t, done)
	mgr.mutex.Lock()
	state, restarts := p.state, p.restarts
	mgr.mutex.Unlock()
	if state != "stopped" || restarts != 0 {
		t.Fatalf("intentional Stop became a crash: state=%s restarts=%d", state, restarts)
	}
	restarted := make(chan error, 1)
	go func() { restarted <- mgr.Start("app") }()
	for deadline := time.Now().Add(5 * time.Second); ; {
		mgr.mutex.Lock()
		advanced := p.generation == gen+1 && p.done != done
		mgr.mutex.Unlock()
		if advanced {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement Start did not advance generation")
		}
		time.Sleep(5 * time.Millisecond)
	}
	releaseStop()
	select {
	case err := <-stopped:
		must(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("Stop waited on the replacement generation")
	}
	select {
	case err := <-restarted:
		must(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("replacement Start did not return")
	}
	mgr.mutex.Lock()
	ok := p.state == "running" && p.generation == gen+1 && p.command != cmd && p.done != done
	mgr.mutex.Unlock()
	if !ok {
		t.Fatal("Stop changed the replacement generation")
	}
	must(t, mgr.Stop("app"))
}

func TestProcessWaitKeepsFailurePolicy(t *testing.T) {
	for _, tc := range []struct {
		name, process                            string
		development, intentional, shutdown, fatal bool
	}{
		{"App crash", "app", false, false, false, false},
		{"IDE crash", "ide", false, false, false, true},
		{"shared Agent crash", "agent", false, false, false, true},
		{"development Agent crash", "agent", true, false, false, false},
		{"intentional stop", "ide", false, true, false, false},
		{"shutdown", "ide", false, false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := validAssignment()
			a.Processes = []protocol.Process{{Name: tc.process}}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			mgr := NewManager(ctx, a, io.Discard)
			mgr.development = tc.development
			cmd := exec.Command("sh", "-c", "exit 1")
			must(t, cmd.Start())
			p := mgr.processes[tc.process]
			p.command, p.state, p.generation, p.startedAt, p.done, p.intentionalStop = cmd, "running", 1, time.Now(), make(chan struct{}), tc.intentional
			if tc.shutdown {
				cancel()
			}
			mgr.wait(tc.process, 1, cmd)
			awaitProcessTestSignal(t, p.done)
			wantState := "failed"
			if tc.intentional || tc.shutdown {
				wantState = "stopped"
			}
			if p.state != wantState || p.command != nil || p.exitCode == nil || *p.exitCode != 1 {
				t.Fatalf("wait lost its exit outcome: %+v", p)
			}
			var fatal error
			select {
			case fatal = <-mgr.fatal:
			default:
			}
			if (fatal != nil) != tc.fatal || (fatal != nil && !strings.Contains(fatal.Error(), tc.process)) {
				t.Fatalf("unexpected fatal failure: %v", fatal)
			}
		})
	}
}

func TestProcessWaitIgnoresStaleGeneration(t *testing.T) {
	a := validAssignment()
	a.Processes = []protocol.Process{{Name: "ide"}}
	mgr := NewManager(context.Background(), a, io.Discard)
	oldCmd := exec.Command("sh", "-c", "exit 1")
	must(t, oldCmd.Start())
	p := mgr.processes["ide"]
	cmd, done := exec.Command("sh", "-c", "exit 0"), make(chan struct{})
	p.command, p.done, p.state, p.generation = cmd, done, "running", 2
	mgr.wait("ide", 1, oldCmd)
	if p.state != "running" || p.generation != 2 || p.command != cmd || p.done != done || p.exitCode != nil {
		t.Fatalf("old wait changed the replacement generation: %+v", p)
	}
	select {
	case <-done:
		t.Fatal("old wait closed the replacement generation's done channel")
	case err := <-mgr.fatal:
		t.Fatalf("old wait reported a fatal failure: %v", err)
	default:
	}
}

func TestProcessOutputKeepsItsProcessIdentity(t *testing.T) {
	var out bytes.Buffer
	w := managedProcessWriter{name: "app", manager: &Manager{output: &out, recent: make(map[string][]byte)}}
	content := []byte("server ready on 4300\n")
	_, err := w.Write(content)
	must(t, err)
	if want := "KABIRO_PROCESS_OUTPUT app " + base64.StdEncoding.EncodeToString(content) + "\n"; out.String() != want {
		t.Fatalf("unexpected process output: %q", out.String())
	}
}

func TestProcessOutputSerializedAcrossConcurrentWriters(t *testing.T) {
	var out bytes.Buffer
	a := validAssignment()
	a.Processes = []protocol.Process{{Name: "app"}, {Name: "agent"}}
	mgr := NewManager(context.Background(), a, &out)
	var wg sync.WaitGroup
	for _, name := range []string{"app", "agent"} {
		wg.Add(2)
		go func(proc string) {
			defer wg.Done()
			for range 100 {
				mgr.emitState(proc)
			}
		}(name)
		go func(proc string) {
			defer wg.Done()
			for range 100 {
				must(t, mgr.WriteOutput(proc, []byte("chunk\n")))
			}
		}(name)
	}
	wg.Wait()
	lines := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	if len(lines) != 400 {
		t.Fatalf("expected 400 complete lines, got %d", len(lines))
	}
	for i, line := range lines {
		if !strings.HasPrefix(line, "KABIRO_PROCESS_STATE ") && !strings.HasPrefix(line, "KABIRO_PROCESS_OUTPUT ") {
			t.Fatalf("interleaved output line %d: %q", i, line)
		}
	}
}

func TestStagingAppRestartsAfterItCrashesOnceReady(t *testing.T) {
	a, marker := supervisedAssignment(t, "app")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, a, io.Discard)
	mgr.Supervise()
	must(t, mgr.Start("app"))
	for deadline := time.Now().Add(8 * time.Second); starts(marker) < 2 && time.Now().Before(deadline); {
		time.Sleep(100 * time.Millisecond)
	}
	if starts(marker) < 2 {
		t.Fatalf("a crashed Staging App was not restarted, starts=%d", starts(marker))
	}
}

func TestAppIsNotRestartedBeforeReadinessOrOutsideSharedRuntimes(t *testing.T) {
	for name, kinds := range map[string][]string{"before readiness": {"app"}, "development": {"app", "ide"}} {
		a, marker := supervisedAssignment(t, kinds...)
		ctx, cancel := context.WithCancel(context.Background())
		mgr := NewManager(ctx, a, io.Discard)
		if name != "before readiness" {
			mgr.Supervise()
		}
		must(t, mgr.Start("app"))
		time.Sleep(3 * time.Second)
		cancel()
		if starts(marker) != 1 {
			t.Fatalf("%s: the App was restarted, starts=%d", name, starts(marker))
		}
	}
}

func TestMissingCommandIsNamedInTheStartupFailure(t *testing.T) {
	a := validAssignment()
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app"}}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"kabiro-missing-command", "run"}}}
	mgr := NewManager(context.Background(), a, io.Discard)
	_ = mgr.Start("app")
	if err := mgr.StartupFailure(a); err == nil || !strings.Contains(err.Error(), "could not start") || !strings.Contains(err.Error(), "kabiro-missing-command") || strings.Contains(err.Error(), "code -1") {
		t.Fatalf("a missing command lost its cause: %v", err)
	}
}

func TestProcessStopCancelsPendingAppRestart(t *testing.T) {
	a, marker := supervisedAssignment(t, "app")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	scheduled, release := make(chan struct{}), make(chan struct{})
	var sOnce, rOnce sync.Once
	releaseRestart := func() { rOnce.Do(func() { close(release) }) }
	defer releaseRestart()
	mgr := NewManager(ctx, a, processTestWriter(func(data []byte) (int, error) {
		if strings.HasPrefix(string(data), "KABIRO_PROCESS_OUTPUT app ") {
			sOnce.Do(func() { close(scheduled); <-release })
		}
		return len(data), nil
	}))
	mgr.Supervise()
	p := mgr.processes["app"]
	code := 1
	p.state, p.generation, p.done, p.exitCode = "failed", 1, make(chan struct{}), &code
	close(p.done)
	completed := make(chan struct{})
	go func() { mgr.restartAfterFailure("app", 1, time.Second); close(completed) }()
	awaitProcessTestSignal(t, scheduled)
	must(t, mgr.Stop("app"))
	releaseRestart()
	awaitProcessTestSignal(t, completed)
	mgr.mutex.Lock()
	state, exitCode := p.state, p.exitCode
	mgr.mutex.Unlock()
	if starts(marker) != 0 || state != "failed" || exitCode != &code {
		t.Fatalf("Stop did not cancel pending restart: starts=%d state=%s", starts(marker), state)
	}
}

func TestProcessStopCancelsRestartBeforeItIsScheduled(t *testing.T) {
	a, marker := supervisedAssignment(t, "app")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, a, io.Discard)
	mgr.Supervise()
	p := mgr.processes["app"]
	p.state, p.generation = "failed", 1
	must(t, mgr.Stop("app"))
	mgr.restartAfterFailure("app", 1, time.Second)
	if p.restarts != 0 || starts(marker) != 0 {
		t.Fatalf("a retired crash still scheduled a restart: restarts=%d starts=%d", p.restarts, starts(marker))
	}
}

func TestProcessScheduledRestartRejectsRetiredGeneration(t *testing.T) {
	a, _ := supervisedAssignment(t, "app")
	a.Processes[0].Command = []string{"sh", "-c", "sleep 30"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, a, io.Discard)
	defer mgr.StopAll()
	mgr.Supervise()
	p := mgr.processes["app"]
	done := make(chan struct{})
	close(done)
	p.state, p.generation, p.done = "failed", 1, done
	must(t, mgr.Stop("app"))
	must(t, mgr.startProcess("app", scheduledProcessRestart, 1))
	if p.state != "failed" || p.generation != 2 || p.command != nil || p.done != done {
		t.Fatalf("scheduled restart claimed a retired generation: %+v", p)
	}
	must(t, mgr.Start("app"))
	must(t, mgr.startProcess("app", scheduledProcessRestart, 2))
	must(t, mgr.Stop("app"))
}

func TestProcessRestartBoundAndStableRunReset(t *testing.T) {
	for _, tc := range []struct {
		name     string
		ranFor   time.Duration
		attempts int
		message  string
	}{
		{"exhausted", time.Second, maximumAppRestarts + 1, "Kabiro stopped restarting this App after repeated failures. Restart the runtime to retry."},
		{"stable run resets bound", time.Minute, 1, "Kabiro restarts it in 2 seconds (attempt 1 of 5)."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, marker := supervisedAssignment(t, "app")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			mgr := NewManager(ctx, a, processTestWriter(func(data []byte) (int, error) { cancel(); return len(data), nil }))
			mgr.Supervise()
			p := mgr.processes["app"]
			p.state, p.generation, p.restarts = "failed", 1, maximumAppRestarts
			mgr.restartAfterFailure("app", 1, tc.ranFor)
			if p.restarts != tc.attempts || !strings.Contains(string(mgr.recent["app"]), tc.message) || starts(marker) != 0 {
				t.Fatalf("restart bound or backoff changed: restarts=%d output=%q starts=%d", p.restarts, mgr.recent["app"], starts(marker))
			}
			must(t, mgr.startProcess("app", scheduledProcessRestart, 1))
			if p.generation != 1 || p.state != "failed" || p.command != nil {
				t.Fatal("scheduled restart claimed a generation during shutdown")
			}
		})
	}
}

func TestProcessShutdownStopsSupervisedApp(t *testing.T) {
	a, _ := supervisedAssignment(t, "app")
	a.Processes[0].Command = []string{"sh", "-c", "sleep 30"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, a, io.Discard)
	defer mgr.StopAll()
	mgr.Supervise()
	must(t, mgr.Start("app"))
	mgr.mutex.Lock()
	p := mgr.processes["app"]
	done, gen := p.done, p.generation
	mgr.mutex.Unlock()
	cancel()
	mgr.StopAll()
	awaitProcessTestSignal(t, done)
	mgr.mutex.Lock()
	stopped := p.state == "stopped" && p.command == nil && p.generation == gen && p.restarts == 0
	mgr.mutex.Unlock()
	if !stopped {
		t.Fatal("shutdown lost the active waiter or scheduled an App restart")
	}
}

func TestStartupFailureExplanationsAndRedaction(t *testing.T) {
	jsonEscaped, _ := json.Marshal(map[string]string{"level": "warn", "message": "Expected package manager 10", "context": "owned\njson-secret"})
	jsonAuth, _ := json.Marshal(map[string]string{"message": "Expected package manager 10", "Authorization": "Bearer owned-user-session", "cookie": "session=owned-cookie", "apiKey": "owned-application-key"})
	rolling := "error: partial-sensitive-value" + strings.Repeat("x", 32<<10) + "\nerror: missing configuration\n"
	c1, c9 := 1, 9
	cases := []struct {
		name      string
		env       map[string]string
		procEnv   map[string]string
		exitCode  *int
		recent    []byte
		want      []string
		forbid    []string
		maxLength int
	}{
		{
			name: "plain-cli-no-error-keyword", env: map[string]string{"APP_SECRET": "owned-plain-cli-secret"}, exitCode: &c1,
			recent: []byte("\x1b[31mERR_PNPM_BAD_PM_VERSION\x1b[0m Expected package manager 10, received 9; APP_SECRET=owned-plain-cli-secret\n"),
			want: []string{"ERR_PNPM_BAD_PM_VERSION", "Expected package manager", "last App output"}, forbid: []string{"owned-plain-cli-secret", "\x1b"}, maxLength: 1200,
		},
		{
			name: "json-escaped-env", env: map[string]string{"APP_SECRET": "owned\njson-secret"}, recent: jsonEscaped,
			want: []string{"Expected package manager 10", "[REDACTED]"}, forbid: []string{"owned", "json-secret"},
		},
		{
			name: "whitespace-and-partial-multiline-secrets", env: map[string]string{"SPACE_SECRET": " owned-whitespace-secret ", "MULTILINE_SECRET": "owned-first\nowned-middle\nowned-last"},
			recent: []byte("Package manager refused startup\nowned-middle\nowned-last\n owned-whitespace-secret \n"),
			want: []string{"Package manager refused startup", "[REDACTED]"}, forbid: []string{"owned-"},
		},
		{
			name: "json-auth-non-runtime", recent: jsonAuth,
			want: []string{"Expected package manager 10"}, forbid: []string{"owned-"},
		},
		{
			name: "process-credentials-before-shorter-runtime", env: map[string]string{"SHORT_SECRET": "owned-overlap"},
			procEnv: map[string]string{"OPENCODE_PASSWORD": "owned-overlap-native-password"}, exitCode: &c9,
			recent: []byte("error: native=owned-overlap-native-password runtime=owned-overlap\n"),
			want: []string{"code 9", "[REDACTED]"}, forbid: []string{"owned-overlap", "native-password"},
		},
		{
			name: "rolling-tail-drops-partial-leading-line", recent: []byte(rolling[len(rolling)-(32<<10):]),
			want: []string{"missing configuration"}, forbid: []string{"partial-sensitive-value", "xxxx"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := validAssignment()
			a.RuntimeEnvironment = tc.env
			a.Processes = []protocol.Process{{Name: "app", Env: tc.procEnv}}
			mgr := NewManager(context.Background(), a, io.Discard)
			mgr.processes["app"].state, mgr.processes["app"].exitCode = "failed", tc.exitCode
			mgr.recent["app"] = tc.recent
			err := mgr.StartupFailure(a)
			if err == nil {
				t.Fatal("expected StartupFailure error")
			}
			msg := err.Error()
			for _, w := range tc.want {
				if !strings.Contains(msg, w) {
					t.Fatalf("missing %q in %q", w, msg)
				}
			}
			for _, f := range tc.forbid {
				if strings.Contains(msg, f) {
					t.Fatalf("forbidden %q leaked into %q", f, msg)
				}
			}
			if tc.maxLength > 0 && len(msg) > tc.maxLength {
				t.Fatalf("explanation exceeded max length %d: %d", tc.maxLength, len(msg))
			}
		})
	}
}

func TestProcessFailureDiagnosticMasksCredentialsAndBoundsLength(t *testing.T) {
	secret := "super-secret-token-value"
	raw := strings.Repeat("ERROR: failed ", 200) + "\nERROR: https://user:" + secret + "@git.example/repo.git Authorization: Bearer " + secret
	detail := ProcessFailureDiagnostic(raw, protocol.Assignment{RuntimeEnvironment: map[string]string{"API_TOKEN": secret}})
	if strings.Contains(detail, secret) || len(detail) > 1024 {
		t.Fatalf("diagnostic leaked secret or exceeded bound: len=%d %s", len(detail), detail)
	}
}

func TestAutoStartFalseSkippedOnStartAllAndEnsureRunningIsIdempotent(t *testing.T) {
	dir := t.TempDir()
	lazyMarker := filepath.Join(dir, "lazy-starts")
	falseVal := false
	a := validAssignment()
	a.WorkspaceFolder = dir
	a.Processes = []protocol.Process{
		{Name: "app", Command: []string{"sh", "-c", "sleep 30"}},
		{Name: "app-lazy", Command: []string{"sh", "-c", "echo start >> " + lazyMarker + "; sleep 30"}, AutoStart: &falseVal},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, a, io.Discard)
	defer mgr.StopAll()

	must(t, mgr.StartAll())
	appState, _, _ := mgr.State("app")
	lazyState, _, _ := mgr.State("app-lazy")
	if appState != "running" || lazyState != "stopped" {
		t.Fatalf("StartAll did not respect autoStart: app=%s app-lazy=%s", appState, lazyState)
	}
	if starts(lazyMarker) != 0 {
		t.Fatalf("lazy process started during StartAll: starts=%d", starts(lazyMarker))
	}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- mgr.EnsureRunning("app-lazy")
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		must(t, err)
	}
	lazyState, _, _ = mgr.State("app-lazy")
	if lazyState != "running" {
		t.Fatalf("EnsureRunning did not start lazy process: state=%s", lazyState)
	}
	for deadline := time.Now().Add(3 * time.Second); starts(lazyMarker) < 1 && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if got := starts(lazyMarker); got != 1 {
		t.Fatalf("EnsureRunning was not idempotent: starts=%d", got)
	}
	if mgr.EnsureRunning("undeclared") == nil {
		t.Fatal("EnsureRunning accepted an undeclared process")
	}
}
