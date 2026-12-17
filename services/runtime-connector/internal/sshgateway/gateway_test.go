package sshgateway

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/sshserver"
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

func TestHostSignerFromSeedIsDeterministic(t *testing.T) {
	s1, err := HostSignerFromSeed([]byte("stable-installation-seed"))
	must(t, err)
	s2, err := HostSignerFromSeed([]byte("stable-installation-seed"))
	must(t, err)
	testutil.Check(t, ssh.FingerprintSHA256(s1.PublicKey()) == ssh.FingerprintSHA256(s2.PublicKey()), "expected deterministic host key fingerprint from same seed")
}

func TestGatewayEndToEndPublicKeyAuthExecPTYForwardAndRevocation(t *testing.T) {
	ctx := t.Context()
	allowedSigner, allowedFP := generateTestClientKey(t)
	blockedSigner, _ := generateTestClientKey(t)
	const secret, expectedUser, issuedToken = "test-gateway-secret", "ws-12345678-9abc-4def-8012-3456789abcde", "one-time-stream-token"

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
	mgr, err := sshserver.NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(msg protocol.Message) error {
		if msg.Type == "stream-close" || msg.Type == "websocket-close" {
			return withWS(func(ws *websocket.Conn) error { return ws.Close() })
		}
		return nil
	}, func(_, _ byte, _ string, payload []byte) error {
		return withWS(func(ws *websocket.Conn) error { return ws.WriteMessage(websocket.BinaryMessage, payload) })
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
		json.NewEncoder(w).Encode(authorizeResponse{StreamToken: issuedToken, StreamURL: testutil.WSURL(backend) + "/internal/ssh-gateway/stream"})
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
		defer func() {
			mgr.Detach(streamID)
			activeWS.CompareAndSwap(ws, nil)
			_ = ws.Close()
		}()
		for {
			mt, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if mt == websocket.BinaryMessage {
				_, _ = mgr.Write(protocol.Message{Type: "stream-data", StreamID: streamID, MessageType: websocket.BinaryMessage, RawData: data})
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
	testutil.Check(t, blockedErr != nil, "expected unregistered SSH public key to be rejected")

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
	testutil.Checkf(t, seenHostFP == gw.HostKeyFingerprint(), "host key mismatch: got %s want %s", seenHostFP, gw.HostKeyFingerprint())
	ok, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
	must(t, err)
	testutil.Check(t, ok, "expected keepalive global request through gateway to succeed")

	sess, err := client.NewSession()
	must(t, err)
	sess.Stdin = strings.NewReader("hello-from-stdin")
	var stdout, stderr bytes.Buffer
	sess.Stdout, sess.Stderr = &stdout, &stderr
	execErr := sess.Run("cat; echo err-line >&2; exit 9")
	_ = sess.Close()
	exitErr, isExit := execErr.(*ssh.ExitError)
	testutil.Checkf(t, isExit && exitErr.ExitStatus() == 9 && stdout.String() == "hello-from-stdin" && strings.TrimSpace(stderr.String()) == "err-line", "unexpected exec result: err=%v stdout=%q stderr=%q", execErr, stdout.String(), stderr.String())

	ptySess, err := client.NewSession()
	must(t, err)
	must(t, ptySess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	ptyIn, err := ptySess.StdinPipe()
	must(t, err)
	var ptyOut lockedBuffer
	ptySess.Stdout = &ptyOut
	must(t, ptySess.Shell())
	io.WriteString(ptyIn, "echo READY\n")
	testutil.WaitUntil(t, 5*time.Second, 20*time.Millisecond, func() bool { return strings.Contains(ptyOut.String(), "READY") }, "PTY shell did not become ready")
	must(t, ptySess.WindowChange(40, 120))
	time.Sleep(50 * time.Millisecond)
	io.WriteString(ptyIn, "stty size\nexit 0\n")
	must(t, ptySess.Wait())
	_ = ptySess.Close()
	testutil.Checkf(t, strings.Contains(ptyOut.String(), "40 120"), "expected resized PTY '40 120', got %q", ptyOut.String())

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
	testutil.Checkf(t, string(reply) == "ping-gateway", "unexpected loopback forward reply: %q", string(reply))
	if c, err := client.Dial("tcp", "192.0.2.1:80"); err == nil {
		_ = c.Close()
		t.Fatal("expected non-loopback direct-tcpip to be rejected")
	}

	if ws := activeWS.Load(); ws != nil {
		_ = ws.Close()
	}
	waitDone := make(chan struct{})
	go func() { _ = client.Wait(); close(waitDone) }()
	testutil.AwaitSig(t, waitDone, 5*time.Second, "SSH client did not disconnect after backend revocation")
}

func readSSHBanner(conn net.Conn, timeout time.Duration) (string, error) {
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	line, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.SetReadDeadline(time.Time{})
	return line, err
}

func TestGatewayConcurrencyLimits(t *testing.T) {
	testutil.Checkf(t, authRequestTimeout == 120*time.Second && sshHandshakeTimeout == 135*time.Second && maxConcurrentHandshakes == 64 && maxActiveConnections == 256,
		"unexpected default gateway limits: auth=%v handshake=%v handshakes=%d active=%d", authRequestTimeout, sshHandshakeTimeout, maxConcurrentHandshakes, maxActiveConnections)
	defaultGW, err := New(Config{
		ListenAddr:   "127.0.0.1:0",
		AuthorizeURL: "http://127.0.0.1:1/authorize",
		Secret:       "limit-test-secret",
		HostKeySeed:  []byte("limit-test-seed"),
	})
	must(t, err)
	testutil.Checkf(t, defaultGW.maxActive == 256 && cap(defaultGW.handshakeSem) == 64, "unexpected default gateway config: maxActive=%d handshakes=%d", defaultGW.maxActive, cap(defaultGW.handshakeSem))

	for _, tc := range []struct {
		name          string
		maxHandshakes int
		maxActive     int
	}{
		{"handshake semaphore cap", 2, 10},
		{"total active connections cap", 10, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gw, err := New(Config{
				ListenAddr:              "127.0.0.1:0",
				AuthorizeURL:            "http://127.0.0.1:1/authorize",
				Secret:                  "limit-test-secret",
				HostKeySeed:             []byte("limit-test-seed"),
				MaxConcurrentHandshakes: tc.maxHandshakes,
				MaxActiveConnections:    tc.maxActive,
			})
			must(t, err)
			addr, err := gw.Start(t.Context())
			must(t, err)
			defer gw.Close()

			held := make([]net.Conn, 0, 2)
			defer func() {
				for _, c := range held {
					_ = c.Close()
				}
			}()

			for i := range 2 {
				c, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
				must(t, err)
				held = append(held, c)
				banner, err := readSSHBanner(c, 2*time.Second)
				must(t, err)
				testutil.Checkf(t, strings.HasPrefix(banner, "SSH-2.0-KabiroGateway"), "connection %d expected gateway banner, got %q", i, banner)
			}

			excess, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
			must(t, err)
			banner, readErr := readSSHBanner(excess, 2*time.Second)
			_ = excess.Close()
			testutil.Checkf(t, readErr != nil && !strings.HasPrefix(banner, "SSH-2.0-KabiroGateway"), "expected 3rd connection to be rejected by %s, got banner=%q err=%v", tc.name, banner, readErr)

			_ = held[0].Close()
			held = held[1:]
			testutil.WaitUntil(t, 2*time.Second, 10*time.Millisecond, func() bool {
				gw.mu.Lock()
				defer gw.mu.Unlock()
				return len(gw.conns) < 2
			}, "released connection slot did not clear")

			replacement, err := net.DialTimeout("tcp", addr.String(), 2*time.Second)
			must(t, err)
			defer replacement.Close()
			banner, err = readSSHBanner(replacement, 2*time.Second)
			must(t, err)
			testutil.Checkf(t, strings.HasPrefix(banner, "SSH-2.0-KabiroGateway"), "expected replacement connection after slot release to receive banner, got %q", banner)
		})
	}
}
