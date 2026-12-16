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
	"syscall"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var must = testutil.Must

func TestOwnedCommandCancellationBoundsInheritedPipes(t *testing.T) {
	dir := t.TempDir()
	pidFile, bin := filepath.Join(dir, "descendant"), filepath.Join(dir, "shell-task")
	must(t, os.WriteFile(bin, []byte(fmt.Sprintf("#!/bin/sh\n/bin/sleep 60 &\nprintf '%%s' \"$!\" > %q\nwait\n", pidFile)), 0700))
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
	for until := time.Now().Add(2 * time.Second); time.Now().Before(until); time.Sleep(time.Millisecond) {
		if raw, err := os.ReadFile(pidFile); err == nil {
			if pid, parseErr := strconv.Atoi(string(raw)); parseErr == nil && pid > 0 {
				desc, err = os.FindProcess(pid)
				must(t, err)
				break
			}
		}
	}
	if desc == nil {
		t.Fatal("owned CLI did not start its pipe-holding descendant")
	}
	cancel()
	select {
	case err := <-done:
		joined = true
		if err == nil {
			t.Fatal("cancelled CLI reported success")
		}
		if runtime.GOOS == "linux" {
			path := fmt.Sprintf("/proc/%d/stat", desc.Pid)
			for d := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
				raw, rErr := os.ReadFile(path)
				if os.IsNotExist(rErr) {
					break
				}
				fields := strings.Fields(string(raw)[strings.LastIndexByte(string(raw), ')')+1:])
				if rErr == nil && len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X") {
					break
				}
				if time.Now().After(d) {
					t.Fatal("cancelled native CLI left its owned descendant running")
				}
			}
		}
	case <-time.After(3 * time.Second):
		_ = desc.Kill()
		<-done
		joined = true
		t.Fatal("cancelled CLI retained inherited stdout/stderr pipes")
	}
}

func TestCLIExitBoundsInheritedPipes(t *testing.T) {
	dir := t.TempDir()
	pidFile, bin := filepath.Join(dir, "descendant"), filepath.Join(dir, "shell-task")
	must(t, os.WriteFile(bin, []byte(fmt.Sprintf("#!/bin/sh\n/bin/sleep 60 &\nprintf '%%s' \"$!\" > %q\nexit 0\n", pidFile)), 0700))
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
		if !errors.Is(err, exec.ErrWaitDelay) {
			t.Fatalf("CLI exit with inherited pipes was not reported as incomplete: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("exited CLI retained inherited stdout/stderr pipes")
	}
}

func TestChildRuntimeEnvironmentRejectsInfrastructureOverrides(t *testing.T) {
	for _, name := range []string{"KUBERNETES_SERVICE_HOST", "KABIRO_TOKEN", "HOME", "LD_PRELOAD", "../PATH"} {
		if ValidateEnvironmentName(name) {
			t.Fatal("reserved child value admitted")
		}
	}
	if !ValidateEnvironmentName("APP_TOKEN") {
		t.Fatal("valid environment name rejected")
	}
}

func TestRuntimeEnvironmentKeepsExactVersionBounds(t *testing.T) {
	valid := RuntimeEnvironment{Version: 7, Bundle: EnvironmentBundle{Variables: []EnvironmentVariable{{Name: "APP_TOKEN", Value: "owned-secret\nvalue", Runtime: true}}}}
	must(t, valid.Validate(7))
	if valid.Validate(8) == nil {
		t.Fatal("another Environment version was admitted")
	}
	for _, v := range []EnvironmentVariable{{Name: "HOME", Value: "owned"}, {Name: "APP_TOKEN", Value: "invalid\x00value"}, {Name: "APP_TOKEN", Value: strings.Repeat("x", 65537)}} {
		if (RuntimeEnvironment{Version: 7, Bundle: EnvironmentBundle{Variables: []EnvironmentVariable{v}}}).Validate(7) == nil {
			t.Fatal("invalid protected Environment value was admitted")
		}
	}
	dup := valid
	dup.Bundle.Variables = append(append([]EnvironmentVariable{}, valid.Bundle.Variables...), valid.Bundle.Variables[0])
	if dup.Validate(7) == nil {
		t.Fatal("duplicate protected Environment names were admitted")
	}
	over := valid
	over.Bundle.Variables = make([]EnvironmentVariable, 257)
	if over.Validate(7) == nil {
		t.Fatal("oversized Environment was admitted")
	}
}

func TestAssignedEnvironmentReplacesInheritedValues(t *testing.T) {
	res := AssignedEnvironment([]string{"API_KEY=old", "HOME=/home/node"}, map[string]string{"API_KEY": "new\nvalue"})
	if len(res) != 2 || res[0] != "HOME=/home/node" || res[1] != "API_KEY=new\nvalue" {
		t.Fatalf("unexpected env %v", res)
	}
}

func TestWorkspaceToolPathAndExecutableResolution(t *testing.T) {
	ws := t.TempDir()
	toolsBin := filepath.Join(ws, ".kabiro-tools", "bin")
	must(t, os.MkdirAll(toolsBin, 0o755))
	fakeTool := filepath.Join(toolsBin, "kabiro-custom-tool-xyz")
	must(t, os.WriteFile(fakeTool, []byte("#!/bin/sh\necho ok\n"), 0o755))
	fakeSh := filepath.Join(toolsBin, "sh")
	must(t, os.WriteFile(fakeSh, []byte("#!/bin/sh\necho hijacked\n"), 0o755))

	if got := ResolveWorkspaceExecutable(ws, "kabiro-custom-tool-xyz"); got != fakeTool {
		t.Fatalf("expected %q, got %q", fakeTool, got)
	}
	// System binaries must never be shadowed by workspace-local tool directories.
	if got := ResolveWorkspaceExecutable(ws, "sh"); got != "sh" {
		t.Fatalf("expected system sh not to be shadowed, got %q", got)
	}
	if got := ResolveWorkspaceExecutable(ws, "/usr/bin/env"); got != "/usr/bin/env" {
		t.Fatalf("expected absolute path unchanged, got %q", got)
	}
	env := AppendWorkspaceToolPath(ws, []string{"HOME=/tmp", "PATH=/usr/bin:/bin"})
	wantPath := "PATH=/usr/bin:/bin" + string(os.PathListSeparator) + toolsBin
	if env[1] != wantPath {
		t.Fatalf("expected %q, got %q", wantPath, env[1])
	}
}

func TestRuntimeEnvironmentReadRetryClassification(t *testing.T) {
	for _, sc := range []struct {
		name  string
		err   error
		retry bool
	}{
		{"temporary-dns", &net.DNSError{IsTemporary: true}, true},
		{"dns-timeout", &net.DNSError{IsTimeout: true}, true},
		{"denied-dns", &net.DNSError{IsNotFound: true, IsTemporary: true}, false},
		{"untrusted-certificate", x509.UnknownAuthorityError{}, false},
		{"wrong-certificate-name", x509.HostnameError{}, false},
		{"caller-cancelled", context.Canceled, false},
		{"connection-closed", io.EOF, true},
	} {
		t.Run(sc.name, func(t *testing.T) {
			if RetryRuntimeEnvironmentRead(&url.Error{Op: "Get", Err: sc.err}) != sc.retry {
				t.Fatal("environment read retry classification changed")
			}
		})
	}
}

func socketDirectory(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "kabiro-sock-")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

func TestPrivateUnixSocketIsNeverWiderThanOwnerOnly(t *testing.T) {
	path := filepath.Join(socketDirectory(t), "a.sock")
	prev := syscall.Umask(0o022)
	defer syscall.Umask(prev)
	ln, err := ListenPrivateUnix(path)
	must(t, err)
	defer ln.Close()
	if info, err := os.Lstat(path); err != nil || info.Mode().Perm() != 0o600 || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("socket mode is %v, %v", info.Mode(), err)
	}
	if restored := syscall.Umask(0o022); restored != 0o022 {
		t.Fatalf("umask was left at %o", restored)
	}
}

