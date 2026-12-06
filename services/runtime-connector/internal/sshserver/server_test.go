package sshserver

import (
	"bytes"
	"context"
	"encoding/base64"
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
)

// pipeClientConn bridges an ssh.Client directly to Manager.Attach/Write/Detach.
func dialTestSSH(t *testing.T, ctx context.Context, workspace string) (*Manager, *ssh.Client, string) {
	t.Helper()
	clientSide, bridgeSide := net.Pipe()

	var manager *Manager
	streamID := "ssh-stream-1"
	ready := make(chan struct{})
	var readyOnce sync.Once

	send := func(msg protocol.Message) error {
		switch msg.Type {
		case "websocket-ready":
			readyOnce.Do(func() { close(ready) })
			return nil
		case "websocket-message":
			raw, err := base64.StdEncoding.DecodeString(msg.Data)
			if err != nil {
				return err
			}
			_, err = bridgeSide.Write(raw)
			return err
		case "stream-close", "stream-error":
			_ = bridgeSide.Close()
			return nil
		default:
			return nil
		}
	}

	var err error
	manager, err = NewManager(ctx, protocol.Assignment{WorkspaceFolder: workspace}, send)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	manager.Attach(protocol.Message{Type: "websocket-open", StreamID: streamID, Channel: "ssh"})
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for SSH websocket-ready")
	}

	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, readErr := bridgeSide.Read(buf)
			if n > 0 {
				_, _ = manager.Write(protocol.Message{
					Type:        "websocket-message",
					StreamID:    streamID,
					MessageType: websocket.BinaryMessage,
					Data:        base64.StdEncoding.EncodeToString(buf[:n]),
				})
			}
			if readErr != nil {
				manager.Detach(streamID)
				return
			}
		}
	}()

	clientConfig := &ssh.ClientConfig{
		User:            "developer",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	}
	sshConn, chans, reqs, err := ssh.NewClientConn(clientSide, "kabiro-test", clientConfig)
	if err != nil {
		t.Fatalf("ssh.NewClientConn: %v", err)
	}
	client := ssh.NewClient(sshConn, chans, reqs)
	t.Cleanup(func() {
		_ = client.Close()
		_ = bridgeSide.Close()
		manager.CloseAll()
	})
	return manager, client, streamID
}

func TestSSHExecStdinStdoutStderrAndExitCode(t *testing.T) {
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "hello.txt"), []byte("kabiro-workspace"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, client, _ := dialTestSSH(t, ctx, workspace)

	// 1. Exec reads file from WorkspaceFolder and pipes stdin cleanly.
	session, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	session.Stdin = strings.NewReader("from-stdin\n")
	var stdout, stderr bytes.Buffer
	session.Stdout = &stdout
	session.Stderr = &stderr
	if err := session.Run("cat hello.txt; echo; cat; echo err-line >&2"); err != nil {
		t.Fatalf("exec failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "kabiro-workspace") || !strings.Contains(stdout.String(), "from-stdin") {
		t.Fatalf("unexpected stdout: %q", stdout.String())
	}
	if strings.TrimSpace(stderr.String()) != "err-line" {
		t.Fatalf("unexpected stderr: %q", stderr.String())
	}

	// 2. Non-zero exit code propagates accurately.
	failSession, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer failSession.Close()
	err = failSession.Run("exit 42")
	var exitErr *ssh.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitStatus() != 42 {
		t.Fatalf("expected exit 42, got %v", err)
	}
}

func TestSSHPTYInteractiveShell(t *testing.T) {
	workspace := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, client, _ := dialTestSSH(t, ctx, workspace)

	session, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	if err := session.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}); err != nil {
		t.Fatalf("RequestPty: %v", err)
	}
	if err := session.WindowChange(40, 120); err != nil {
		t.Fatalf("WindowChange: %v", err)
	}
	stdin, err := session.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := session.Shell(); err != nil {
		t.Fatalf("Shell: %v", err)
	}
	_, _ = io.WriteString(stdin, "echo PTY_OK_TOKEN\nexit 0\n")
	output, err := io.ReadAll(stdout)
	if err != nil {
		t.Fatal(err)
	}
	if err := session.Wait(); err != nil {
		t.Fatalf("Shell wait: %v", err)
	}
	if !strings.Contains(string(output), "PTY_OK_TOKEN") {
		t.Fatalf("expected PTY output token, got %q", string(output))
	}
}

