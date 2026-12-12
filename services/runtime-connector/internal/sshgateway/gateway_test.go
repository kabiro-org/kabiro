package sshgateway

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/sshserver"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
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
func (b *lockedBuffer) String() string { b.mu.Lock(); defer b.mu.Unlock(); return b.buf.String() }

func generateTestClientKey(t *testing.T) (ssh.Signer, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	signer, err := ssh.NewSignerFromKey(priv)
	must(t, err)
	return signer, ssh.FingerprintSHA256(signer.PublicKey())
}

func TestHostSignerFromSeedIsDeterministic(t *testing.T) {
	s1, err := HostSignerFromSeed([]byte("stable-installation-seed"))
	must(t, err)
	s2, err := HostSignerFromSeed([]byte("stable-installation-seed"))
	must(t, err)
	if ssh.FingerprintSHA256(s1.PublicKey()) != ssh.FingerprintSHA256(s2.PublicKey()) {
		t.Fatal("expected deterministic host key fingerprint from same seed")
	}
}

func TestGatewayEndToEndPublicKeyAuthExecPTYForwardAndRevocation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	allowedSigner, allowedFP := generateTestClientKey(t)
	blockedSigner, _ := generateTestClientKey(t)
	const secret, expectedUser, issuedToken = "test-gateway-secret", "ws-12345678-9abc-4def-8012-3456789abcde", "one-time-stream-token"

	var wsMu, wsWriteMu sync.Mutex
	var activeWS *websocket.Conn
	mgr, err := sshserver.NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(msg protocol.Message) error {
		wsMu.Lock()
		ws := activeWS
		wsMu.Unlock()
		if ws == nil {
			return nil
		}
		wsWriteMu.Lock()
		defer wsWriteMu.Unlock()
		switch msg.Type {
		case "websocket-message":
			data, err := base64.StdEncoding.DecodeString(msg.Data)
			if err != nil {
				return err
			}
			return ws.WriteMessage(websocket.BinaryMessage, data)
		case "stream-close", "websocket-close":
			return ws.Close()
		}
		return nil
	})
	must(t, err)

	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	var backend *httptest.Server
	mux.HandleFunc("/internal/ssh-gateway/authorize", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req authorizeRequest
		if json.NewDecoder(r.Body).Decode(&req) != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		if req.Username != expectedUser || req.Fingerprint != allowedFP {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		json.NewEncoder(w).Encode(authorizeResponse{StreamToken: issuedToken, StreamURL: "ws" + strings.TrimPrefix(backend.URL, "http") + "/internal/ssh-gateway/stream"})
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
		wsMu.Lock()
		activeWS = ws
		wsMu.Unlock()
		const streamID = "gateway-stream-1"
		mgr.Attach(protocol.Message{Type: "websocket-open", StreamID: streamID, Channel: "ssh"})
		defer func() {
			mgr.Detach(streamID)
			wsMu.Lock()
			if activeWS == ws {
				activeWS = nil
			}
			wsMu.Unlock()
			_ = ws.Close()
		}()
		for {
			mt, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if mt == websocket.BinaryMessage {
				_, _ = mgr.Write(protocol.Message{Type: "stream-data", StreamID: streamID, MessageType: websocket.BinaryMessage, Data: base64.StdEncoding.EncodeToString(data)})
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

	if _, err := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(blockedSigner)}, HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second}); err == nil {
		t.Fatal("expected unregistered SSH public key to be rejected")
	}

	var seenHostFP string
	client, err := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{
		User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(allowedSigner)}, Timeout: 5 * time.Second,
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error { seenHostFP = ssh.FingerprintSHA256(key); return nil },
	})
	must(t, err)
	defer client.Close()
	if seenHostFP != gw.HostKeyFingerprint() {
		t.Fatalf("host key mismatch: got %s want %s", seenHostFP, gw.HostKeyFingerprint())
	}

	sess, err := client.NewSession()
	must(t, err)
	sess.Stdin = strings.NewReader("hello-from-stdin")
	var stdout, stderr bytes.Buffer
	sess.Stdout, sess.Stderr = &stdout, &stderr
	execErr := sess.Run("cat; echo err-line >&2; exit 9")
	_ = sess.Close()
	if exitErr, ok := execErr.(*ssh.ExitError); !ok || exitErr.ExitStatus() != 9 || stdout.String() != "hello-from-stdin" || strings.TrimSpace(stderr.String()) != "err-line" {
		t.Fatalf("unexpected exec result: err=%v stdout=%q stderr=%q", execErr, stdout.String(), stderr.String())
	}

	ptySess, err := client.NewSession()
	must(t, err)
	must(t, ptySess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	ptyIn, err := ptySess.StdinPipe()
	must(t, err)
	var ptyOut lockedBuffer
	ptySess.Stdout = &ptyOut
	must(t, ptySess.Shell())
	io.WriteString(ptyIn, "echo READY\n")
	for d := time.Now().Add(5 * time.Second); !strings.Contains(ptyOut.String(), "READY") && time.Now().Before(d); {
		time.Sleep(20 * time.Millisecond)
	}
	must(t, ptySess.WindowChange(40, 120))
	time.Sleep(50 * time.Millisecond)
	io.WriteString(ptyIn, "stty size\nexit 0\n")
	must(t, ptySess.Wait())
	_ = ptySess.Close()
	if !strings.Contains(ptyOut.String(), "40 120") {
		t.Fatalf("expected resized PTY '40 120', got %q", ptyOut.String())
	}

	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	defer echoLn.Close()
	go func() {
		if c, err := echoLn.Accept(); err == nil {
			defer c.Close()
			io.Copy(c, c)
		}
	}()
	fwd, err := client.Dial("tcp", echoLn.Addr().String())
	must(t, err)
	fwd.Write([]byte("ping-gateway"))
	if cw, ok := fwd.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
	reply, _ := io.ReadAll(fwd)
	_ = fwd.Close()
	if string(reply) != "ping-gateway" {
		t.Fatalf("unexpected loopback forward reply: %q", string(reply))
	}
	if c, err := client.Dial("tcp", "192.0.2.1:80"); err == nil {
		_ = c.Close()
		t.Fatal("expected non-loopback direct-tcpip to be rejected")
	}

	wsMu.Lock()
	ws := activeWS
	wsMu.Unlock()
	if ws != nil {
		_ = ws.Close()
	}
	waitDone := make(chan error, 1)
	go func() { waitDone <- client.Wait() }()
	select {
	case <-waitDone:
	case <-time.After(5 * time.Second):
		t.Fatal("SSH client did not disconnect after backend revocation")
	}
}