func TestPrivateUnixSocketRemovesStaleOwnerButNotLiveOrForeignPaths(t *testing.T) {
	dir := socketDirectory(t)
	stale := filepath.Join(dir, "stale.sock")
	dead, err := net.ListenUnix("unix", &net.UnixAddr{Name: stale, Net: "unix"})
	must(t, err)
	dead.SetUnlinkOnClose(false)
	dead.Close()
	_, err = os.Lstat(stale)
	must(t, err)
	ln, err := ListenPrivateUnix(stale)
	must(t, err)
	if again, err := ListenPrivateUnix(stale); err == nil {
		again.Close()
		t.Fatal("a second process took over a live socket")
	}
	ln.Close()
	file, link := filepath.Join(dir, "file.sock"), filepath.Join(dir, "link.sock")
	must(t, os.WriteFile(file, []byte("not a socket"), 0600))
	must(t, os.Symlink(file, link))
	for _, p := range []string{file, link} {
		if again, err := ListenPrivateUnix(p); err == nil {
			again.Close()
			t.Fatalf("accepted non-socket %s", p)
		}
	}
	if content, err := os.ReadFile(file); err != nil || string(content) != "not a socket" {
		t.Fatal("a refused listen changed the file")
	}
}

func TestProtectProcessDefaultShellAndWriteFileAtomic(t *testing.T) {
	must(t, ProtectProcess())
	t.Setenv("SHELL", "/bin/sh")
	if got := DefaultShell(); got != "/bin/sh" {
		t.Fatalf("DefaultShell() = %q, want /bin/sh", got)
	}
	t.Setenv("SHELL", "/nonexistent-shell-path")
	if got := DefaultShell(); got != "/bin/bash" && got != "/bin/sh" {
		t.Fatalf("DefaultShell() fallback = %q", got)
	}
	target := filepath.Join(t.TempDir(), "atomic.txt")
	must(t, WriteFileAtomic(target, []byte("v1"), 0600))
	must(t, WriteFileAtomic(target, []byte("v2"), 0644))
	info, err := os.Stat(target)
	must(t, err)
	raw, err := os.ReadFile(target)
	must(t, err)
	if string(raw) != "v2" || info.Mode().Perm() != 0644 {
		t.Fatalf("WriteFileAtomic produced %q mode %o", raw, info.Mode().Perm())
	}
}
