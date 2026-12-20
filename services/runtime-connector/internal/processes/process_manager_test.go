package processes

import (
	"context"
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

func awaitDone(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	testutil.AwaitSig(t, ch, 5*time.Second, "process transition")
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

func connectProcessControl(t *testing.T, a protocol.Assignment, mgr *Manager, onMsg func(protocol.Message)) {
	t.Helper()
	srv := testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) {
		for {
			var msg protocol.Message
			if control.ReadMessage(c, &msg) != nil {
				return
			}
			onMsg(msg)
		}
	})
	a.ControlURL = testutil.WSURL(srv)
	ctrl, err := control.Dial(t.Context(), a, "child", "owned-test-token")
	must(t, err)
	t.Cleanup(func() { _ = ctrl.Close() })
	mgr.Connect(ctrl)
}

func TestProcessStopWaitAndSupervisionLifecycle(t *testing.T) {
	// Concurrent failed starts + Stop race.
	ar := validAssignment()
	ar.Processes = []protocol.Process{{Name: "app", Command: []string{"kabiro-missing-process-race-command"}}}
	mr := NewManager(t.Context(), ar)
	var rwg sync.WaitGroup
	rwg.Go(func() {
		for range 1000 {
			check(t, mr.Start("app") != nil, "missing started")
		}
	})
	rwg.Go(func() {
		for range 10000 {
			_ = mr.Stop("app")
		}
	})
	rwg.Wait()

	// Stop idle lifecycle & retired generation increment.
	for _, tc := range []struct {
		state, proc string
		supervising bool
	}{{"stopped", "app", true}, {"failed", "app", false}, {"failed", "app", true}, {"failed", "agent", true}} {
		a := validAssignment()
		a.Processes = []protocol.Process{{Name: tc.proc}}
		mgr := NewManager(t.Context(), a)
		mgr.supervising = tc.supervising
		p, done := mgr.processes[tc.proc], make(chan struct{})
		close(done)
		p.state, p.generation, p.done = tc.state, 7, done
		must(t, mgr.Stop(tc.proc))
		wantGen := uint64(7)
		if tc.state == "failed" && tc.supervising && isAppProcess(tc.proc) {
			wantGen++
		}
		check(t, p.state == tc.state && p.generation == wantGen && p.done == done && !p.intentionalStop && mgr.Stop("unknown") != nil, tc)
	}

	// Wait failure policy & stale generation guard.
	for _, tc := range []struct {
		proc                                      string
		development, intentional, shutdown, fatal bool
	}{
		{"app", false, false, false, false}, {"ide", false, false, false, true},
		{"agent", false, false, false, true}, {"agent", true, false, false, false},
		{"ide", false, true, false, false}, {"ide", false, false, true, false},
	} {
		a := validAssignment()
		a.Processes = []protocol.Process{{Name: tc.proc}}
		ctx, cancel := context.WithCancel(t.Context())
		mgr := NewManager(ctx, a)
		mgr.development = tc.development
		cmd := exec.Command("sh", "-c", "exit 1")
		must(t, cmd.Start())
		p := mgr.processes[tc.proc]
		p.command, p.state, p.generation, p.startedAt, p.done, p.intentionalStop = cmd, "running", 1, time.Now(), make(chan struct{}), tc.intentional
		if tc.shutdown {
			cancel()
		}
		mgr.wait(tc.proc, 1, cmd)
		cancel()
		awaitDone(t, p.done)
		wantState := "failed"
		if tc.intentional || tc.shutdown {
			wantState = "stopped"
		}
		var fatal error
		select {
		case fatal = <-mgr.fatal:
		default:
		}
		check(t, p.state == wantState && p.command == nil && p.exitCode != nil && *p.exitCode == 1 && (fatal != nil) == tc.fatal && (fatal == nil || strings.Contains(fatal.Error(), tc.proc)), tc, fatal)
	}

	as := validAssignment()
	as.Processes = []protocol.Process{{Name: "ide"}}
	ms := NewManager(t.Context(), as)
	oldCmd := exec.Command("sh", "-c", "exit 1")
	must(t, oldCmd.Start())
	ps, newCmd, newDone := ms.processes["ide"], exec.Command("sh", "-c", "exit 0"), make(chan struct{})
	ps.command, ps.done, ps.state, ps.generation = newCmd, newDone, "running", 2
	ms.wait("ide", 1, oldCmd)
	select {
	case <-newDone:
		t.Fatal("old wait closed done")
	case err := <-ms.fatal:
		t.Fatalf("old wait fatal: %v", err)
	default:
	}
	check(t, ps.state == "running" && ps.generation == 2 && ps.command == newCmd && ps.exitCode == nil, "stale wait")
}