func readSSHBanner(conn net.Conn, timeout time.Duration) (string, error) {
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	line, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.SetReadDeadline(time.Time{})
	return line, err
}

func TestGatewayConcurrencyAndPerIPLimits(t *testing.T) {
	if authRequestTimeout != 120*time.Second {
		t.Fatalf("expected authRequestTimeout=120s, got %v", authRequestTimeout)
	}
	if sshHandshakeTimeout != 135*time.Second {
		t.Fatalf("expected sshHandshakeTimeout=135s, got %v", sshHandshakeTimeout)
	}
	if maxConcurrentHandshakes != 64 || maxActiveConnections != 256 {
		t.Fatalf("unexpected default gateway limits: handshakes=%d active=%d",
			maxConcurrentHandshakes, maxActiveConnections)
	}
	defaultGW, err := New(Config{
		ListenAddr:   "127.0.0.1:0",
		AuthorizeURL: "http://127.0.0.1:1/authorize",
		Secret:       "limit-test-secret",
		HostKeySeed:  []byte("limit-test-seed"),
	})
	must(t, err)
	if defaultGW.maxPerIP != 0 || defaultGW.maxActive != 256 || cap(defaultGW.handshakeSem) != 64 {
		t.Fatalf("unexpected default gateway config: maxPerIP=%d maxActive=%d handshakes=%d",
			defaultGW.maxPerIP, defaultGW.maxActive, cap(defaultGW.handshakeSem))
	}

	t.Run("default disables per-IP cap beyond 16 connections", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		addr, err := defaultGW.Start(ctx)
		must(t, err)
		defer defaultGW.Close()
		held := make([]net.Conn, 0, 18)
		defer func() {
			for _, c := range held {
				_ = c.Close()
			}
		}()
		for i := range 18 {
			c, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
			must(t, err)
			held = append(held, c)
			banner, err := readSSHBanner(c, 2*time.Second)
			must(t, err)
			if !strings.HasPrefix(banner, "SSH-2.0-KabiroGateway") {
				t.Fatalf("connection %d expected gateway banner, got %q", i, banner)
			}
		}
	})

	cases := []struct {
		name           string
		maxHandshakes  int
		maxActive      int
		maxPerIP       int
	}{
		{name: "per-IP cap", maxHandshakes: 10, maxActive: 10, maxPerIP: 2},
		{name: "handshake semaphore cap", maxHandshakes: 2, maxActive: 10, maxPerIP: 10},
		{name: "total active connections cap", maxHandshakes: 10, maxActive: 2, maxPerIP: 10},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()

			gw, err := New(Config{
				ListenAddr:              "127.0.0.1:0",
				AuthorizeURL:            "http://127.0.0.1:1/authorize",
				Secret:                  "limit-test-secret",
				HostKeySeed:             []byte("limit-test-seed"),
				MaxConcurrentHandshakes: tc.maxHandshakes,
				MaxActiveConnections:    tc.maxActive,
				MaxConnectionsPerIP:     tc.maxPerIP,
			})
			must(t, err)
			addr, err := gw.Start(ctx)
			must(t, err)
			defer gw.Close()

			held := make([]net.Conn, 0, 2)
			defer func() {
				for _, c := range held {
					_ = c.Close()
				}
			}()

			for i := 0; i < 2; i++ {
				c, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
				must(t, err)
				held = append(held, c)
				banner, err := readSSHBanner(c, 2*time.Second)
				must(t, err)
				if !strings.HasPrefix(banner, "SSH-2.0-KabiroGateway") {
					t.Fatalf("connection %d expected gateway banner, got %q", i, banner)
				}
			}

			excess, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
			must(t, err)
			banner, readErr := readSSHBanner(excess, 2*time.Second)
			_ = excess.Close()
			if readErr == nil || strings.HasPrefix(banner, "SSH-2.0-KabiroGateway") {
				t.Fatalf("expected 3rd connection to be rejected by %s, got banner=%q err=%v", tc.name, banner, readErr)
			}

			_ = held[0].Close()
			held = held[1:]
			deadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(deadline) {
				gw.mu.Lock()
				active := len(gw.conns)
				gw.mu.Unlock()
				if active < 2 {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}

			replacement, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
			must(t, err)
			defer replacement.Close()
			banner, err = readSSHBanner(replacement, 2*time.Second)
			must(t, err)
			if !strings.HasPrefix(banner, "SSH-2.0-KabiroGateway") {
				t.Fatalf("expected replacement connection after slot release to receive banner, got %q", banner)
			}
		})
	}
}