func TestSSHDirectTCPIPLoopbackOnly(t *testing.T) {
	workspace := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, client, _ := dialTestSSH(t, ctx, workspace)

	// Start a loopback TCP echo server simulating an app or IDE server inside the Actor.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
	}()

	// Loopback forwarding succeeds.
	forwarded, err := client.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatalf("loopback direct-tcpip failed: %v", err)
	}
	if _, err := forwarded.Write([]byte("ping-loopback")); err != nil {
		t.Fatal(err)
	}
	if cw, ok := forwarded.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
	reply, err := io.ReadAll(forwarded)
	_ = forwarded.Close()
	if err != nil || string(reply) != "ping-loopback" {
		t.Fatalf("unexpected loopback reply: %q err=%v", string(reply), err)
	}

	// Non-loopback forwarding is strictly prohibited to preserve egress boundaries.
	for _, blocked := range []string{"192.0.2.1:80", "example.com:443"} {
		conn, dialErr := client.Dial("tcp", blocked)
		if dialErr == nil {
			_ = conn.Close()
			t.Fatalf("expected non-loopback direct-tcpip to %s to fail", blocked)
		}
	}
}

func TestSSHClientEnvFiltering(t *testing.T) {
	cases := []struct {
		name    string
		value   string
		allowed bool
	}{
		{"LANG", "en_US.UTF-8", true},
		{"COLORTERM", "truecolor", true},
		{"VSCODE_IPC_HOOK_CLI", "/tmp/ipc", true},
		{"LD_PRELOAD", "/tmp/evil.so", false},
		{"DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib", false},
		{"KABIRO_TOKEN", "secret", false},
		{"OPENCODE_PASSWORD", "secret", false},
		{"PATH", "/tmp/bin", false},
		{"BASH_ENV", "/tmp/pwn.sh", false},
	}
	for _, tc := range cases {
		if got := allowedClientEnv(tc.name, tc.value); got != tc.allowed {
			t.Errorf("allowedClientEnv(%q) = %v, want %v", tc.name, got, tc.allowed)
		}
	}
}

func TestSSHDetachTerminatesSession(t *testing.T) {
	workspace := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	manager, client, streamID := dialTestSSH(t, ctx, workspace)

	if manager.ActiveCount() != 1 {
		t.Fatalf("ActiveCount = %d, want 1", manager.ActiveCount())
	}
	if !manager.Detach(streamID) {
		t.Fatal("expected Detach to remove active SSH stream")
	}
	if manager.ActiveCount() != 0 {
		t.Fatalf("ActiveCount after Detach = %d, want 0", manager.ActiveCount())
	}
	waitDone := make(chan error, 1)
	go func() { waitDone <- client.Wait() }()
	select {
	case <-waitDone:
	case <-time.After(5 * time.Second):
		t.Fatal("SSH client did not disconnect after Detach")
	}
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

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestSSHLivePTYWindowResizeAndMultiplexing(t *testing.T) {
	workspace := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, client, _ := dialTestSSH(t, ctx, workspace)

	// 1. Live PTY resize while a shell is active.
	shellSession, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer shellSession.Close()
	if err := shellSession.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}); err != nil {
		t.Fatal(err)
	}
	stdin, err := shellSession.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	var out lockedBuffer
	shellSession.Stdout = &out
	if err := shellSession.Shell(); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(stdin, "echo READY\n"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(out.String(), "READY") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if err := shellSession.WindowChange(42, 132); err != nil {
		t.Fatalf("WindowChange failed: %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	if _, err := io.WriteString(stdin, "stty size\nexit 0\n"); err != nil {
		t.Fatal(err)
	}

	// 2. Simultaneously run another exec session on the SAME SSH connection (Remote-SSH multiplexing).
	execSession, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer execSession.Close()
	execOut, err := execSession.CombinedOutput("printf multiplexed-ok")
	if err != nil || string(execOut) != "multiplexed-ok" {
		t.Fatalf("multiplexed exec failed: out=%q err=%v", string(execOut), err)
	}

	if err := shellSession.Wait(); err != nil {
		t.Fatalf("shell wait failed: %v", err)
	}
	if !strings.Contains(out.String(), "42 132") {
		t.Fatalf("expected live resized PTY dimensions '42 132', got: %q", out.String())
	}
}
