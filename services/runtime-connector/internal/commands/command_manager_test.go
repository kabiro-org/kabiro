package commands

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/writergate"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func ownedCommandManager(t *testing.T, send func(protocol.Message) error) *Manager {
	t.Helper()
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	mgr := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, send)
	t.Cleanup(func() { cancel(); mgr.Close() })
	return mgr
}

func waitCommand(t *testing.T, mgr *Manager, id string) protocol.CommandView {
	t.Helper()
	mgr.mutex.Lock()
	cmd := mgr.commands[id]
	mgr.mutex.Unlock()
	if cmd == nil {
		t.Fatal("command did not start")
	}
	select {
	case <-cmd.done:
	case <-time.After(5 * time.Second):
		t.Fatal("owned command did not complete")
	}
	view, err := mgr.Read(protocol.CommandRead{ID: id})
	must(t, err)
	return view
}

func TestCommandRetainsSeparateOutputAndActualExitCode(t *testing.T) {
	mgr := ownedCommandManager(t, nil)
	id := "10000000-0000-4000-8000-000000000001"
	_, err := mgr.Start(protocol.CommandRequest{ID: id, Digest: strings.Repeat("a", 64), Command: "printf stdout; printf stderr >&2; exit 7"})
	must(t, err)
	view := waitCommand(t, mgr, id)
	if view.State != "exited" || view.ExitCode == nil || *view.ExitCode != 7 || string(view.Stdout) != "stdout" || string(view.Stderr) != "stderr" {
		t.Fatalf("wrong command observation: %+v", view)
	}
	if r, err := mgr.Read(protocol.CommandRead{ID: id, Stdout: view.StdoutNext, Stderr: view.StderrNext}); err != nil || len(r.Stdout) != 0 || len(r.Stderr) != 0 {
		t.Fatal("output cursor replayed old bytes", err)
	}
}

func TestCommandIdentityNeverReexecutesAfterTransportLoss(t *testing.T) {
	mgr := ownedCommandManager(t, func(protocol.Message) error { return fmt.Errorf("control detached") })
	id := "10000000-0000-4000-8000-000000000002"
	in := protocol.CommandRequest{ID: id, Digest: strings.Repeat("b", 64), Command: "printf once >> effect; sleep 0.05; printf done"}
	_, err := mgr.Start(in)
	must(t, err)
	_, err = mgr.Start(in)
	must(t, err)
	if view := waitCommand(t, mgr, id); view.State != "exited" || string(view.Stdout) != "done" {
		t.Fatal("detachment changed the outcome")
	}
	_, err = mgr.Start(in)
	must(t, err)
	if content, err := os.ReadFile(filepath.Join(mgr.assignment.WorkspaceFolder, "effect")); err != nil || string(content) != "once" {
		t.Fatal("command ran more than once", err)
	}
	in.Command = "printf changed"
	if _, err := mgr.Start(in); err == nil {
		t.Fatal("reused command identity accepted changed input")
	}
}

func TestCommandOutputIsBoundedAndReportsLostHistory(t *testing.T) {
	mgr := ownedCommandManager(t, nil)
	id := "10000000-0000-4000-8000-000000000003"
	_, err := mgr.Start(protocol.CommandRequest{ID: id, Digest: strings.Repeat("c", 64), Command: "head -c 100000 /dev/zero"})
	must(t, err)
	if view := waitCommand(t, mgr, id); len(view.Stdout) != commandOutputBytes || view.StdoutNext != 100000 || !view.OutputLost || view.StdoutFrom != 100000-commandOutputBytes {
		t.Fatalf("unbounded or unmarked output: %+v", view)
	}
}

func TestCommandCancellationIsScopedAndUnknownCommandsNeverStart(t *testing.T) {
	mgr := ownedCommandManager(t, nil)
	first, second := "10000000-0000-4000-8000-000000000004", "10000000-0000-4000-8000-000000000005"
	for _, id := range []string{first, second} {
		_, err := mgr.Start(protocol.CommandRequest{ID: id, Digest: strings.Repeat("d", 64), Command: "sleep 1; printf alive"})
		must(t, err)
	}
	_, err := mgr.Cancel(first)
	must(t, err)
	if waitCommand(t, mgr, first).State != "cancelled" {
		t.Fatal("owned command was not cancelled")
	}
	if v := waitCommand(t, mgr, second); v.State != "exited" || string(v.Stdout) != "alive" {
		t.Fatal("cancel affected another command")
	}
	if _, err := mgr.Read(protocol.CommandRead{ID: "missing"}); err == nil {
		t.Fatal("unknown status invented an outcome")
	}
	if _, err := mgr.Cancel("missing"); err == nil {
		t.Fatal("unknown cancellation invented execution")
	}
}

func TestCompletedCommandOutputEvictionKeepsExecutionIdentity(t *testing.T) {
	mgr := ownedCommandManager(t, nil)
	var first protocol.CommandRequest
	for i := range 130 {
		in := protocol.CommandRequest{ID: fmt.Sprintf("10000000-0000-4000-8000-%012d", i), Digest: strings.Repeat("e", 64), Command: "printf x >> effect; printf output"}
		if i == 0 {
			first = in
		}
		_, err := mgr.Start(in)
		must(t, err)
		waitCommand(t, mgr, in.ID)
	}
	if view, err := mgr.Start(first); err != nil || !view.OutputLost || len(view.Stdout) != 0 || view.State != "exited" {
		t.Fatal("retired output lost its execution record", err)
	}
	if content, err := os.ReadFile(filepath.Join(mgr.assignment.WorkspaceFolder, "effect")); err != nil || len(content) != 130 {
		t.Fatal("retired command was replayed", err)
	}
}

func TestCommandStartReleasesMutexDuringStartNativeWriter(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	gate := writergate.NewGate(nil)
	a := protocol.Assignment{WorkspaceFolder: t.TempDir()}
	a.SetNativeWriters(gate)
	mgr := NewManager(ctx, a, nil)
	t.Cleanup(func() { cancel(); mgr.Close() })
	held, release, gateDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() { defer close(gateDone); _ = gate.Start(func() error { close(held); <-release; return nil }) }()
	<-held
	id := "10000000-0000-4000-8000-000000000099"
	startDone := make(chan error, 1)
	go func() { _, err := mgr.Start(protocol.CommandRequest{ID: id, Digest: strings.Repeat("f", 64), Command: "printf ok"}); startDone <- err }()
	for d := time.Now().Add(3 * time.Second); time.Now().Before(d); time.Sleep(5 * time.Millisecond) {
		if v, err := mgr.Read(protocol.CommandRead{ID: id}); err == nil && v.State == "starting" {
			break
		}
	}
	if count := mgr.ActiveCount(); count != 1 {
		close(release)
		t.Fatalf("expected 1 active command while StartNativeWriter blocked, got %d", count)
	}
	close(release)
	<-gateDone
	must(t, <-startDone)
	if v := waitCommand(t, mgr, id); v.State != "exited" || string(v.Stdout) != "ok" {
		t.Fatalf("unexpected command result: %+v", v)
	}
}
