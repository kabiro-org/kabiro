package processes

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	must            = testutil.Must
	check           = testutil.Check
	checkf          = testutil.Checkf
	validAssignment = testutil.ValidAssignment
)

func awaitProcessTestSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	testutil.AwaitSig(t, signal, 5*time.Second, "timed out waiting for process lifecycle transition")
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
	mgr := NewManager(context.Background(), a)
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
			mgr := NewManager(context.Background(), a)
			mgr.supervising = tc.supervising
			p := mgr.processes[tc.process]
			done := make(chan struct{})
			close(done)
			p.state, p.generation, p.done = tc.state, 7, done
			must(t, mgr.Stop(tc.process))
			wantGen := uint64(7)
			if tc.state == "failed" && tc.supervising && isAppProcess(tc.process) {
				wantGen++
			}
			checkf(t, p.state == tc.state && p.generation == wantGen && p.done == done && !p.intentionalStop, "Stop changed ownership beyond the failed restart: %+v", p)
			check(t, mgr.Stop("unknown") != nil, "Stop accepted an undeclared process")
		})
	}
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
			mgr := NewManager(ctx, a)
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
			checkf(t, p.state == wantState && p.command == nil && p.exitCode != nil && *p.exitCode == 1, "wait lost its exit outcome: %+v", p)
			var fatal error
			select {
			case fatal = <-mgr.fatal:
			default:
			}
			checkf(t, (fatal != nil) == tc.fatal && (fatal == nil || strings.Contains(fatal.Error(), tc.process)), "unexpected fatal failure: %v", fatal)
		})
	}
}

func TestProcessWaitIgnoresStaleGeneration(t *testing.T) {
	a := validAssignment()
	a.Processes = []protocol.Process{{Name: "ide"}}
	mgr := NewManager(context.Background(), a)
	oldCmd := exec.Command("sh", "-c", "exit 1")
	must(t, oldCmd.Start())
	p := mgr.processes["ide"]
	cmd, done := exec.Command("sh", "-c", "exit 0"), make(chan struct{})
	p.command, p.done, p.state, p.generation = cmd, done, "running", 2
	mgr.wait("ide", 1, oldCmd)
	checkf(t, p.state == "running" && p.generation == 2 && p.command == cmd && p.done == done && p.exitCode == nil, "old wait changed replacement generation: %+v", p)
	select {
	case <-done:
		t.Fatal("old wait closed the replacement generation's done channel")
	case err := <-mgr.fatal:
		t.Fatalf("old wait reported a fatal failure: %v", err)
	default:
	}
}

func TestAppSupervisionRestartPolicy(t *testing.T) {
	t.Run("staging-restarts-after-ready", func(t *testing.T) {
		a, marker := supervisedAssignment(t, "app")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		mgr := NewManager(ctx, a)
		mgr.Supervise()
		must(t, mgr.Start("app"))
		testutil.WaitUntil(t, 8*time.Second, 100*time.Millisecond, func() bool { return starts(marker) >= 2 }, "crashed Staging App was not restarted")
	})

	for name, kinds := range map[string][]string{"before-readiness": {"app"}, "development": {"app", "ide"}} {
		t.Run("not-restarted-"+name, func(t *testing.T) {
			a, marker := supervisedAssignment(t, kinds...)
			ctx, cancel := context.WithCancel(context.Background())
			mgr := NewManager(ctx, a)
			if name != "before-readiness" {
				mgr.Supervise()
			}
			must(t, mgr.Start("app"))
			time.Sleep(3 * time.Second)
			cancel()
			checkf(t, starts(marker) == 1, "%s: App was restarted, starts=%d", name, starts(marker))
		})
	}
}

func TestMissingCommandIsNamedInTheStartupFailure(t *testing.T) {
	a := validAssignment()
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app"}}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"kabiro-missing-command", "run"}}}
	mgr := NewManager(context.Background(), a)
	_ = mgr.Start("app")
	err := mgr.StartupFailure(a)
	checkf(t, err != nil && strings.Contains(err.Error(), "could not start") && strings.Contains(err.Error(), "kabiro-missing-command") && !strings.Contains(err.Error(), "code -1"), "missing command lost cause: %v", err)
}

