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

type lockedBuf struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuf) Write(p []byte) (int, error) { b.mu.Lock(); defer b.mu.Unlock(); return b.buf.Write(p) }
func (b *lockedBuf) String() string              { b.mu.Lock(); defer b.mu.Unlock(); return b.buf.String() }

func genClientKey(t *testing.T) (ssh.Signer, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	testutil.Must(t, err)
	s, err := ssh.NewSignerFromKey(priv)
	testutil.Must(t, err)
	return s, ssh.FingerprintSHA256(s.PublicKey())
}

func TestGatewayEndToEndSingleTerminationAndLimits(t *testing.T) {
	s1, e1 := HostSignerFromSeed([]byte("seed"))
	s2, e2 := HostSignerFromSeed([]byte("seed"))
	testutil.Check(t, e1 == nil && e2 == nil && ssh.FingerprintSHA256(s1.PublicKey()) == ssh.FingerprintSHA256(s2.PublicKey()), "seed")

	if _, err := exec.LookPath("sftp-server"); err != nil {
		dir := t.TempDir()
		testutil.Must(t, os.WriteFile(filepath.Join(dir, "sftp-server"), []byte("#!/bin/sh\ndd bs=9 count=1 >/dev/null 2>&1\nprintf '\\000\\000\\000\\005\\002\\000\\000\\000\\003'\n"), 0o700))
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	ctx, workspace := t.Context(), t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(workspace, "hello.txt"), []byte("kabiro-workspace"), 0o600))
	allowedSigner, allowedFP := genClientKey(t)
	blockedSigner, _ := genClientKey(t)
	const secret, expectedUser, issuedToken = "sec", "ws-12345678-9abc-4def-8012-3456789abcde", "tok"

	var activeWS atomic.Pointer[websocket.Conn]
	var wsWriteMu sync.Mutex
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
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		var req authorizeRequest
		if r.Header.Get(GatewaySecretHeader) != secret || json.NewDecoder(r.Body).Decode(&req) != nil || req.Username != expectedUser || req.Fingerprint != allowedFP {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(authorizeResponse{StreamToken: issuedToken, StreamURL: testutil.WSURL(backend) + "/stream"})
	})
	mux.HandleFunc("/stream", func(w http.ResponseWriter, r *http.Request) {
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		activeWS.Store(ws)
		mgr.Attach(protocol.Message{Type: "websocket-open", StreamID: "gw-1", Channel: "ssh"})
		defer func() { mgr.Detach("gw-1"); activeWS.CompareAndSwap(ws, nil); _ = ws.Close() }()
		for mt, data, err := ws.ReadMessage(); err == nil; mt, data, err = ws.ReadMessage() {
			if mt == websocket.BinaryMessage {
				_, _ = mgr.Write(protocol.Message{Type: "websocket-message", StreamID: "gw-1", MessageType: websocket.BinaryMessage, RawData: data})
			}
		}
	})
	backend = httptest.NewServer(mux)
	defer backend.Close()

	gw, err := New(Config{ListenAddr: "127.0.0.1:0", AuthorizeURL: backend.URL + "/authorize", Secret: secret, HostKeySeed: []byte("seed")})
	testutil.Must(t, err)
	addr, err := gw.Start(ctx)
	testutil.Must(t, err)
	defer gw.Close()

	_, blockedErr := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(blockedSigner)}, HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second})
	client, err := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(allowedSigner)}, HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second})
	testutil.Must(t, err)
	defer client.Close()
	ok1, _, _ := client.SendRequest("keepalive@openssh.com", true, nil)
	testutil.Check(t, blockedErr != nil && ok1, "auth/keepalive")

	// Exec + env filter + exit code 9.
	sess, _ := client.NewSession()
	testutil.Must(t, sess.Setenv("LANG", "en_US.UTF-8"))
	testutil.Check(t, sess.Setenv("LD_PRELOAD", "/x") != nil && procutil.AllowedClientEnv("LANG", "C"), "env")
	sess.Stdin = strings.NewReader("stdin")
	var stdout, stderr bytes.Buffer
	sess.Stdout, sess.Stderr = &stdout, &stderr
	execErr := sess.Run("cat hello.txt; echo; cat; echo err >&2; exit 9")
	_ = sess.Close()
	var exitErr *ssh.ExitError
	testutil.Check(t, errors.As(execErr, &exitErr) && exitErr.ExitStatus() == 9 && stdout.String() == "kabiro-workspace\nstdin" && strings.TrimSpace(stderr.String()) == "err", execErr)

	// PTY + resize + SFTP.
	ptySess, _ := client.NewSession()
	testutil.Must(t, ptySess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	ptyIn, _ := ptySess.StdinPipe()
	var ptyOut lockedBuf
	ptySess.Stdout = &ptyOut
	testutil.Must(t, ptySess.Shell())
	_, _ = io.WriteString(ptyIn, "printf '%s\\n' \"REA\"\"DY\"\n")
	testutil.WaitUntil(t, 5*time.Second, 20*time.Millisecond, func() bool { return strings.Contains(ptyOut.String(), "READY") }, "pty")
	testutil.Must(t, ptySess.WindowChange(40, 120))
	_, _ = io.WriteString(ptyIn, "stty size\nexit 0\n")
	testutil.Must(t, ptySess.Wait())
	_ = ptySess.Close()
	testutil.Check(t, strings.Contains(ptyOut.String(), "40 120"), ptyOut.String())

	sftpCh, sftpReqs, err := client.OpenChannel("session", nil)
	testutil.Must(t, err)
	go ssh.DiscardRequests(sftpReqs)
	subOK, _ := sftpCh.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"sftp"}))
	_, _ = sftpCh.Write([]byte{0, 0, 0, 5, 1, 0, 0, 0, 3})
	var hdr [9]byte
	_, errR := io.ReadFull(sftpCh, hdr[:])
	_ = sftpCh.Close()
	testutil.Check(t, subOK && errR == nil && hdr[4] == 2 && binary.BigEndian.Uint32(hdr[5:9]) == 3, "sftp")

	// Direct-tcpip loopback 4 MiB flow control + non-loopback rejection + revocation + connection limit.
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		for c, e := ln.Accept(); e == nil; c, e = ln.Accept() {
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()
	payload := bytes.Repeat([]byte("0123456789abcdef"), (4<<20)/16+13)
	fwd, err := client.Dial("tcp", ln.Addr().String())
	testutil.Must(t, err)
	go func() {
		_, _ = fwd.Write(payload)
		if cw, ok := fwd.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}()
	got, err := io.ReadAll(fwd)
	_ = fwd.Close()
	_, badDial := client.Dial("tcp", "192.0.2.1:80")
	okNMS, _, _ := client.SendRequest("no-more-sessions@openssh.com", true, nil)
	_, extraErr := client.NewSession()
	testutil.Check(t, err == nil && bytes.Equal(got, payload) && badDial != nil && okNMS && extraErr != nil, "tcp/nms")
	if ws := activeWS.Load(); ws != nil {
		_ = ws.Close()
	}
	waitDone := make(chan struct{})
	go func() { _ = client.Wait(); close(waitDone) }()
	testutil.AwaitSig(t, waitDone, 5*time.Second, "revocation")

	lgw, _ := New(Config{ListenAddr: "127.0.0.1:0", AuthorizeURL: "http://127.0.0.1:1/a", Secret: "s", HostKeySeed: []byte("s"), MaxConcurrentHandshakes: 1, MaxActiveConnections: 1})
	la, _ := lgw.Start(t.Context())
	c1, _ := net.DialTimeout("tcp", la.String(), 2*time.Second)
	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))
	b1, _ := bufio.NewReader(c1).ReadString('\n')
	ex, _ := net.DialTimeout("tcp", la.String(), 2*time.Second)
	_ = ex.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, exErr := bufio.NewReader(ex).ReadString('\n')
	_ = ex.Close()
	_ = c1.Close()
	_ = lgw.Close()
	testutil.Check(t, strings.HasPrefix(b1, "SSH-2.0-KabiroGateway") && exErr != nil, "limits")
}
