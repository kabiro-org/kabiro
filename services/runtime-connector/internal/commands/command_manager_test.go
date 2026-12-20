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

func TestCommandManagerLifecycleBoundsCancellationAndEviction(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	mgr := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, nil)
	t.Cleanup(func() { cancel(); mgr.Close() })
	wait := func(m *Manager, id string) protocol.CommandView {
		m.mutex.Lock()
		cmd := m.commands[id]
		m.mutex.Unlock()
		testutil.AwaitSig(t, cmd.done, 5*time.Second, id)
		v, err := m.Read(protocol.CommandRead{ID: id})
		testutil.Must(t, err)
		return v
	}

	const id1, id2, id3 = "10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002", "10000000-0000-4000-8000-000000000003"
	_, err := mgr.Start(protocol.CommandRequest{ID: id1, Command: "printf stdout; printf stderr >&2; exit 7"})
	testutil.Must(t, err)
	v := wait(mgr, id1)
	r, _ := mgr.Read(protocol.CommandRead{ID: id1, Stdout: v.StdoutNext, Stderr: v.StderrNext})
	testutil.Check(t, v.State == "exited" && *v.ExitCode == 7 && string(v.Stdout) == "stdout" && string(v.Stderr) == "stderr" && len(r.Stdout) == 0, v)

	_, err = mgr.Start(protocol.CommandRequest{ID: id3, Command: "head -c 100000 /dev/zero"})
	testutil.Must(t, err)
	v3 := wait(mgr, id3)
	testutil.Check(t, len(v3.Stdout) == commandOutputBytes && v3.OutputLost, v3)

	in := protocol.CommandRequest{ID: id2, Command: "printf once >> effect; printf done"}
	_, e1 := mgr.Start(in)
	_, e2 := mgr.Start(in)
	v2 := wait(mgr, id2)
	eff, _ := os.ReadFile(filepath.Join(mgr.assignment.WorkspaceFolder, "effect"))
	in.Command = "changed"
	_, eMis := mgr.Start(in)
	testutil.Check(t, e1 == nil && e2 == nil && string(v2.Stdout) == "done" && string(eff) == "once" && eMis != nil, "dedup")

	const c1 = "10000000-0000-4000-8000-000000000004"
	_, err = mgr.Start(protocol.CommandRequest{ID: c1, Command: "sleep 2"})
	testutil.Must(t, err)
	_, err = mgr.Cancel(c1)
	testutil.Must(t, err)
	_, eMiss := mgr.Read(protocol.CommandRead{ID: "missing"})
	testutil.Check(t, wait(mgr, c1).State == "cancelled" && eMiss != nil, "cancel")

	for i := range maxRecentCompleted + 2 {
		id := fmt.Sprintf("10000000-0000-4000-8000-%012d", i+100)
		_, err = mgr.Start(protocol.CommandRequest{ID: id, Command: "true"})
		testutil.Must(t, err)
		wait(mgr, id)
	}
	_, eEv := mgr.Read(protocol.CommandRead{ID: id1})
	testutil.Check(t, eEv != nil, "evicted")
}
