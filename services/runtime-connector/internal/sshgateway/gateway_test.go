package sshgateway

import (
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

func generateTestClientKey(t *testing.T) (ssh.Signer, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	return signer, ssh.FingerprintSHA256(signer.PublicKey())
}

func TestHostSignerFromSeedIsDeterministic(t *testing.T) {
	s1, err := HostSignerFromSeed([]byte("stable-installation-seed"))
	if err != nil {
		t.Fatal(err)
	}
	s2, err := HostSignerFromSeed([]byte("stable-installation-seed"))
	if err != nil {
		t.Fatal(err)
	}
	if ssh.FingerprintSHA256(s1.PublicKey()) != ssh.FingerprintSHA256(s2.PublicKey()) {
		t.Fatal("expected deterministic host key fingerprint from same seed")
	}
}

func TestGatewayEndToEndPublicKeyAuthExecPTYForwardAndRevocation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	workspace := t.TempDir()
	allowedSigner, allowedFP := generateTestClientKey(t)
	blockedSigner, _ := generateTestClientKey(t)
	const secret = "test-gateway-secret"
	const expectedUser = "ws-12345678-9abc-4def-8012-3456789abcde"
	const issuedToken = "one-time-stream-token"

	// Wire a real sshserver.Manager behind a local WebSocket endpoint just like RuntimeHub.
	var wsMu sync.Mutex
	var wsWriteMu sync.Mutex
	var activeWS *websocket.Conn
	var manager *sshserver.Manager
	var err error
	manager, err = sshserver.NewManager(ctx, protocol.Assignment{WorkspaceFolder: workspace}, func(msg protocol.Message) error {
		wsMu.Lock()
		ws := activeWS
		wsMu.Unlock()
		if ws == nil {
			return nil
		}
		switch msg.Type {
		case "websocket-message":
			data, decErr := base64.StdEncoding.DecodeString(msg.Data)
			if decErr != nil {
				return decErr
			}
			wsWriteMu.Lock()
			defer wsWriteMu.Unlock()
			return ws.WriteMessage(websocket.BinaryMessage, data)
		case "stream-close", "websocket-close":
			wsWriteMu.Lock()
			defer wsWriteMu.Unlock()
			return ws.Close()
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	var backendServer *httptest.Server
	mux.HandleFunc("/internal/ssh-gateway/authorize", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var req authorizeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		if req.Username != expectedUser || req.Fingerprint != allowedFP {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		wsURL := "ws" + strings.TrimPrefix(backendServer.URL, "http") + "/internal/ssh-gateway/stream"
		_ = json.NewEncoder(w).Encode(authorizeResponse{
			StreamToken: issuedToken,
			StreamURL:   wsURL,
		})
	})
	mux.HandleFunc("/internal/ssh-gateway/stream", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret || r.Header.Get(StreamTokenHeader) != issuedToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		ws, upgErr := upgrader.Upgrade(w, r, nil)
		if upgErr != nil {
			return
		}
		wsMu.Lock()
		activeWS = ws
		wsMu.Unlock()
		streamID := "gateway-stream-1"
		manager.Attach(protocol.Message{Type: "websocket-open", StreamID: streamID, Channel: "ssh"})
		defer func() {
			manager.Detach(streamID)
			wsMu.Lock()
			if activeWS == ws {
				activeWS = nil
			}
			wsMu.Unlock()
			_ = ws.Close()
		}()
		for {
			msgType, data, readErr := ws.ReadMessage()
			if readErr != nil {
				return
			}
			if msgType != websocket.BinaryMessage {
				continue
			}
			_, _ = manager.Write(protocol.Message{
				Type:        "stream-data",
				StreamID:    streamID,
				MessageType: websocket.BinaryMessage,
				Data:        base64.StdEncoding.EncodeToString(data),
			})
		}
	})
	backendServer = httptest.NewServer(mux)
	defer backendServer.Close()

	gw, err := New(Config{
		ListenAddr:   "127.0.0.1:0",
		AuthorizeURL: backendServer.URL + "/internal/ssh-gateway/authorize",
		Secret:       secret,
		HostKeySeed:  []byte("test-seed"),
	})
	if err != nil {
		t.Fatal(err)
	}
	addr, err := gw.Start(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer gw.Close()

	// 1. Unregistered public key is rejected cleanly.
	_, err = ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{
		User:            expectedUser,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(blockedSigner)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	if err == nil {
		t.Fatal("expected unregistered SSH public key to be rejected")
	}

	// 2. Registered key connects and verifies deterministic host key fingerprint.
	var seenHostFP string
	client, err := ssh.Dial("tcp", addr.String(), &ssh.ClientConfig{
		User: expectedUser,
		Auth: []ssh.AuthMethod{ssh.PublicKeys(allowedSigner)},
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			seenHostFP = ssh.FingerprintSHA256(key)
			return nil
		},
		Timeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("authorized ssh.Dial failed: %v", err)
	}
	defer client.Close()
	if seenHostFP != gw.HostKeyFingerprint() {
		t.Fatalf("host key mismatch: got %s want %s", seenHostFP, gw.HostKeyFingerprint())
	}

	// 3. Exec with stdin, stdout, stderr, and non-zero exit code.
	sess, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	sess.Stdin = strings.NewReader("hello-from-stdin")
	var stdout, stderr bytes.Buffer
	sess.Stdout = &stdout
	sess.Stderr = &stderr
	execErr := sess.Run("cat; echo err-line >&2; exit 9")
	_ = sess.Close()
	exitErr, ok := execErr.(*ssh.ExitError)
	if !ok || exitErr.ExitStatus() != 9 {
		t.Fatalf("expected exit 9, got %v", execErr)
	}
	if stdout.String() != "hello-from-stdin" || strings.TrimSpace(stderr.String()) != "err-line" {
		t.Fatalf("unexpected stdout=%q stderr=%q", stdout.String(), stderr.String())
	}

	// 4. PTY shell with live window-change resize.
	ptySess, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	if err := ptySess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}); err != nil {
		t.Fatal(err)
	}
	ptyIn, err := ptySess.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	var ptyOut lockedBuffer
	ptySess.Stdout = &ptyOut
	if err := ptySess.Shell(); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(ptyIn, "echo READY\n")
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(ptyOut.String(), "READY") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if err := ptySess.WindowChange(40, 120); err != nil {
		t.Fatalf("WindowChange failed: %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	_, _ = io.WriteString(ptyIn, "stty size\nexit 0\n")
	if err := ptySess.Wait(); err != nil {
		t.Fatalf("pty wait failed: %v", err)
	}
	_ = ptySess.Close()
	if !strings.Contains(ptyOut.String(), "40 120") {
		t.Fatalf("expected resized PTY '40 120', got %q", ptyOut.String())
	}

	// 5. Loopback direct-tcpip forwarding works; non-loopback is rejected.
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		conn, acceptErr := echoLn.Accept()
		if acceptErr != nil {
			return
		}
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
	}()
	fwdConn, err := client.Dial("tcp", echoLn.Addr().String())
	if err != nil {
		t.Fatalf("loopback forward failed: %v", err)
	}
	_, _ = fwdConn.Write([]byte("ping-gateway"))
	if cw, ok := fwdConn.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
	reply, _ := io.ReadAll(fwdConn)
	_ = fwdConn.Close()
	if string(reply) != "ping-gateway" {
		t.Fatalf("unexpected loopback forward reply: %q", string(reply))
	}
	if blockedConn, blockedErr := client.Dial("tcp", "192.0.2.1:80"); blockedErr == nil {
		_ = blockedConn.Close()
		t.Fatal("expected non-loopback direct-tcpip to be rejected")
	}

	// 6. Backend stream revocation closes the client SSH session immediately.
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
