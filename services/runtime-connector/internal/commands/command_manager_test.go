package commands

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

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
	testutil.Check(t, cmd != nil, "command did not start")
	testutil.AwaitSig(t, cmd.done, 5*time.Second, "command complete")
	view, err := mgr.Read(protocol.CommandRead{ID: id})
	testutil.Must(t, err)
	return view
}

func TestCommandManagerLifecycleBoundsCancellationAndEviction(t *testing.T) {
	// Separate stdout/stderr, exit code, cursor reads, bounded tail & outputLost.
	mgr := ownedCommandManager(t, nil)
	const id1, id3 = "10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000003"
	_, err := mgr.Start(protocol.CommandRequest{ID: id1, Command: "printf stdout; printf stderr >&2; exit 7"})
	testutil.Must(t, err)
	v := waitCommand(t, mgr, id1)
	r, err := mgr.Read(protocol.CommandRead{ID: id1, Stdout: v.StdoutNext, Stderr: v.StderrNext})
	testutil.Check(t, err == nil && v.State == "exited" && v.ExitCode != nil && *v.ExitCode == 7 && string(v.Stdout) == "stdout" && string(v.Stderr) == "stderr" && len(r.Stdout) == 0 && len(r.Stderr) == 0, v)

	_, err = mgr.Start(protocol.CommandRequest{ID: id3, Command: "head -c 100000 /dev/zero"})
	testutil.Must(t, err)
	v3 := waitCommand(t, mgr, id3)
	testutil.Check(t, len(v3.Stdout) == commandOutputBytes && v3.StdoutNext == 100000 && v3.OutputLost && v3.StdoutFrom == 100000-commandOutputBytes, v3)

	// Identity deduplication across transport loss and input mismatch rejection.
	m2 := ownedCommandManager(t, func(protocol.Message) error { return fmt.Errorf("control detached") })
	in := protocol.CommandRequest{ID: "10000000-0000-4000-8000-000000000002", Command: "printf once >> effect; sleep 0.05; printf done"}
	_, e1 := m2.Start(in)
	_, e2 := m2.Start(in)
	v2 := waitCommand(t, m2, in.ID)
	_, e3 := m2.Start(in)
	effect, e4 := os.ReadFile(filepath.Join(m2.assignment.WorkspaceFolder, "effect"))
	in.Command = "printf changed"
	_, eMismatch := m2.Start(in)
	testutil.Check(t, e1 == nil && e2 == nil && e3 == nil && e4 == nil && v2.State == "exited" && string(v2.Stdout) == "done" && string(effect) == "once" && eMismatch != nil, "dedup")

	// Scoped cancellation & unknown rejection.
	const c1, c2 = "10000000-0000-4000-8000-000000000004", "10000000-0000-4000-8000-000000000005"
	for _, id := range []string{c1, c2} {
		_, err = mgr.Start(protocol.CommandRequest{ID: id, Command: "sleep 1; printf alive"})
		testutil.Must(t, err)
	}
	_, err = mgr.Cancel(c1)
	testutil.Must(t, err)
	vc1, vc2 := waitCommand(t, mgr, c1), waitCommand(t, mgr, c2)
	_, eReadMiss := mgr.Read(protocol.CommandRead{ID: "missing"})
	_, eCancelMiss := mgr.Cancel("missing")
	testutil.Check(t, vc1.State == "cancelled" && vc2.State == "exited" && string(vc2.Stdout) == "alive" && eReadMiss != nil && eCancelMiss != nil, "cancel")

	// Completed history eviction beyond maxRecentCompleted.
	m3 := ownedCommandManager(t, nil)
	var first, recent protocol.CommandRequest
	total := maxRecentCompleted + 2
	for i := range total {
		req := protocol.CommandRequest{ID: fmt.Sprintf("10000000-0000-4000-8000-%012d", i), Command: "printf x >> effect; printf output"}
		if i == 0 {
			first = req
		}
		if i == total-1 {
			recent = req
		}
		_, err = m3.Start(req)
		testutil.Must(t, err)
		waitCommand(t, m3, req.ID)
	}
	_, eEvicted := m3.Read(protocol.CommandRead{ID: first.ID})
	vr, eRec := m3.Start(recent)
	eff, eEff := os.ReadFile(filepath.Join(m3.assignment.WorkspaceFolder, "effect"))
	testutil.Check(t, eEvicted != nil && eRec == nil && vr.State == "exited" && eEff == nil && len(eff) == total, "eviction")
}
