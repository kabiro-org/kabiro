package sshgateway

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/connector"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

type probeOnlySigner struct{ pub ssh.PublicKey }

func (p probeOnlySigner) PublicKey() ssh.PublicKey { return p.pub }
func (p probeOnlySigner) Sign(io.Reader, []byte) (*ssh.Signature, error) {
	return nil, errors.New("no private key")
}

func genClientKey(t *testing.T) (ssh.Signer, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	testutil.Must(t, err)
	s, err := ssh.NewSignerFromKey(priv)
	testutil.Must(t, err)
	return s, ssh.FingerprintSHA256(s.PublicKey())
}

func TestGatewayPerIPHandshakeLimit(t *testing.T) {
	gw, err := New(Config{ListenAddress: "127.0.0.1:0", AuthorizeURL: "http://127.0.0.1/authorize", StreamURL: "ws://127.0.0.1", Secret: "secret", HostKeySeed: "seed"})
	testutil.Must(t, err)
	go func() { _ = gw.Serve(t.Context()) }()
	defer gw.Close()
	for range maxHandshakesPerIP {
		conn, err := net.DialTimeout("tcp", gw.Addr().String(), time.Second)
		testutil.Must(t, err)
		defer conn.Close()
		testutil.Must(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
		buf := make([]byte, 128)
		n, err := conn.Read(buf)
		testutil.Check(t, err == nil && strings.HasPrefix(string(buf[:n]), "SSH-"), err)
	}
	conn, err := net.DialTimeout("tcp", gw.Addr().String(), time.Second)
	testutil.Must(t, err)
	defer conn.Close()
	testutil.Must(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
	_, err = conn.Read(make([]byte, 128))
	testutil.Check(t, errors.Is(err, io.EOF), err)
}

func TestGatewaySingleSSHEndToEndExecPTYAndDirectTCPIP(t *testing.T) {
	s1, e1 := DeriveHostSigner("seed")
	s2, e2 := DeriveHostSigner("seed")
	testutil.Check(t, e1 == nil && e2 == nil && ssh.FingerprintSHA256(s1.PublicKey()) == ssh.FingerprintSHA256(s2.PublicKey()), "seed")

	ctx, workspace := t.Context(), t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(workspace, "hello.txt"), []byte("kabiro-workspace"), 0o600))
	allowedSigner, allowedFP := genClientKey(t)
	blockedSigner, _ := genClientKey(t)
	const secret, expectedUser, issuedToken, actorToken = "sec", "ws-12345678-9abc-4def-8012-3456789abcde", "tok", "actor-tok"

	a := testutil.ValidAssignment()
	a.WorkspaceFolder = workspace
	a.Interactive = true
	a.Channels = nil
	actorHandler, closeActor := connector.NewActorHandler(ctx, a, actorToken)
	defer closeActor()

	var verifyOnlyCount, verifiedCount int
	mux := http.NewServeMux()
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret {
			http.Error(w, "bad secret", http.StatusForbidden)
			return
		}
		var req authorizeRequest
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.Username != expectedUser || req.Fingerprint != allowedFP {
			http.Error(w, "denied", http.StatusForbidden)
			return
		}
		if req.VerifyOnly {
			verifyOnlyCount++
			_ = json.NewEncoder(w).Encode(authorizeResponse{})
			return
		}
		verifiedCount++
		_ = json.NewEncoder(w).Encode(authorizeResponse{WorkspaceID: "ws-1", StreamToken: issuedToken})
	})
	mux.HandleFunc("/exec", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret || r.Header.Get(StreamTokenHeader) != issuedToken {
			http.Error(w, "denied", http.StatusForbidden)
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path = "/ws/ssh/exec"
		r2.Header.Set("Authorization", "Bearer "+actorToken)
		r2.Header.Set("X-Kabiro-Attempt-ID", a.RuntimeAttemptID)
		actorHandler.ServeHTTP(w, r2)
	})
	mux.HandleFunc("/tcp", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(GatewaySecretHeader) != secret || r.Header.Get(StreamTokenHeader) != issuedToken {
			http.Error(w, "denied", http.StatusForbidden)
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path = "/ws/ssh/tcp"
		r2.Header.Set("Authorization", "Bearer "+actorToken)
		r2.Header.Set("X-Kabiro-Attempt-ID", a.RuntimeAttemptID)
		actorHandler.ServeHTTP(w, r2)
	})
	backend := httptest.NewServer(mux)
	defer backend.Close()

	gw, err := New(Config{
		ListenAddress: "127.0.0.1:0",
		AuthorizeURL:  backend.URL + "/authorize",
		StreamURL:     testutil.WSURL(backend),
		Secret:        secret,
		HostKeySeed:   "seed",
	})
	testutil.Must(t, err)
	go func() { _ = gw.Serve(ctx) }()
	defer gw.Close()

	// Rejected key fails handshake.
	_, err = ssh.Dial("tcp", gw.Addr().String(), &ssh.ClientConfig{
		User:            expectedUser,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(blockedSigner)},
		HostKeyCallback: ssh.FixedHostKey(s1.PublicKey()),
		Timeout:         3 * time.Second,
	})
	testutil.Check(t, err != nil, "blocked key should fail")

	// Unsigned public-key probe (no valid private-key signature) must NOT invoke full compute authorization.
	probeOnly := probeOnlySigner{pub: allowedSigner.PublicKey()}
	_, probeErr := ssh.Dial("tcp", gw.Addr().String(), &ssh.ClientConfig{
		User:            expectedUser,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(probeOnly)},
		HostKeyCallback: ssh.FixedHostKey(s1.PublicKey()),
		Timeout:         3 * time.Second,
	})
	testutil.Check(t, probeErr != nil, "unsigned probe must fail auth")
	testutil.Check(t, verifyOnlyCount > 0 && verifiedCount == 0, verifyOnlyCount, verifiedCount)

	// Allowed key connects once (Single-SSH termination).
	client, err := ssh.Dial("tcp", gw.Addr().String(), &ssh.ClientConfig{
		User:            expectedUser,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(allowedSigner)},
		HostKeyCallback: ssh.FixedHostKey(s1.PublicKey()),
		Timeout:         5 * time.Second,
	})
	testutil.Must(t, err)
	testutil.Check(t, verifiedCount == 1, verifiedCount)
	defer client.Close()

	// 1. Non-PTY exec (Remote IDE bootstrap + exit code + stderr).
	sess, err := client.NewSession()
	testutil.Must(t, err)
	for _, name := range []string{"NODE_OPTIONS", "PYTHONPATH", "HTTP_PROXY", "GIT_SSH_COMMAND", "SSL_CERT_FILE"} {
		testutil.Check(t, sess.Setenv(name, "untrusted") != nil, name)
	}
	testutil.Must(t, sess.Setenv("LANG", "C"))
	var out, errBuf bytes.Buffer
	sess.Stdout, sess.Stderr = &out, &errBuf
	testutil.Must(t, sess.Run("cat hello.txt && echo err-line >&2"))
	testutil.Check(t, out.String() == "kabiro-workspace" && strings.TrimSpace(errBuf.String()) == "err-line", out.String(), errBuf.String())

	// 2. Non-zero exit code propagation.
	sessFail, err := client.NewSession()
	testutil.Must(t, err)
	runErr := sessFail.Run("exit 7")
	var exitErr *ssh.ExitError
	testutil.Check(t, runErr != nil && errors.As(runErr, &exitErr) && exitErr.ExitStatus() == 7, runErr)

	// 3. PTY shell + window-change.
	ptySess, err := client.NewSession()
	testutil.Must(t, err)
	testutil.Must(t, ptySess.RequestPty("xterm-256color", 24, 80, ssh.TerminalModes{}))
	var ptyOut bytes.Buffer
	ptySess.Stdout = &ptyOut
	testutil.Must(t, ptySess.Run("printf pty-ok"))
	testutil.Check(t, strings.Contains(ptyOut.String(), "pty-ok"), ptyOut.String())

	// 4. direct-tcpip loopback forwarding (VS Code Remote-SSH) + non-loopback rejection.
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	testutil.Must(t, err)
	defer echoLn.Close()
	go func() {
		if c, e := echoLn.Accept(); e == nil {
			defer c.Close()
			_, _ = io.Copy(c, c)
		}
	}()
	fwd, err := client.Dial("tcp", echoLn.Addr().String())
	testutil.Must(t, err)
	_, err = fwd.Write([]byte("vscode-remote"))
	testutil.Must(t, err)
	buf := make([]byte, 13)
	_, err = io.ReadFull(fwd, buf)
	_ = fwd.Close()
	testutil.Check(t, err == nil && string(buf) == "vscode-remote", string(buf))

	_, badFwd := client.Dial("tcp", "169.254.169.254:80")
	testutil.Check(t, badFwd != nil, "non-loopback forwarding must be rejected")
	limitedClient, err := ssh.Dial("tcp", gw.Addr().String(), &ssh.ClientConfig{
		User: expectedUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(allowedSigner)}, HostKeyCallback: ssh.FixedHostKey(s1.PublicKey()), Timeout: 5 * time.Second,
	})
	testutil.Must(t, err)
	for range maxChannelsPerConn {
		channel, err := limitedClient.NewSession()
		testutil.Must(t, err)
		defer channel.Close()
	}
	_, limitErr := limitedClient.NewSession()
	testutil.Check(t, limitErr != nil, "SSH connection exceeded active channel cap")
	testutil.Must(t, limitedClient.Close())

	// Shutdown must join both copy directions of a still-open WS/SSH session.
	stalled, err := client.NewSession()
	testutil.Must(t, err)
	defer stalled.Close()
	input, err := stalled.StdinPipe()
	testutil.Must(t, err)
	defer input.Close()
	testutil.Must(t, stalled.Start("cat"))
	closed := make(chan struct{})
	go func() { _ = gw.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("Gateway.Close did not join the stalled WS/SSH session")
	}
}
