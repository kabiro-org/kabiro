package skills

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var must = testutil.Must

func TestNativeSkillsCommandCancelsDescendants(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	pidFile := filepath.Join(t.TempDir(), "descendant")
	cmd := nativeSkillsCommand(ctx, "")
	cmd.Path, cmd.Args = "/bin/sh", []string{"sh", "-c", `sleep 60 & printf '%s' "$!" > "$1"; wait`, "sh", pidFile}
	out := newNativeSkillsOutput()
	cmd.Stdout, cmd.Stderr = out, out
	must(t, cmd.Start())
	var desc int
	t.Cleanup(func() {
		cancel()
		if desc != 0 {
			_ = syscall.Kill(desc, syscall.SIGKILL)
		}
		if cmd.ProcessState == nil {
			_ = cmd.Wait()
		}
	})
	for until := time.Now().Add(2 * time.Second); time.Now().Before(until); time.Sleep(time.Millisecond) {
		data, _ := os.ReadFile(pidFile)
		if desc, _ = strconv.Atoi(string(data)); desc > 0 {
			break
		}
	}
	cancel()
	start := time.Now()
	if err := cmd.Wait(); err == nil || time.Since(start) > 3*time.Second || desc == 0 {
		t.Fatalf("installer group was not cancelled/reaped within its bound: desc=%d err=%v", desc, err)
	}
	for until := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
		data, err := os.ReadFile("/proc/" + strconv.Itoa(desc) + "/stat")
		if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) {
			return
		}
		must(t, err)
		if fields := strings.Fields(string(data)[strings.LastIndexByte(string(data), ')')+1:]); len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X") {
			return
		}
		if time.Now().After(until) {
			t.Fatal("cancelled installer left its owned descendant running")
		}
	}
}