func TestProcessRestartCancellationAndGenerationGuards(t *testing.T) {
	t.Run("stop-cancels-pending-restart", func(t *testing.T) {
		a, marker := supervisedAssignment(t, "app")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		scheduled, release := make(chan struct{}), make(chan struct{})
		var sOnce, rOnce sync.Once
		releaseRestart := func() { rOnce.Do(func() { close(release) }) }
		defer releaseRestart()
		mgr := NewManager(ctx, a)
		mgr.onMessage = func(msg protocol.Message) {
			if msg.Type == "process-output" && msg.Process == "app" {
				sOnce.Do(func() { close(scheduled); <-release })
			}
		}
		mgr.Supervise()
		p, code := mgr.processes["app"], 1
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
		checkf(t, starts(marker) == 0 && state == "failed" && exitCode == &code, "Stop did not cancel pending restart: starts=%d state=%s", starts(marker), state)
	})

	t.Run("stop-cancels-before-scheduling", func(t *testing.T) {
		a, marker := supervisedAssignment(t, "app")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		mgr := NewManager(ctx, a)
		mgr.Supervise()
		p := mgr.processes["app"]
		p.state, p.generation = "failed", 1
		must(t, mgr.Stop("app"))
		mgr.restartAfterFailure("app", 1, time.Second)
		checkf(t, p.restarts == 0 && starts(marker) == 0, "retired crash scheduled restart: restarts=%d starts=%d", p.restarts, starts(marker))
	})

	t.Run("rejects-retired-generation", func(t *testing.T) {
		a, _ := supervisedAssignment(t, "app")
		a.Processes[0].Command = []string{"sh", "-c", "sleep 30"}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		mgr := NewManager(ctx, a)
		defer mgr.StopAll()
		mgr.Supervise()
		p, done := mgr.processes["app"], make(chan struct{})
		close(done)
		p.state, p.generation, p.done = "failed", 1, done
		must(t, mgr.Stop("app"))
		must(t, mgr.startProcess("app", scheduledProcessRestart, 1))
		checkf(t, p.state == "failed" && p.generation == 2 && p.command == nil && p.done == done, "scheduled restart claimed retired generation: %+v", p)
		must(t, mgr.Start("app"))
		must(t, mgr.startProcess("app", scheduledProcessRestart, 2))
		must(t, mgr.Stop("app"))
	})

	t.Run("shutdown-stops-supervised-app", func(t *testing.T) {
		a, _ := supervisedAssignment(t, "app")
		a.Processes[0].Command = []string{"sh", "-c", "sleep 30"}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		mgr := NewManager(ctx, a)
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
		check(t, stopped, "shutdown lost active waiter or scheduled App restart")
	})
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
			mgr := NewManager(ctx, a)
			mgr.onMessage = func(protocol.Message) { cancel() }
			mgr.Supervise()
			p := mgr.processes["app"]
			p.state, p.generation, p.restarts = "failed", 1, maximumAppRestarts
			mgr.restartAfterFailure("app", 1, tc.ranFor)
			checkf(t, p.restarts == tc.attempts && strings.Contains(string(mgr.recent["app"]), tc.message) && starts(marker) == 0, "restart bound/backoff mismatch: restarts=%d output=%q starts=%d", p.restarts, mgr.recent["app"], starts(marker))
			must(t, mgr.startProcess("app", scheduledProcessRestart, 1))
			check(t, p.generation == 1 && p.state == "failed" && p.command == nil, "scheduled restart claimed generation during shutdown")
		})
	}
}

