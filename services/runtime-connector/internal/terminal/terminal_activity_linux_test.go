package terminal

import (
	"context"
	"os"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestTerminalActivityDistinguishesIdlePromptFromForegroundJob(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr := NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(protocol.Message) error { return nil }, nil)
	s, err := mgr.start("activity")
	testutil.Must(t, err)
	defer func() {
		_, _ = s.file.Write([]byte("\x03exit\n"))
		_ = s.file.Close()
		_ = s.command.Process.Kill()
		_ = s.command.Wait()
	}()
	wait := func(want bool) {
		testutil.WaitUntil(t, 5*time.Second, 25*time.Millisecond, func() bool { return terminalBusy(s) == want }, "busy")
	}
	wait(false)
	_, err = s.file.Write([]byte("sleep 2\n"))
	testutil.Must(t, err)
	wait(true)
	wait(false)
	s.executable = nil
	_, stErr := os.Stat("/proc/self/stat")
	testutil.Check(t, terminalBusy(s) && stErr == nil, "missing exe/proc")
}
