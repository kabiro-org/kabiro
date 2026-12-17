package sshserver

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var must = testutil.Must

func dialTestSSH(t *testing.T, ctx context.Context, workspace string) (*Manager, *ssh.Client, string) {
	t.Helper()
	clientSide, bridgeSide := net.Pipe()
	const streamID = "ssh-stream-1"
	ready := make(chan struct{})
	readyOnce := sync.OnceFunc(func() { close(ready) })
	send := func(msg protocol.Message) error {
		switch msg.Type {
		case "websocket-ready":
			readyOnce()
		case "stream-close", "stream-error":
			_ = bridgeSide.Close()
		}
		return nil
	}
	sendBin := func(opcode, flags byte, id string, payload []byte) error {
		if opcode != protocol.BinaryOpWebSocketMessage || flags != protocol.BinaryFlagWSBinary || id != streamID {
			t.Errorf("unexpected binary frame: op=0x%02x flags=0x%02x id=%q", opcode, flags, id)
		}
		_, err := bridgeSide.Write(payload)
		return err
	}
	mgr, err := NewManager(ctx, protocol.Assignment{WorkspaceFolder: workspace}, send, sendBin)
	must(t, err)
	mgr.Attach(protocol.Message{Type: "websocket-open", StreamID: streamID, Channel: "ssh"})
	testutil.AwaitSig(t, ready, 5*time.Second, "timed out waiting for SSH websocket-ready")
	go func() {
		for buf := make([]byte, 32<<10); ; {
			n, rErr := bridgeSide.Read(buf)
			if n > 0 {
				_, _ = mgr.Write(protocol.Message{Type: "websocket-message", StreamID: streamID, MessageType: websocket.BinaryMessage, RawData: append([]byte(nil), buf[:n]...)})
			}
			if rErr != nil {
				mgr.Detach(streamID)
				return
			}
		}
	}()
	c, chans, reqs, err := ssh.NewClientConn(clientSide, "kabiro-actor", &ssh.ClientConfig{
		User:            "developer",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	must(t, err)
	client := ssh.NewClient(c, chans, reqs)
	t.Cleanup(func() { _ = client.Close(); _ = bridgeSide.Close(); mgr.CloseAll() })
	return mgr, client, streamID
}

func startLoopbackEcho(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		if c, err := ln.Accept(); err == nil {
			defer c.Close()
			_, _ = io.Copy(c, c)
		}
	}()
	return ln.Addr().String()
}

func TestSSHExecStdinStdoutStderrAndExitCode(t *testing.T) {
	ws := t.TempDir()
	must(t, os.WriteFile(filepath.Join(ws, "hello.txt"), []byte("kabiro-workspace"), 0o600))
	_, client, _ := dialTestSSH(t, t.Context(), ws)
	sess, err := client.NewSession()
	must(t, err)
	defer sess.Close()
	sess.Stdin = strings.NewReader("from-stdin\n")
	var stdout, stderr bytes.Buffer
	sess.Stdout, sess.Stderr = &stdout, &stderr
	must(t, sess.Run("cat hello.txt; echo; cat; echo err-line >&2"))
	testutil.Checkf(t, strings.Contains(stdout.String(), "kabiro-workspace") && strings.Contains(stdout.String(), "from-stdin") && strings.TrimSpace(stderr.String()) == "err-line",
		"unexpected stdout=%q stderr=%q", stdout.String(), stderr.String())

	failSess, err := client.NewSession()
	must(t, err)
	defer failSess.Close()
	var exitErr *ssh.ExitError
	err = failSess.Run("exit 42")
	testutil.Checkf(t, errors.As(err, &exitErr) && exitErr.ExitStatus() == 42, "expected exit 42, got %v", err)
}

func TestSSHPTYInteractiveShell(t *testing.T) {
	_, client, _ := dialTestSSH(t, t.Context(), t.TempDir())
	sess, err := client.NewSession()
	must(t, err)
	defer sess.Close()
	must(t, sess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	must(t, sess.WindowChange(40, 120))
	stdin, err := sess.StdinPipe()
	must(t, err)
	stdout, err := sess.StdoutPipe()
	must(t, err)
	must(t, sess.Shell())
	_, _ = io.WriteString(stdin, "echo PTY_OK_TOKEN\nexit 0\n")
	out, err := io.ReadAll(stdout)
	must(t, err)
	must(t, sess.Wait())
	testutil.Checkf(t, strings.Contains(string(out), "PTY_OK_TOKEN"), "expected PTY output token, got %q", string(out))
}

func TestSSHDirectTCPIPLoopbackOnly(t *testing.T) {
	_, client, _ := dialTestSSH(t, t.Context(), t.TempDir())
	fwd, err := client.Dial("tcp", startLoopbackEcho(t))
	must(t, err)
	_, err = fwd.Write([]byte("ping-loopback"))
	must(t, err)
	if cw, ok := fwd.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
	reply, err := io.ReadAll(fwd)
	_ = fwd.Close()
	testutil.Checkf(t, err == nil && string(reply) == "ping-loopback", "unexpected loopback reply: %q err=%v", string(reply), err)
	for _, blocked := range []string{"192.0.2.1:80", "example.com:443"} {
		if c, err := client.Dial("tcp", blocked); err == nil {
			_ = c.Close()
			t.Fatalf("expected non-loopback direct-tcpip to %s to fail", blocked)
		}
	}
}

func TestSSHClientEnvFiltering(t *testing.T) {
	for _, tc := range []struct {
		name, value string
		allowed     bool
	}{
		{"LANG", "en_US.UTF-8", true}, {"COLORTERM", "truecolor", true}, {"VSCODE_IPC_HOOK_CLI", "/tmp/ipc", true},
		{"LD_PRELOAD", "/tmp/evil.so", false}, {"DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib", false},
		{"KABIRO_TOKEN", "secret", false}, {"OPENCODE_PASSWORD", "secret", false},
		{"PATH", "/tmp/bin", false}, {"BASH_ENV", "/tmp/pwn.sh", false},
	} {
		if got := allowedClientEnv(tc.name, tc.value); got != tc.allowed {
			t.Errorf("allowedClientEnv(%q) = %v, want %v", tc.name, got, tc.allowed)
		}
	}
}

func TestSSHDetachTerminatesSession(t *testing.T) {
	mgr, client, streamID := dialTestSSH(t, t.Context(), t.TempDir())
	active := func() int {
		mgr.mutex.Lock()
		defer mgr.mutex.Unlock()
		return len(mgr.sessions)
	}
	testutil.Checkf(t, active() == 1 && mgr.Detach(streamID) && active() == 0, "unexpected Detach count transitions: active=%d", active())
	waitDone := make(chan struct{})
	go func() { _ = client.Wait(); close(waitDone) }()
	testutil.AwaitSig(t, waitDone, 5*time.Second, "SSH client did not disconnect after Detach")
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}
func (b *lockedBuffer) String() string { b.mu.Lock(); defer b.mu.Unlock(); return b.buf.String() }

func TestSSHLivePTYWindowResizeAndMultiplexing(t *testing.T) {
	_, client, _ := dialTestSSH(t, t.Context(), t.TempDir())
	shell, err := client.NewSession()
	must(t, err)
	defer shell.Close()
	must(t, shell.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	stdin, err := shell.StdinPipe()
	must(t, err)
	var out lockedBuffer
	shell.Stdout = &out
	must(t, shell.Shell())
	_, err = io.WriteString(stdin, "printf '%s\\n' \"REA\"\"DY\"\n")
	must(t, err)
	testutil.WaitUntil(t, 5*time.Second, 20*time.Millisecond, func() bool { return strings.Contains(out.String(), "READY") }, "PTY shell did not print READY")
	must(t, shell.WindowChange(42, 132))
	time.Sleep(50 * time.Millisecond)
	_, err = io.WriteString(stdin, "stty size\nexit 0\n")
	must(t, err)
	execSess, err := client.NewSession()
	must(t, err)
	defer execSess.Close()
	execOut, err := execSess.CombinedOutput("printf multiplexed-ok")
	testutil.Checkf(t, err == nil && string(execOut) == "multiplexed-ok", "multiplexed exec failed: out=%q err=%v", string(execOut), err)
	must(t, shell.Wait())
	testutil.Checkf(t, strings.Contains(out.String(), "42 132"), "expected live resized PTY dimensions '42 132', got: %q", out.String())
}

func TestSSHMuxWindowFlowControlAndGlobalRequests(t *testing.T) {
	_, client, _ := dialTestSSH(t, t.Context(), t.TempDir())
	ok, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
	must(t, err)
	testutil.Check(t, ok, "expected keepalive@openssh.com to succeed")
	ok, _, err = client.SendRequest("unsupported@example.com", true, nil)
	must(t, err)
	testutil.Check(t, !ok, "expected unknown global request to be rejected")

	// Stream > 4 MiB through a direct-tcpip loopback echo server to exercise
	// multiple credit-based WindowAdjust refill cycles in both directions.
	fwd, err := client.Dial("tcp", startLoopbackEcho(t))
	must(t, err)
	defer fwd.Close()

	payload := bytes.Repeat([]byte("0123456789abcdef"), (4<<20)/16+13)
	writeDone := make(chan error, 1)
	go func() {
		_, wErr := fwd.Write(payload)
		if cw, ok := fwd.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		writeDone <- wErr
	}()
	got, err := io.ReadAll(fwd)
	must(t, err)
	must(t, <-writeDone)
	testutil.Checkf(t, bytes.Equal(got, payload), "large mux stream mismatch: got %d bytes want %d bytes", len(got), len(payload))
}