func TestStartupFailureExplanationsAndRedaction(t *testing.T) {
	jsonEscaped, _ := json.Marshal(map[string]string{"level": "warn", "message": "Expected package manager 10", "context": "owned\njson-secret"})
	jsonAuth, _ := json.Marshal(map[string]string{"message": "Expected package manager 10", "Authorization": "Bearer owned-user-session", "cookie": "session=owned-cookie", "apiKey": "owned-application-key"})
	rolling := "error: partial-sensitive-value" + strings.Repeat("x", 32<<10) + "\nerror: missing configuration\n"
	c1, c9 := 1, 9
	for _, tc := range []struct {
		name         string
		env, procEnv map[string]string
		exitCode     *int
		recent       []byte
		want, forbid []string
		maxLength    int
	}{
		{"plain-cli-no-error-keyword", map[string]string{"APP_SECRET": "owned-plain-cli-secret"}, nil, &c1, []byte("\x1b[31mERR_PNPM_BAD_PM_VERSION\x1b[0m Expected package manager 10, received 9; APP_SECRET=owned-plain-cli-secret\n"), []string{"ERR_PNPM_BAD_PM_VERSION", "Expected package manager", "last App output"}, []string{"owned-plain-cli-secret", "\x1b"}, 1200},
		{"json-escaped-env", map[string]string{"APP_SECRET": "owned\njson-secret"}, nil, nil, jsonEscaped, []string{"Expected package manager 10", "[REDACTED]"}, []string{"owned", "json-secret"}, 0},
		{"whitespace-and-partial-multiline-secrets", map[string]string{"SPACE_SECRET": " owned-whitespace-secret ", "MULTILINE_SECRET": "owned-first\nowned-middle\nowned-last"}, nil, nil, []byte("Package manager refused startup\nowned-middle\nowned-last\n owned-whitespace-secret \n"), []string{"Package manager refused startup", "[REDACTED]"}, []string{"owned-"}, 0},
		{"json-auth-non-runtime", nil, nil, nil, jsonAuth, []string{"Expected package manager 10"}, []string{"owned-"}, 0},
		{"process-credentials-before-shorter-runtime", map[string]string{"SHORT_SECRET": "owned-overlap"}, map[string]string{"OPENCODE_PASSWORD": "owned-overlap-native-password"}, &c9, []byte("error: native=owned-overlap-native-password runtime=owned-overlap\n"), []string{"code 9", "[REDACTED]"}, []string{"owned-overlap", "native-password"}, 0},
		{"rolling-tail-drops-partial-leading-line", nil, nil, nil, []byte(rolling[len(rolling)-(32<<10):]), []string{"missing configuration"}, []string{"partial-sensitive-value", "xxxx"}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := validAssignment()
			a.RuntimeEnvironment = tc.env
			a.Processes = []protocol.Process{{Name: "app", Env: tc.procEnv}}
			mgr := NewManager(context.Background(), a)
			mgr.processes["app"].state, mgr.processes["app"].exitCode = "failed", tc.exitCode
			mgr.recent["app"] = tc.recent
			err := mgr.StartupFailure(a)
			check(t, err != nil, "expected StartupFailure error")
			msg := err.Error()
			for _, w := range tc.want {
				checkf(t, strings.Contains(msg, w), "missing %q in %q", w, msg)
			}
			for _, f := range tc.forbid {
				checkf(t, !strings.Contains(msg, f), "forbidden %q leaked into %q", f, msg)
			}
			checkf(t, tc.maxLength == 0 || len(msg) <= tc.maxLength, "explanation exceeded max length %d: %d", tc.maxLength, len(msg))
		})
	}
}

func TestProcessFailureDiagnosticMasksCredentialsAndBoundsLength(t *testing.T) {
	secret := "super-secret-token-value"
	raw := strings.Repeat("ERROR: failed ", 200) + "\nERROR: https://user:" + secret + "@git.example/repo.git Authorization: Bearer " + secret
	detail := ProcessFailureDiagnostic(raw, protocol.Assignment{RuntimeEnvironment: map[string]string{"API_TOKEN": secret}})
	checkf(t, !strings.Contains(detail, secret) && len(detail) <= 1024, "diagnostic leaked secret or exceeded bound: len=%d", len(detail))
}

func TestAutoStartFalseSkippedOnStartAllAndEnsureRunningIsIdempotent(t *testing.T) {
	dir := t.TempDir()
	lazyMarker, falseVal := filepath.Join(dir, "lazy-starts"), false
	a := validAssignment()
	a.WorkspaceFolder = dir
	a.Processes = []protocol.Process{
		{Name: "app", Command: []string{"sh", "-c", "sleep 30"}},
		{Name: "app-lazy", Command: []string{"sh", "-c", "echo start >> " + lazyMarker + "; sleep 30"}, AutoStart: &falseVal},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, a)
	defer mgr.StopAll()

	must(t, mgr.StartAll())
	appState, _, _ := mgr.State("app")
	lazyState, _, _ := mgr.State("app-lazy")
	checkf(t, appState == "running" && lazyState == "stopped" && starts(lazyMarker) == 0, "StartAll did not respect autoStart: app=%s app-lazy=%s starts=%d", appState, lazyState, starts(lazyMarker))

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); errs <- mgr.EnsureRunning("app-lazy") }()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		must(t, err)
	}
	lazyState, _, _ = mgr.State("app-lazy")
	checkf(t, lazyState == "running", "EnsureRunning did not start lazy process: state=%s", lazyState)
	testutil.WaitUntil(t, 3*time.Second, 10*time.Millisecond, func() bool { return starts(lazyMarker) >= 1 }, "lazy process did not record start")
	checkf(t, starts(lazyMarker) == 1 && mgr.EnsureRunning("undeclared") != nil, "EnsureRunning idempotency/validation failed: starts=%d", starts(lazyMarker))
}