func TestAppSupervisionRestartCancellationAndBounds(t *testing.T) {
	t.Run("staging-restarts-after-ready", func(t *testing.T) {
		a, marker := supervisedAssignment(t, "app")
		mgr := NewManager(t.Context(), a)
		mgr.Supervise()
		must(t, mgr.Start("app"))
		testutil.WaitUntil(t, 8*time.Second, 100*time.Millisecond, func() bool { return starts(marker) >= 2 }, "staging restart")
	})

	for name, kinds := range map[string][]string{"before-readiness": {"app"}, "development": {"app", "ide"}} {
		t.Run("not-restarted-"+name, func(t *testing.T) {
			a, marker := supervisedAssignment(t, kinds...)
			ctx, cancel := context.WithCancel(t.Context())
			mgr := NewManager(ctx, a)
			if name != "before-readiness" {
				mgr.Supervise()
			}
			must(t, mgr.Start("app"))
			time.Sleep(3 * time.Second)
			cancel()
			checkf(t, starts(marker) == 1, "%s starts=%d", name, starts(marker))
		})
	}

	t.Run("cancellation-and-generation-guards", func(t *testing.T) {
		a, marker := supervisedAssignment(t, "app")
		scheduled := make(chan struct{})
		closeScheduled := sync.OnceFunc(func() { close(scheduled) })
		mgr := NewManager(t.Context(), a)
		connectProcessControl(t, a, mgr, func(msg protocol.Message) {
			if msg.Type == "process-output" && msg.Process == "app" {
				closeScheduled()
			}
		})
		mgr.Supervise()
		p, code := mgr.processes["app"], 1
		p.state, p.generation, p.done, p.exitCode = "failed", 1, make(chan struct{}), &code
		close(p.done)
		completed := make(chan struct{})
		go func() { mgr.restartAfterFailure("app", 1, time.Second); close(completed) }()
		awaitDone(t, scheduled)
		must(t, mgr.Stop("app"))
		awaitDone(t, completed)
		mgr.mutex.Lock()
		st, ec := p.state, p.exitCode
		mgr.mutex.Unlock()
		check(t, starts(marker) == 0 && st == "failed" && ec == &code, "stop pending restart")

		a2, m2 := supervisedAssignment(t, "app")
		mgr2 := NewManager(t.Context(), a2)
		mgr2.Supervise()
		p2 := mgr2.processes["app"]
		p2.state, p2.generation = "failed", 1
		must(t, mgr2.Stop("app"))
		mgr2.restartAfterFailure("app", 1, time.Second)
		check(t, p2.restarts == 0 && starts(m2) == 0, "stop before schedule")

		a3, _ := supervisedAssignment(t, "app")
		a3.Processes[0].Command = []string{"sh", "-c", "sleep 30"}
		ctx3, cancel3 := context.WithCancel(t.Context())
		defer cancel3()
		mgr3 := NewManager(ctx3, a3)
		defer mgr3.StopAll()
		mgr3.Supervise()
		p3, d3 := mgr3.processes["app"], make(chan struct{})
		close(d3)
		p3.state, p3.generation, p3.done = "failed", 1, d3
		must(t, mgr3.Stop("app"))
		must(t, mgr3.startProcess("app", scheduledProcessRestart, 1))
		check(t, p3.state == "failed" && p3.generation == 2 && p3.command == nil && p3.done == d3, "retired gen")
		must(t, mgr3.Start("app"))
		must(t, mgr3.startProcess("app", scheduledProcessRestart, 2))
		mgr3.mutex.Lock()
		liveDone, liveGen := p3.done, p3.generation
		mgr3.mutex.Unlock()
		cancel3()
		mgr3.StopAll()
		awaitDone(t, liveDone)
		mgr3.mutex.Lock()
		check(t, p3.state == "stopped" && p3.command == nil && p3.generation == liveGen && p3.restarts == 0, "shutdown")
		mgr3.mutex.Unlock()
	})

	for _, tc := range []struct {
		name     string
		ranFor   time.Duration
		attempts int
		message  string
	}{
		{"exhausted", time.Second, maximumAppRestarts + 1, "Kabiro stopped restarting this App after repeated failures. Restart the runtime to retry."},
		{"stable-reset", time.Minute, 1, "Kabiro restarts it in 2 seconds (attempt 1 of 5)."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, marker := supervisedAssignment(t, "app")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			mgr := NewManager(ctx, a)
			connectProcessControl(t, a, mgr, func(msg protocol.Message) {
				if msg.Type == "process-output" && msg.Process == "app" {
					cancel()
				}
			})
			mgr.Supervise()
			p := mgr.processes["app"]
			p.state, p.generation, p.restarts = "failed", 1, maximumAppRestarts
			mgr.restartAfterFailure("app", 1, tc.ranFor)
			cancel()
			must(t, mgr.startProcess("app", scheduledProcessRestart, 1))
			check(t, p.restarts == tc.attempts && strings.Contains(string(mgr.recent["app"]), tc.message) && starts(marker) == 0 && p.generation == 1 && p.state == "failed" && p.command == nil, tc.name)
		})
	}
}

