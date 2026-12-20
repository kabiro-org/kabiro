package sshgateway

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/connector"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var must = testutil.Must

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

func generateTestClientKey(t *testing.T) (ssh.Signer, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	signer, err := ssh.NewSignerFromKey(priv)
	must(t, err)
	return signer, ssh.FingerprintSHA256(signer.PublicKey())
}

func ensureTestSFTPServer(t *testing.T) {
	t.Helper()
	for _, p := range []string{"/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server", "/usr/libexec/sftp-server"} {
		if _, err := os.Stat(p); err == nil {
			return
		}
	}
	if _, err := exec.LookPath("sftp-server"); err == nil {
		return
	}
	dir := t.TempDir()
	must(t, os.WriteFile(filepath.Join(dir, "sftp-server"), []byte("#!/bin/sh\ndd bs=9 count=1 >/dev/null 2>&1\nprintf '\\000\\000\\000\\005\\002\\000\\000\\000\\003'\n"), 0o700))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func readSSHBanner(conn net.Conn, timeout time.Duration) (string, error) {
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	line, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.SetReadDeadline(time.Time{})
	return line, err
}

func TestGatewayEndToEndSingleTerminationAndLimits(t *testing.T) {
	s1, e1 := HostSignerFromSeed([]byte("stable-installation-seed"))
	s2, e2 := HostSignerFromSeed([]byte("stable-installation-seed"))
	testutil.Check(t, e1 == nil && e2 == nil && ssh.FingerprintSHA256(s1.PublicKey()) == ssh.FingerprintSHA256(s2.PublicKey()), "deterministic seed")

	ensureTestSFTPServer(t)
	ctx, workspace := t.Context(), t.TempDir()
	must(t, os.WriteFile(filepath.Join(workspace, "hello.txt"), []byte("kabiro-workspace"), 0o600))
	allowedSigner, allowedFP := generateTestClientKey(t)
	blockedSigner, _ := generateTestClientKey(t)
	const secret, expectedUser, issuedToken = "test-gateway-secret", "ws-12345678-9abc-4def-8012-3456789abcde", "one-time-stream-token"

	var activeWS atomic.Pointer[websocket.Conn]
	var wsWriteMu sync.Mutex
	var observedMuxFrames atomic.Int64
	withWS := func(fn func(*websocket.Conn) error) error {
		ws := activeWS.Load()
		if ws == nil {
			return nil
		}
		wsWriteMu.Lock()
		defer wsWriteMu.Unlock()
		return fn(ws)
	}
	mgr := connector.NewSSHManager(ctx, protocol.Assignment{WorkspaceFolder: workspace}, func(msg protocol.Message) error {
		if msg.Type == "stream-close" || msg.Type == "stream-error" {
			return withWS(func(ws *websocket.Conn) error { return ws.Close() })
		}
		return nil
	}, func(_, _ byte, _ string, payload []byte) error {
		return withWS(func(ws *websocket.Conn) error { return ws.WriteMessage(websocket.BinaryMessage, payload) })
	})
	defer mgr.CloseAll()

	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	var backend *httptest.Server
	mux.HandleFunc("/internal/ssh-gateway/authorize", func(w http.ResponseWriter, r *http.Request) {
		var req authorizeRequest
		if r.Header.Get(GatewaySecretHeader) != secret || json.NewDecoder(r.Body).Decode(&req) != nil || req.Username != expectedUser || req.Fingerprint != allowedFP {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(authorizeResponse{StreamToken: issuedToken, StreamURL: testutil.WSURL(backend) + "/internal/ssh-gateway/stream"})
	})
	mux.HandleFunc("/internal/ssh-gateway/stream", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret || r.Header.Get(StreamTokenHeader) != issuedToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		activeWS.Store(ws)
		const streamID = "gateway-stream-1"
		mgr.Attach(protocol.Message{Type: "websocket-open", StreamID: streamID, Channel: "ssh"})
		defer func() { mgr.Detach(streamID); activeWS.CompareAndSwap(ws, nil); _ = ws.Close() }()
		for mt, data, err := ws.ReadMessage(); err == nil; mt, data, err = ws.ReadMessage() {
			if mt == websocket.BinaryMessage {
				testutil.Check(t, !bytes.HasPrefix(data, []byte("SSH-2.0-")), "inner SSH banner")
				observedMuxFrames.Add(1)
				_, _ = mgr.Write(protocol.Message{Type: "websocket-message", StreamID: streamID, MessageType: websocket.BinaryMessage, RawData: data})
			}
		}
	})
	backend = httptest.NewServer(mux)
	defer backend.Close()

	gw, err := New(Config{ListenAddr: "127.0.0.1:0", AuthorizeURL: backend.URL + "/internal/ssh-gateway/authorize", Secret: secret, HostKeySeed: []byte("test-seed")})
	must(t, err)
	addr, err := gw.Start(ctx)
	must(t, err)
	defer gw.Close()

	_, blockedErr := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(blockedSigner)}, HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second})
	testutil.Check(t, blockedErr != nil, "blocked key admitted")

	var seenHostFP string
	client, err := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{
		User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(allowedSigner)}, Timeout: 5 * time.Second,
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			seenHostFP = ssh.FingerprintSHA256(key)
			return nil
		},
	})
	must(t, err)
	defer client.Close()
	ok1, _, eK := client.SendRequest("keepalive@openssh.com", true, nil)
	ok2, _, eU := client.SendRequest("unsupported@example.com", true, nil)
	testutil.Check(t, seenHostFP == gw.HostKeyFingerprint() && eK == nil && ok1 && eU == nil && !ok2, "host/global reqs")

	// Exec with env filtering, stdin/stdout/stderr, exit status.
	sess, err := client.NewSession()
	must(t, err)
	must(t, sess.Setenv("LANG", "en_US.UTF-8"))
	testutil.Check(t, sess.Setenv("LD_PRELOAD", "/tmp/evil.so") != nil && sess.Setenv("KABIRO_TOKEN", "secret") != nil, "blocked env")
	sess.Stdin = strings.NewReader("hello-from-stdin")
	var stdout, stderr bytes.Buffer
	sess.Stdout, sess.Stderr = &stdout, &stderr
	execErr := sess.Run("cat hello.txt; echo; cat; echo err-line >&2; exit 9")
	_ = sess.Close()
	var exitErr *ssh.ExitError
	testutil.Check(t, errors.As(execErr, &exitErr) && exitErr.ExitStatus() == 9 && stdout.String() == "kabiro-workspace\nhello-from-stdin" && strings.TrimSpace(stderr.String()) == "err-line", execErr)

	// PTY shell + resize + concurrent mux exec.
	ptySess, err := client.NewSession()
	must(t, err)
	must(t, ptySess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	ptyIn, err := ptySess.StdinPipe()
	must(t, err)
	var ptyOut lockedBuffer
	ptySess.Stdout = &ptyOut
	must(t, ptySess.Shell())
	_, _ = io.WriteString(ptyIn, "printf '%s\\n' \"REA\"\"DY\"\n")
	testutil.WaitUntil(t, 5*time.Second, 20*time.Millisecond, func() bool { return strings.Contains(ptyOut.String(), "READY") }, "pty ready")
	must(t, ptySess.WindowChange(40, 120))
	time.Sleep(50 * time.Millisecond)
	muxExec, err := client.NewSession()
	must(t, err)
	muxOut, err := muxExec.CombinedOutput("printf multiplexed-ok")
	_ = muxExec.Close()
	_, _ = io.WriteString(ptyIn, "stty size\nexit 0\n")
	must(t, ptySess.Wait())
	_ = ptySess.Close()
	testutil.Check(t, err == nil && string(muxOut) == "multiplexed-ok" && strings.Contains(ptyOut.String(), "40 120"), ptyOut.String())

	// SFTP subsystem + bogus subsystem rejection.
	badSubCh, badSubReqs, err := client.OpenChannel("session", nil)
	must(t, err)
	go ssh.DiscardRequests(badSubReqs)
	subBad, err := badSubCh.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"bogus"}))
	_ = badSubCh.Close()
	sftpCh, sftpReqs, err2 := client.OpenChannel("session", nil)
	must(t, err2)
	go ssh.DiscardRequests(sftpReqs)
	subOK, err3 := sftpCh.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"sftp"}))
	_, _ = sftpCh.Write([]byte{0, 0, 0, 5, 1, 0, 0, 0, 3})
	var hdr [9]byte
	_, err4 := io.ReadFull(sftpCh, hdr[:])
	_ = sftpCh.Close()
	testutil.Check(t, err == nil && !subBad && err3 == nil && subOK && err4 == nil && binary.BigEndian.Uint32(hdr[:4]) >= 5 && hdr[4] == 2 && binary.BigEndian.Uint32(hdr[5:9]) == 3, "sftp")

	// Direct-tcpip loopback forwarding + 4 MiB flow control + non-loopback rejection.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	defer ln.Close()
	go func() {
		for c, e := ln.Accept(); e == nil; c, e = ln.Accept() {
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()
	for _, payload := range [][]byte{[]byte("ping-gateway"), bytes.Repeat([]byte("0123456789abcdef"), (4<<20)/16+13)} {
		fwd, err := client.Dial("tcp", ln.Addr().String())
		must(t, err)
		wDone := make(chan error, 1)
		go func() {
			_, wErr := fwd.Write(payload)
			if cw, ok := fwd.(interface{ CloseWrite() error }); ok {
				_ = cw.CloseWrite()
			}
			wDone <- wErr
		}()
		got, err := io.ReadAll(fwd)
		_ = fwd.Close()
		testutil.Check(t, err == nil && <-wDone == nil && bytes.Equal(got, payload), len(payload))
	}
	for _, blocked := range []string{"192.0.2.1:80", "example.com:443"} {
		if c, err := client.Dial("tcp", blocked); err == nil {
			_ = c.Close()
			t.Fatalf("non-loopback %s admitted", blocked)
		}
	}

	// no-more-sessions, env allowlist, backend revocation.
	okNMS, _, err := client.SendRequest("no-more-sessions@openssh.com", true, nil)
	_, extraErr := client.NewSession()
	testutil.Check(t, err == nil && okNMS && extraErr != nil && observedMuxFrames.Load() > 0, "no-more-sessions")
	for _, tc := range []struct {
		k, v string
		ok   bool
	}{
		{"LANG", "en_US.UTF-8", true}, {"COLORTERM", "truecolor", true}, {"VSCODE_IPC_HOOK_CLI", "/tmp/ipc", true},
		{"LD_PRELOAD", "/tmp/evil.so", false}, {"DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib", false},
		{"KABIRO_TOKEN", "secret", false}, {"OPENCODE_PASSWORD", "secret", false}, {"PATH", "/tmp/bin", false}, {"BASH_ENV", "/tmp/pwn.sh", false},
	} {
		testutil.Check(t, procutil.AllowedClientEnv(tc.k, tc.v) == tc.ok, tc.k)
	}
	if ws := activeWS.Load(); ws != nil {
		_ = ws.Close()
	}
	waitDone := make(chan struct{})
	go func() { _ = client.Wait(); close(waitDone) }()
	testutil.AwaitSig(t, waitDone, 5*time.Second, "revocation disconnect")

	// Concurrency limits.
	defaultGW, err := New(Config{ListenAddr: "127.0.0.1:0", AuthorizeURL: "http://127.0.0.1:1/authorize", Secret: "s", HostKeySeed: []byte("seed")})
	must(t, err)
	testutil.Check(t, authRequestTimeout == 120*time.Second && sshHandshakeTimeout == 135*time.Second && maxConcurrentHandshakes == 64 && maxActiveConnections == 256 && defaultGW.maxActive == 256 && cap(defaultGW.handshakeSem) == 64, "defaults")
	for _, tc := range [][2]int{{2, 10}, {10, 2}} {
		lgw, err := New(Config{ListenAddr: "127.0.0.1:0", AuthorizeURL: "http://127.0.0.1:1/authorize", Secret: "s", HostKeySeed: []byte("seed"), MaxConcurrentHandshakes: tc[0], MaxActiveConnections: tc[1]})
		must(t, err)
		la, err := lgw.Start(t.Context())
		must(t, err)
		var held []net.Conn
		for range 2 {
			c, err := net.DialTimeout("tcp", la.String(), 2*time.Second)
			must(t, err)
			held = append(held, c)
			b, err := readSSHBanner(c, 2*time.Second)
			testutil.Check(t, err == nil && strings.HasPrefix(b, "SSH-2.0-KabiroGateway"), b)
		}
		ex, err := net.DialTimeout("tcp", la.String(), 2*time.Second)
		must(t, err)
		b, rErr := readSSHBanner(ex, 2*time.Second)
		_ = ex.Close()
		testutil.Check(t, rErr != nil && !strings.HasPrefix(b, "SSH-2.0-KabiroGateway"), tc)
		_ = held[0].Close()
		testutil.WaitUntil(t, 2*time.Second, 10*time.Millisecond, func() bool { lgw.mu.Lock(); defer lgw.mu.Unlock(); return len(lgw.conns) < 2 }, "slot release")
		rep, err := net.DialTimeout("tcp", la.String(), 2*time.Second)
		must(t, err)
		b, err = readSSHBanner(rep, 2*time.Second)
		_ = rep.Close()
		_ = held[1].Close()
		_ = lgw.Close()
		testutil.Check(t, err == nil && strings.HasPrefix(b, "SSH-2.0-KabiroGateway"), b)
	}
}