func TestConnectForwardsPendingOutputToOnMessageAndOutputEmitsAreSerialized(t *testing.T) {
	t.Run("connect-forwards-pending-to-onMessage", func(t *testing.T) {
		a := validAssignment()
		a.Processes = []protocol.Process{{Name: "app"}}
		mgr := NewManager(context.Background(), a)

		var mu sync.Mutex
		var subscriberOut strings.Builder
		mgr.onMessage = func(msg protocol.Message) {
			if msg.Type == "process-output" && msg.Process == "app" {
				raw, err := base64.StdEncoding.DecodeString(msg.Data)
				if err == nil {
					mu.Lock()
					subscriberOut.Write(raw)
					mu.Unlock()
				}
			}
		}

		// Buffer small output that stays in pendingOutput (not yet flushed by timer or threshold).
		mgr.bufferOutput("app", []byte("buffered-before-connect\n"))

		connOut := make(chan string, 8)
		srv := testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) {
			for {
				var msg protocol.Message
				if c.ReadJSON(&msg) != nil {
					return
				}
				if msg.Type == "process-output" && msg.Process == "app" {
					if raw, err := base64.StdEncoding.DecodeString(msg.Data); err == nil {
						connOut <- string(raw)
					}
				}
			}
		})
		a.ControlURL = testutil.WSURL(srv)
		ctrl, err := control.Dial(t.Context(), a, "child", "owned-test-token")
		must(t, err)
		defer ctrl.Close()

		mgr.Connect(ctrl)

		mu.Lock()
		gotSub := subscriberOut.String()
		mu.Unlock()
		checkf(t, gotSub == "buffered-before-connect\n", "Connect dropped pendingOutput for onMessage subscriber: got %q", gotSub)

		select {
		case gotConn := <-connOut:
			checkf(t, gotConn == "buffered-before-connect\n", "Connect sent wrong recent output to conn: got %q", gotConn)
		case <-time.After(2 * time.Second):
			t.Fatal("Connect did not send recent output to conn")
		}
	})

	t.Run("concurrent-flushers-do-not-reorder-or-race", func(t *testing.T) {
		a := validAssignment()
		a.Processes = []protocol.Process{{Name: "app"}}
		mgr := NewManager(context.Background(), a)

		var mu sync.Mutex
		var received strings.Builder
		mgr.onMessage = func(msg protocol.Message) {
			if msg.Type == "process-output" && msg.Process == "app" {
				raw, err := base64.StdEncoding.DecodeString(msg.Data)
				if err == nil {
					// Simulate brief transport work while emitting to expose races/reordering if unserialized.
					time.Sleep(time.Microsecond)
					mu.Lock()
					received.Write(raw)
					mu.Unlock()
				}
			}
		}

		// Produce numbered lines sequentially while concurrent flushOutput calls race with timer/threshold flushes.
		const totalLines = 200
		var want strings.Builder
		stopFlusher := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopFlusher:
					return
				default:
					mgr.flushOutput("app")
				}
			}
		}()
		for i := range totalLines {
			line := fmt.Sprintf("line-%04d:%s\n", i, strings.Repeat("x", 200))
			want.WriteString(line)
			if i%17 == 0 {
				mgr.WriteOutput("app", []byte(line))
			} else {
				mgr.bufferOutput("app", []byte(line))
			}
		}
		close(stopFlusher)
		wg.Wait()
		mgr.flushOutput("app")

		mu.Lock()
		got := received.String()
		mu.Unlock()
		checkf(t, got == want.String(), "concurrent flushers reordered or dropped output: got len=%d want len=%d", len(got), want.Len())
	})
}
