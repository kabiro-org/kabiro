package testutil

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func Must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func Check(t testing.TB, ok bool, args ...any) {
	t.Helper()
	if !ok {
		t.Fatal(args...)
	}
}

func Checkf(t testing.TB, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}

func AwaitSig(t testing.TB, ch <-chan struct{}, d time.Duration, msg string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(d):
		t.Fatal(msg)
	}
}

func AwaitErr(t testing.TB, ch <-chan error, d time.Duration, msg string) {
	t.Helper()
	select {
	case err := <-ch:
		Must(t, err)
	case <-time.After(d):
		t.Fatal(msg)
	}
}

func WaitUntil(t testing.TB, timeout, interval time.Duration, cond func() bool, msg string) {
	t.Helper()
	for deadline := time.Now().Add(timeout); ; time.Sleep(interval) {
		if cond() {
			return
		}
		Check(t, !time.Now().After(deadline), msg)
	}
}

func WaitForMessage(t testing.TB, messages <-chan protocol.Message, accept func(protocol.Message) bool) protocol.Message {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for {
		select {
		case msg := <-messages:
			if accept(msg) {
				return msg
			}
		case <-timer.C:
			t.Fatal("timed out waiting for Connector message")
		}
	}
}

type RoundTripFunc func(*http.Request) (*http.Response, error)

func (f RoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func ValidAssignment() protocol.Assignment {
	return protocol.Assignment{
		Version: protocol.AssignmentVersion, RuntimeAttemptID: "runtime-test", Generation: 1,
		WorkspaceFolder: "/workspace/outer", RepositoryURL: "file:///kabiro/source/project.bundle",
		RepositoryIdentity: "20e65e28-8bad-4c05-a063-3b629808d549", Revision: "main",
		ActorTemplatePath: ".devcontainer/devcontainer.json", ControlURL: "wss://kabiro.example.test/runtime/connect",
		Channels: []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

func WSURL(srv *httptest.Server) string { return "ws" + strings.TrimPrefix(srv.URL, "http") }

func StatusServer(t testing.TB, status int) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
	t.Cleanup(srv.Close)
	return srv
}

func StartWSServer(t testing.TB, subprotocol bool, handle func(*websocket.Conn, *http.Request)) *httptest.Server {
	t.Helper()
	up := websocket.Upgrader{}
	if subprotocol {
		up.Subprotocols = []string{protocol.ConnectorProtocol}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		handle(conn, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func DialRawWS(t testing.TB, srv *httptest.Server) *websocket.Conn {
	t.Helper()
	conn, resp, err := websocket.DefaultDialer.Dial(WSURL(srv), nil)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	Must(t, err)
	t.Cleanup(func() { conn.Close() })
	return conn
}

func CertPEM(cert *x509.Certificate) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
}

func SelfSignedCert(t testing.TB, commonName string, forServer bool) ([]byte, *ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	Must(t, err)
	cert := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: commonName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	if forServer {
		cert.KeyUsage |= x509.KeyUsageDigitalSignature
		cert.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
		cert.IPAddresses = []net.IP{net.ParseIP("127.0.0.1")}
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	Must(t, err)
	return der, key, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func StartCONNECTProxy(t testing.TB, targetAddr string, before func(w http.ResponseWriter, r *http.Request) bool) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Header.Get("Authorization") != "" {
			t.Error("proxy received origin credentials or non-CONNECT")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if before != nil && before(w, r) {
			return
		}
		upstream, err := net.Dial("tcp", targetAddr)
		if err != nil {
			t.Error(err)
			return
		}
		defer upstream.Close()
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Error("proxy ResponseWriter does not support Hijack")
			return
		}
		client, _, err := hj.Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer client.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		done := make(chan struct{})
		go func() { _, _ = io.Copy(upstream, client); close(done) }()
		_, _ = io.Copy(client, upstream)
		client.Close()
		<-done
	}))
	t.Cleanup(srv.Close)
	return srv
}

func RunTestSubprocess(t testing.TB, testName string, dropKeys, dropPrefixes []string, extraEnv ...string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^"+testName+"$")
	for _, entry := range os.Environ() {
		name := strings.SplitN(entry, "=", 2)[0]
		if strings.Contains(strings.ToLower(name), "proxy") || slices.Contains(dropKeys, name) ||
			slices.ContainsFunc(dropPrefixes, func(p string) bool { return strings.HasPrefix(name, p) }) {
			continue
		}
		cmd.Env = append(cmd.Env, entry)
	}
	cmd.Env = append(cmd.Env, extraEnv...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%s subprocess: %v\n%s", testName, err, out)
	}
}
