package processes

import (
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

func TestProcessLifecycleSupervisionDiagnosticsAndOutput(t *testing.T) {
	// Concurrent failed starts + Stop race.
	ar := testutil.ValidAssignment()
	ar.Processes = []protocol.Process{{Name: "app", Command: []string{"kabiro-missing-race"}}}
	mr := NewManager(t.Context(), ar)
	var rwg sync.WaitGroup
	rwg.Go(func() {
		for range 100 {
			testutil.Check(t, mr.Start("app") != nil, "missing")
		}
	})
	rwg.Go(func() {
		for range 500 {
			_ = mr.Stop("app")
		}
	})
	rwg.Wait()

	// Wait failure policy + idle stop generation retirement.
	for _, tc := range []struct {
		proc                         string
		dev, intentional, fatal bool
	}{{"app", false, false, false}, {"ide", false, false, true}, {"agent", true, false, false}, {"ide", false, true, false}} {
		a := testutil.ValidAssignment()
		a.Processes = []protocol.Process{{Name: tc.proc}}
		mgr := NewManager(t.Context(), a)
		mgr.development, mgr.supervising = tc.dev, true
		cmd := exec.Command("sh", "-c", "exit 1")
		testutil.Must(t, cmd.Start())
		p := mgr.processes[tc.proc]
		p.command, p.state, p.generation, p.startedAt, p.done, p.intentionalStop = cmd, "running", 1, time.Now(), make(chan struct{}), tc.intentional
		mgr.wait(tc.proc, 1, cmd)
		var fatal error
		select {
		case fatal = <-mgr.fatal:
		default:
		}
		testutil.Check(t, (fatal != nil) == tc.fatal, tc)
		testutil.Must(t, mgr.Stop(tc.proc))
	}

	// Supervision restart + exhausted/stable-reset.
	marker := filepath.Join(t.TempDir(), "starts")
	a := testutil.ValidAssignment()
	a.WorkspaceFolder, a.Channels = t.TempDir(), []protocol.Channel{{Name: "app", Kind: "app"}}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "echo start >> " + marker + "; exit 1"}}}
	mgr := NewManager(t.Context(), a)
	mgr.Supervise()
	testutil.Must(t, mgr.Start("app"))
	testutil.WaitUntil(t, 8*time.Second, 100*time.Millisecond, func() bool { b, _ := os.ReadFile(marker); return strings.Count(string(b), "start") >= 2 }, "restart")
	mgr.StopAll()

	mgr.mutex.Lock()
	p := mgr.processes["app"]
	p.state, p.generation, p.restarts = "failed", 99, maximumAppRestarts
	mgr.mutex.Unlock()
	mgr.restartAfterFailure("app", 99, time.Second)
	mgr.mutex.Lock()
	exhausted := p.restarts == maximumAppRestarts+1 && strings.Contains(string(p.recent.Data), "Kabiro stopped restarting")
	mgr.mutex.Unlock()
	testutil.Check(t, exhausted, "exhausted")

	// Startup failure diagnostics & secret redaction + AutoStart:false + Connect replay & burst ordering.
	c1 := 1
	ad := testutil.ValidAssignment()
	ad.RuntimeEnvironment, ad.Processes = map[string]string{"APP_SECRET": "owned-plain-secret"}, []protocol.Process{{Name: "app"}}
	md := NewManager(t.Context(), ad)
	md.processes["app"].state, md.processes["app"].exitCode = "failed", &c1
	md.processes["app"].recent.Data = []byte("\x1b[31merror: APP_SECRET=owned-plain-secret\x1b[0m\n")
	msg := md.StartupFailure(ad).Error()
	testutil.Check(t, strings.Contains(msg, "[REDACTED]") && !strings.Contains(msg, "owned-plain-secret"), msg)

	dir, falseVal := t.TempDir(), false
	al := testutil.ValidAssignment()
	al.WorkspaceFolder, al.Processes = dir, []protocol.Process{{Name: "app-lazy", Command: []string{"sh", "-c", "sleep 30"}, AutoStart: &falseVal}}
	ml := NewManager(t.Context(), al)
	defer ml.StopAll()
	testutil.Must(t, ml.StartAll())
	s0, _, _ := ml.State("app-lazy")
	testutil.Must(t, ml.EnsureRunning("app-lazy"))
	s1, _, _ := ml.State("app-lazy")
	testutil.Check(t, s0 == "stopped" && s1 == "running", s0, s1)

	ao := testutil.ValidAssignment()
	ao.Processes = []protocol.Process{{Name: "app"}}
	mo := NewManager(t.Context(), ao)
	mo.WriteOutput("app", []byte("buffered\n"))
	var mu sync.Mutex
	var out, want strings.Builder
	want.WriteString("buffered\n")
	srv := testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) {
		for m := (protocol.Message{}); control.ReadMessage(c, &m) == nil; m = (protocol.Message{}) {
			if m.Type == "process-output" && m.Process == "app" {
				if raw, e := m.PayloadBytes(); e == nil {
					mu.Lock()
					out.Write(raw)
					mu.Unlock()
				}
			}
		}
	})
	ao.ControlURL = testutil.WSURL(srv)
	ctrl, err := control.Dial(t.Context(), ao, "tok")
	testutil.Must(t, err)
	defer ctrl.Close()
	mo.Connect(ctrl)
	for i := range 50 {
		line := fmt.Sprintf("line-%04d:%s\n", i, strings.Repeat("x", 100))
		want.WriteString(line)
		mo.WriteOutput("app", []byte(line))
	}
	testutil.WaitUntil(t, 2*time.Second, time.Millisecond, func() bool { mu.Lock(); defer mu.Unlock(); return out.Len() >= want.Len() }, "burst")
	mu.Lock()
	got := out.String()
	mu.Unlock()
	testutil.Check(t, got == want.String(), len(got), want.Len())
}
