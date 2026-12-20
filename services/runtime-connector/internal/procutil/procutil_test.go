package procutil

import (
	"bytes"
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestOwnedCommandPipeBounds(t *testing.T) {
	t.Run("cancellation-bounds-descendant", func(t *testing.T) {
		dir := t.TempDir()
		pidFile, bin := filepath.Join(dir, "descendant"), filepath.Join(dir, "shell-task")
		testutil.Must(t, os.WriteFile(bin, []byte(fmt.Sprintf("#!/bin/sh\n/bin/sleep 60 &\nprintf '%%s' \"$!\" > %q\nwait\n", pidFile)), 0700))
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done, joined := make(chan error, 1), false
		go func() {
			cmd := OwnedCommand(ctx, "/bin/sh", bin)
			var out, errBuf bytes.Buffer
			cmd.Stdout, cmd.Stderr = &out, &errBuf
			done <- cmd.Run()
		}()
		var desc *os.Process
		t.Cleanup(func() {
			cancel()
			if desc != nil {
				_ = desc.Kill()
			}
			if !joined {
				<-done
			}
		})
		testutil.WaitUntil(t, 2*time.Second, time.Millisecond, func() bool {
			if raw, err := os.ReadFile(pidFile); err == nil {
				if pid, e := strconv.Atoi(string(raw)); e == nil && pid > 0 {
					desc, err = os.FindProcess(pid)
					testutil.Must(t, err)
					return true
				}
			}
			return false
		}, "descendant start")
		cancel()
		select {
		case err := <-done:
			joined = true
			testutil.Check(t, err != nil, "cancelled CLI succeeded")
			if runtime.GOOS == "linux" {
				p := fmt.Sprintf("/proc/%d/stat", desc.Pid)
				testutil.WaitUntil(t, time.Second, time.Millisecond, func() bool {
					raw, e := os.ReadFile(p)
					if os.IsNotExist(e) {
						return true
					}
					fields := strings.Fields(string(raw)[strings.LastIndexByte(string(raw), ')')+1:])
					return e == nil && len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X")
				}, "descendant exit")
			}
		case <-time.After(3 * time.Second):
			_ = desc.Kill()
			<-done
			joined = true
			t.Fatal("cancelled CLI retained pipes")
		}
	})

	t.Run("exit-bounds-inherited-pipes", func(t *testing.T) {
		dir := t.TempDir()
		pidFile, bin := filepath.Join(dir, "descendant"), filepath.Join(dir, "shell-task")
		testutil.Must(t, os.WriteFile(bin, []byte(fmt.Sprintf("#!/bin/sh\n/bin/sleep 60 &\nprintf '%%s' \"$!\" > %q\nexit 0\n", pidFile)), 0700))
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		cmd := OwnedCommand(ctx, "/bin/sh", bin)
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		done, joined := make(chan error, 1), false
		go func() { done <- cmd.Run() }()
		t.Cleanup(func() {
			cancel()
			if raw, err := os.ReadFile(pidFile); err == nil {
				if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && pid > 0 {
					if p, err := os.FindProcess(pid); err == nil {
						_ = p.Kill()
					}
				}
			}
			if !joined {
				<-done
			}
		})
		select {
		case err := <-done:
			joined = true
			testutil.Check(t, errors.Is(err, exec.ErrWaitDelay), err)
		case <-time.After(3 * time.Second):
			t.Fatal("exited CLI retained pipes")
		}
	})
}

func TestEnvironmentToolPathRetryShellAndAtomicWrite(t *testing.T) {
	for _, name := range []string{"KUBERNETES_SERVICE_HOST", "KABIRO_TOKEN", "HOME", "LD_PRELOAD", "../PATH"} {
		testutil.Check(t, !ValidateEnvironmentName(name), name)
	}
	testutil.Check(t, ValidateEnvironmentName("APP_TOKEN"), "APP_TOKEN")

	valid := RuntimeEnvironment{Version: 7, Bundle: EnvironmentBundle{Variables: []EnvironmentVariable{{Name: "APP_TOKEN", Value: "owned-secret\nvalue", Runtime: true}}}}
	testutil.Check(t, valid.Validate(7) == nil && valid.Validate(8) != nil, "version")
	for _, v := range []EnvironmentVariable{{Name: "HOME", Value: "owned"}, {Name: "APP_TOKEN", Value: "invalid\x00value"}, {Name: "APP_TOKEN", Value: strings.Repeat("x", 65537)}} {
		testutil.Check(t, (RuntimeEnvironment{Version: 7, Bundle: EnvironmentBundle{Variables: []EnvironmentVariable{v}}}).Validate(7) != nil, v.Name)
	}
	dup := RuntimeEnvironment{Version: 7, Bundle: EnvironmentBundle{Variables: []EnvironmentVariable{valid.Bundle.Variables[0], valid.Bundle.Variables[0]}}}
	over := RuntimeEnvironment{Version: 7, Bundle: EnvironmentBundle{Variables: make([]EnvironmentVariable, 257)}}
	res := AssignedEnvironment([]string{"API_KEY=old", "HOME=/home/node"}, map[string]string{"API_KEY": "new\nvalue"})
	testutil.Check(t, dup.Validate(7) != nil && over.Validate(7) != nil && len(res) == 2 && res[0] == "HOME=/home/node" && res[1] == "API_KEY=new\nvalue", res)

	ws := t.TempDir()
	toolsBin := filepath.Join(ws, ".kabiro-tools", "bin")
	testutil.Must(t, os.MkdirAll(toolsBin, 0o755))
	fakeTool := filepath.Join(toolsBin, "kabiro-custom-tool-xyz")
	testutil.Must(t, os.WriteFile(fakeTool, []byte("#!/bin/sh\necho ok\n"), 0o755))
	testutil.Must(t, os.WriteFile(filepath.Join(toolsBin, "sh"), []byte("#!/bin/sh\necho hijacked\n"), 0o755))
	env := AppendWorkspaceToolPath(ws, []string{"HOME=/tmp", "PATH=/usr/bin:/bin"})
	testutil.Check(t, ResolveWorkspaceExecutable(ws, "kabiro-custom-tool-xyz") == fakeTool && ResolveWorkspaceExecutable(ws, "sh") == "sh" &&
		ResolveWorkspaceExecutable(ws, "/usr/bin/env") == "/usr/bin/env" && env[1] == "PATH=/usr/bin:/bin"+string(os.PathListSeparator)+toolsBin, env)

	for _, sc := range []struct {
		err   error
		retry bool
	}{
		{&net.DNSError{IsTemporary: true}, true}, {&net.DNSError{IsTimeout: true}, true}, {&net.DNSError{IsNotFound: true, IsTemporary: true}, false},
		{x509.UnknownAuthorityError{}, false}, {x509.HostnameError{}, false}, {context.Canceled, false}, {io.EOF, true},
	} {
		testutil.Check(t, RetryRuntimeEnvironmentRead(&url.Error{Op: "Get", Err: sc.err}) == sc.retry, sc.err)
	}

	testutil.Must(t, ProtectProcess())
	t.Setenv("SHELL", "/bin/sh")
	sh1 := DefaultShell()
	t.Setenv("SHELL", "/nonexistent-shell-path")
	sh2 := DefaultShell()
	target := filepath.Join(t.TempDir(), "atomic.txt")
	testutil.Must(t, WriteFileAtomic(target, []byte("v1"), 0600))
	testutil.Must(t, WriteFileAtomic(target, []byte("v2"), 0644))
	info, _ := os.Stat(target)
	raw, _ := os.ReadFile(target)
	testutil.Check(t, sh1 == "/bin/sh" && (sh2 == "/bin/bash" || sh2 == "/bin/sh") && string(raw) == "v2" && info.Mode().Perm() == 0644, sh1, sh2)
}