func TestDiagnosticsAutoStartAndOutputOrdering(t *testing.T) {
	// Missing command cause, failure redaction & bounds.
	am := validAssignment()
	am.Channels, am.Processes = []protocol.Channel{{Name: "app", Kind: "app"}}, []protocol.Process{{Name: "app", Command: []string{"kabiro-missing-command", "run"}}}
	mm := NewManager(t.Context(), am)
	_ = mm.Start("app")
	err := mm.StartupFailure(am)
	check(t, err != nil && strings.Contains(err.Error(), "could not start") && strings.Contains(err.Error(), "kabiro-missing-command") && !strings.Contains(err.Error(), "code -1"), err)

	rolling := "error: partial-sensitive-value" + strings.Repeat("x", 32<<10) + "\nerror: missing configuration\n"
	c1, c9 := 1, 9
	for _, tc := range []struct {
		env, procEnv map[string]string
		exitCode     *int
		recent       []byte
		want, forbid []string
		maxLen       int
	}{
		{map[string]string{"APP_SECRET": "owned-plain-cli-secret"}, nil, &c1, []byte("\x1b[31mERR_PNPM_BAD_PM_VERSION\x1b[0m Expected package manager 10, received 9; APP_SECRET=owned-plain-cli-secret\n"), []string{"ERR_PNPM_BAD_PM_VERSION", "Expected package manager", "last App output"}, []string{"owned-plain-cli-secret", "\x1b"}, 1200},
		{map[string]string{"SHORT_SECRET": "owned-overlap"}, map[string]string{"OPENCODE_PASSWORD": "owned-overlap-native-password"}, &c9, []byte("error: native=owned-overlap-native-password runtime=owned-overlap\n"), []string{"code 9", "[REDACTED]"}, []string{"owned-overlap", "native-password"}, 0},
		{nil, nil, nil, []byte(rolling[len(rolling)-(32<<10):]), []string{"missing configuration"}, []string{"partial-sensitive-value", "xxxx"}, 0},
	} {
		a := validAssignment()
		a.RuntimeEnvironment, a.Processes = tc.env, []protocol.Process{{Name: "app", Env: tc.procEnv}}
		mgr := NewManager(t.Context(), a)
		mgr.processes["app"].state, mgr.processes["app"].exitCode, mgr.recent["app"] = "failed", tc.exitCode, tc.recent
		msg := mgr.StartupFailure(a).Error()
		for _, w := range tc.want {
			check(t, strings.Contains(msg, w), w, msg)
		}
		for _, f := range tc.forbid {
			check(t, !strings.Contains(msg, f), f, msg)
		}
		check(t, tc.maxLen == 0 || len(msg) <= tc.maxLen, len(msg))
	}

	secret := "super-secret-token-value"
	detail := ProcessFailureDiagnostic(strings.Repeat("ERROR: failed ", 200)+"\nERROR: port 3000 line 1 https://user:"+secret+"@git.example/repo.git Authorization: Bearer "+secret, protocol.Assignment{
		RuntimeEnvironment: map[string]string{"API_TOKEN": secret}, Processes: []protocol.Process{{Name: "web", Env: map[string]string{"CI": "1", "PORT": "3000"}}},
	})
	check(t, !strings.Contains(detail, secret) && strings.Contains(detail, "port 3000 line 1") && len(detail) <= 1024, detail)

	// AutoStart:false & EnsureRunning idempotency.
	dir, falseVal := t.TempDir(), false
	lazyMarker := filepath.Join(dir, "lazy-starts")
	al := validAssignment()
	al.WorkspaceFolder = dir
	al.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "sleep 30"}}, {Name: "app-lazy", Command: []string{"sh", "-c", "echo start >> " + lazyMarker + "; sleep 30"}, AutoStart: &falseVal}}
	ml := NewManager(t.Context(), al)
	defer ml.StopAll()
	must(t, ml.StartAll())
	s1, _, _ := ml.State("app")
	s2, _, _ := ml.State("app-lazy")
	check(t, s1 == "running" && s2 == "stopped" && starts(lazyMarker) == 0, s1, s2)
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 8 {
		wg.Go(func() { errs <- ml.EnsureRunning("app-lazy") })
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		must(t, e)
	}
	s2, _, _ = ml.State("app-lazy")
	testutil.WaitUntil(t, 3*time.Second, 10*time.Millisecond, func() bool { return starts(lazyMarker) >= 1 }, "lazy start")
	check(t, s2 == "running" && starts(lazyMarker) == 1 && ml.EnsureRunning("undeclared") != nil, s2, starts(lazyMarker))

	// Connect recent output replay & serialized burst ordering.
	ao := validAssignment()
	ao.Processes = []protocol.Process{{Name: "app"}}
	mo := NewManager(t.Context(), ao)
	mo.WriteOutput("app", []byte("buffered-before-connect\n"))
	var mu sync.Mutex
	var out strings.Builder
	connectProcessControl(t, ao, mo, func(msg protocol.Message) {
		if msg.Type == "process-output" && msg.Process == "app" {
			if raw, err := msg.PayloadBytes(); err == nil {
				mu.Lock()
				out.Write(raw)
				mu.Unlock()
			}
		}
	})
	var want strings.Builder
	want.WriteString("buffered-before-connect\n")
	for i := range 200 {
		line := fmt.Sprintf("line-%04d:%s\n", i, strings.Repeat("x", 200))
		want.WriteString(line)
		mo.WriteOutput("app", []byte(line))
	}
	testutil.WaitUntil(t, 2*time.Second, time.Millisecond, func() bool { mu.Lock(); defer mu.Unlock(); return out.Len() >= want.Len() }, "burst output")
	mu.Lock()
	got := out.String()
	mu.Unlock()
	check(t, got == want.String(), len(got), want.Len())
}
