package control

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func validAssignment() protocol.Assignment {
	return protocol.Assignment{
		Version: protocol.AssignmentVersion, RuntimeAttemptID: "runtime-test", Generation: 1,
		WorkspaceFolder: "/workspace/outer", RemoteWorkspaceFolder: "/workspace/project",
		RepositoryURL: "file:///kabiro/source/project.bundle", RepositoryIdentity: "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision: "main", ActorTemplatePath: ".devcontainer/devcontainer.json",
		ControlURL: "wss://kabiro.example.test/runtime/connect",
		Channels:   []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

func dialWSFixture(t *testing.T, a protocol.Assignment, peerFn func(*websocket.Conn)) (context.Context, *Connection) {
	t.Helper()
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		peerFn(c)
	}))
	t.Cleanup(srv.Close)
	a.ControlURL = "ws" + strings.TrimPrefix(srv.URL, "http")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	conn, err := Dial(ctx, a, "parent", "owned-bootstrap-capability")
	must(t, err)
	t.Cleanup(func() { conn.Close() })
	return ctx, conn
}

type delayedControlCloseConnection struct {
	net.Conn
	pause            *atomic.Bool
	writes           *atomic.Int32
	started, release chan struct{}
}

func (c *delayedControlCloseConnection) Close() error {
	if c.pause.Load() {
		close(c.started)
		<-c.release
	}
	return c.Conn.Close()
}

func (c *delayedControlCloseConnection) Write(data []byte) (int, error) {
	if c.pause.Load() {
		c.writes.Add(1)
	}
	return c.Conn.Write(data)
}

func TestControlRefusesWritesAfterCloseWasAnnouncedBeforeTCPCloseFinishes(t *testing.T) {
	up := websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	started, release := make(chan struct{}), make(chan struct{})
	var pause atomic.Bool
	var writes atomic.Int32
	dialer := websocket.Dialer{
		HandshakeTimeout: time.Second,
		NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &delayedControlCloseConnection{Conn: c, pause: &pause, writes: &writes, started: started, release: release}, nil
		},
	}
	raw, _, err := dialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	must(t, err)
	conn := NewConnection(raw)
	joined := make(chan struct{})
	defer func() { close(release); <-joined }()
	pause.Store(true)
	go func() { conn.Close(); close(joined) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("original TCP close did not start")
	}
	select {
	case <-conn.Done():
	default:
		t.Fatal("fixture did not reach the announced-close boundary")
	}
	if err := conn.Write(protocol.Message{Type: "status", Phase: "failed", Error: "original producer failed"}); !errors.Is(err, net.ErrClosed) || writes.Load() != 0 {
		t.Fatalf("a closed control transport accepted another write: err=%v writes=%d", err, writes.Load())
	}
}

func TestControlAnswersHeartbeatsWhileParentBootstrapHasNotStartedReading(t *testing.T) {
	pong, peerErr := make(chan struct{}, 1), make(chan error, 1)
	a := validAssignment()
	_, conn := dialWSFixture(t, a, func(c *websocket.Conn) {
		for _, kind := range []string{"hello", "status"} {
			var msg protocol.Message
			if err := c.ReadJSON(&msg); err != nil || msg.Type != kind {
				peerErr <- fmt.Errorf("expected %s: %v", kind, err)
				return
			}
		}
		c.SetPongHandler(func(v string) error {
			if v == "bootstrap-heartbeat" {
				select {
				case pong <- struct{}{}:
				default:
				}
			}
			return nil
		})
		if err := c.WriteJSON(protocol.Message{Type: "operation-request", OperationID: "queued-during-bootstrap", Action: "git-status"}); err != nil {
			peerErr <- err
			return
		}
		if err := c.WriteControl(websocket.PingMessage, []byte("bootstrap-heartbeat"), time.Now().Add(time.Second)); err != nil {
			peerErr <- err
			return
		}
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	})
	must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent", AttemptID: a.RuntimeAttemptID, Generation: a.Generation}))
	must(t, conn.Write(protocol.Message{Type: "status", Phase: "starting"}))
	select {
	case <-pong:
	case err := <-peerErr:
		t.Fatal(err)
	case <-time.After(time.Second):
		t.Fatal("Parent bootstrap did not read and answer its transport heartbeat")
	}
	var msg protocol.Message
	if err := conn.Read(&msg); err != nil || msg.OperationID != "queued-during-bootstrap" {
		t.Fatalf("transport reading lost or reordered queued operation: %+v %v", msg, err)
	}
}

func TestControlReceiveQueueIsBoundedOrderedAndJoinedOnClose(t *testing.T) {
	for _, closeWhileFull := range []bool{false, true} {
		t.Run(map[bool]string{false: "drain in order", true: "close while full"}[closeWhileFull], func(t *testing.T) {
			const total = procutil.ControlReadQueueLimit + 24
			sent := make(chan struct{})
			ctx, conn := dialWSFixture(t, validAssignment(), func(c *websocket.Conn) {
				var hello protocol.Message
				if c.ReadJSON(&hello) != nil {
					return
				}
				for i := range total {
					if c.WriteJSON(protocol.Message{Type: "operation-request", OperationID: fmt.Sprint(i)}) != nil {
						return
					}
				}
				close(sent)
				for {
					if _, _, err := c.ReadMessage(); err != nil {
						return
					}
				}
			})
			must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
			select {
			case <-sent:
			case <-ctx.Done():
				t.Fatal("fixture did not send its bounded burst")
			}
			for until := time.Now().Add(time.Second); len(conn.incoming) != procutil.ControlReadQueueLimit && time.Now().Before(until); {
				time.Sleep(time.Millisecond)
			}
			if cap(conn.incoming) != procutil.ControlReadQueueLimit || len(conn.incoming) != procutil.ControlReadQueueLimit {
				t.Fatal("transport queue did not apply its fixed bound")
			}
			if !closeWhileFull {
				for i := range total {
					var msg protocol.Message
					if err := conn.Read(&msg); err != nil || msg.OperationID != fmt.Sprint(i) {
						t.Fatalf("queued message %d was lost or reordered: %+v %v", i, msg, err)
					}
				}
			}
			conn.Close()
			select {
			case <-conn.ReaderDone():
			case <-ctx.Done():
				t.Fatal("closing the transport did not join its blocked reader")
			}
		})
	}
}

func TestControlPreservesCompleteFramesBeforeEOFButRefusesNewWrites(t *testing.T) {
	ctx, conn := dialWSFixture(t, validAssignment(), func(c *websocket.Conn) {
		var hello protocol.Message
		if c.ReadJSON(&hello) != nil {
			return
		}
		for _, kind := range []string{"fixture-message", "stop"} {
			if c.WriteJSON(protocol.Message{Type: kind}) != nil {
				return
			}
		}
	})
	must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
	select {
	case <-conn.ReaderDone():
	case <-ctx.Done():
		t.Fatal("peer EOF did not finish its reader")
	}
	for _, kind := range []string{"fixture-message", "stop"} {
		var msg protocol.Message
		if err := conn.Read(&msg); err != nil || msg.Type != kind {
			t.Fatalf("complete frame before EOF was lost: %+v %v", msg, err)
		}
	}
	var msg protocol.Message
	if conn.Read(&msg) == nil {
		t.Fatal("closed transport supplied an invented message")
	}
	if err := conn.Write(protocol.Message{Type: "status", Phase: "ready"}); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("EOF allowed a new readiness report: %v", err)
	}
}

func TestControlKeepaliveHasHeadroomInsideTheNativeProxyIdleWindow(t *testing.T) {
	const scale = 100
	const idle = 30 * time.Second / scale
	result := make(chan error, 1)
	ctx, conn := dialWSFixture(t, validAssignment(), func(c *websocket.Conn) {
		var hello protocol.Message
		if err := c.ReadJSON(&hello); err != nil {
			result <- err
			return
		}
		_ = c.SetReadDeadline(time.Now().Add(idle))
		c.SetPingHandler(func(data string) error {
			_ = c.SetReadDeadline(time.Now().Add(idle))
			return c.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(time.Second))
		})
		readErr, joined := make(chan error, 1), make(chan struct{})
		go func() {
			defer close(joined)
			for {
				if _, _, err := c.ReadMessage(); err != nil {
					readErr <- err
					return
				}
			}
		}()
		defer func() { c.Close(); <-joined }()
		timer := time.NewTimer(2 * idle)
		defer timer.Stop()
		select {
		case <-timer.C:
			result <- c.WriteJSON(protocol.Message{Type: "fixture-complete"})
		case err := <-readErr:
			result <- fmt.Errorf("proxy idle window elapsed before the next keepalive: %w", err)
		}
	})
	must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
	time.Sleep(idle / 4)
	go conn.KeepAlive(ctx, procutil.ControlPingInterval/scale)
	select {
	case err := <-result:
		must(t, err)
	case <-ctx.Done():
		t.Fatal("proxy-window fixture did not finish")
	}
	var msg protocol.Message
	if err := conn.Read(&msg); err != nil || msg.Type != "fixture-complete" || procutil.ControlReadTimeout != 90*time.Second {
		t.Fatalf("idle preparation lost its original transport or deadline: %+v %v", msg, err)
	}
}

func TestControlCloseIsNilSafe(t *testing.T) {
	var conn *Connection
	must(t, conn.Close())
}

func TestControlServesNativeSourceWhileParentBootstrapHasNotStartedReading(t *testing.T) {
	a := validAssignment()
	a.SetNativeSource(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Kabiro-Writer-Epoch") != "" {
			http.Error(w, "wrong Source authority", http.StatusForbidden)
			return
		}
		w.Write([]byte("canonical-source-before-compute-ready"))
	}))
	result := make(chan error, 1)
	_, conn := dialWSFixture(t, a, func(c *websocket.Conn) {
		for _, kind := range []string{"hello", "status"} {
			var msg protocol.Message
			if err := c.ReadJSON(&msg); err != nil || msg.Type != kind {
				result <- fmt.Errorf("expected %s: %v", kind, err)
				return
			}
		}
		for _, m := range []protocol.Message{
			{Type: "operation-request", OperationID: "queued-during-bootstrap", Action: "git-status"},
			{Type: "http-request", StreamID: "source-before-ready", Channel: "source", Method: http.MethodPost, Path: "/v1/workspaces/owned/read",
				Headers: map[string]string{"x-kabiro-writer-epoch": "17", "authorization": "forged-browser-token"}, Data: base64.StdEncoding.EncodeToString([]byte(`{"path":"README.md"}`))},
		} {
			if err := c.WriteJSON(m); err != nil {
				result <- err
				return
			}
		}
		var status int
		var body strings.Builder
		for {
			var msg protocol.Message
			if err := c.ReadJSON(&msg); err != nil {
				result <- err
				return
			}
			switch msg.Type {
			case "http-response":
				status = msg.Status
			case "stream-data":
				b, err := base64.StdEncoding.DecodeString(msg.Data)
				if err != nil {
					result <- err
					return
				}
				body.Write(b)
			case "stream-end":
				if status != http.StatusOK || body.String() != "canonical-source-before-compute-ready" {
					result <- errors.New("Source did not return its canonical bytes during bootstrap")
				} else {
					result <- nil
				}
				_, _, _ = c.ReadMessage()
				return
			case "operation-response":
				result <- errors.New("the transport reader dispatched a bootstrap command")
				return
			}
		}
	})
	must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent", AttemptID: a.RuntimeAttemptID, Generation: a.Generation, Channels: ParentChannels(a)}))
	must(t, conn.Write(protocol.Message{Type: "status", Phase: "starting"}))
	select {
	case err := <-result:
		must(t, err)
	case <-time.After(time.Second):
		t.Fatal("Source was queued behind Parent bootstrap instead of being served")
	}
	var queued protocol.Message
	if err := conn.Read(&queued); err != nil || queued.OperationID != "queued-during-bootstrap" {
		t.Fatalf("Source transport lost or dispatched the queued command: %+v %v", queued, err)
	}
}

func TestControlCancelsNativeSourceDuringBootstrapOnStreamOrSocketClose(t *testing.T) {
	for _, closeSocket := range []bool{false, true} {
		t.Run(map[bool]string{false: "stream-close", true: "socket-close"}[closeSocket], func(t *testing.T) {
			a := validAssignment()
			cancelled := make(chan struct{})
			a.SetNativeSource(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(cancelled)
			}))
			peerErr := make(chan error, 1)
			_, conn := dialWSFixture(t, a, func(c *websocket.Conn) {
				var msg protocol.Message
				if err := c.ReadJSON(&msg); err != nil {
					peerErr <- err
					return
				}
				if err := c.WriteJSON(protocol.Message{Type: "http-request", StreamID: "startup-watch", Channel: "source", Method: http.MethodGet, Path: "/v1/workspaces/owned/events"}); err != nil {
					peerErr <- err
					return
				}
				if err := c.ReadJSON(&msg); err != nil || msg.Type != "http-response" || msg.Status != http.StatusOK {
					peerErr <- fmt.Errorf("Source watch did not open: %+v %v", msg, err)
					return
				}
				if closeSocket {
					return
				}
				if err := c.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "startup-watch"}); err != nil {
					peerErr <- err
					return
				}
				_, _, _ = c.ReadMessage()
			})
			must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
			select {
			case <-cancelled:
			case err := <-peerErr:
				t.Fatal(err)
			case <-time.After(time.Second):
				t.Fatal("bootstrap retained a Source stream after its original connection closed")
			}
		})
	}
}

func TestControlProxySubprocess(t *testing.T) {
	if os.Getenv("KABIRO_PROXY_SUBPROCESS") != "1" {
		return
	}
	a := validAssignment()
	a.ControlURL = os.Getenv("KABIRO_PROXY_CONTROL_URL")
	dialBoth := func(wantOK bool, label string) {
		for _, role := range []string{"parent", "child"} {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			c, err := Dial(ctx, a, role, "scoped-connector-capability")
			cancel()
			if c != nil {
				c.Close()
			}
			if (err == nil) != wantOK {
				t.Fatalf("%s (%s): %v", role, label, err)
			}
		}
	}
	dialBoth(os.Getenv("KABIRO_PROXY_EXPECT") == "success", "initial")
	if src := os.Getenv("KABIRO_PROXY_ROTATE_FROM"); src != "" {
		b, err := os.ReadFile(src)
		must(t, err)
		must(t, os.WriteFile(os.Getenv("KABIRO_CONNECTOR_CA_FILE"), b, 0600))
		dialBoth(true, "after CA rotation")
	}
	if src := os.Getenv("KABIRO_PROXY_REMOVE_TRUST"); src != "" {
		b, err := os.ReadFile(src)
		must(t, err)
		must(t, os.WriteFile(os.Getenv("SSL_CERT_FILE"), b, 0600))
		dialBoth(false, "after CA removal")
	}
}

func TestControlProxyTLSAndRotation(t *testing.T) {
	var registrations, connects atomic.Int32
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer scoped-connector-capability" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != "owned-actor-uid" {
			t.Error("lost connector authority")
			w.WriteHeader(401)
			return
		}
		if role := r.Header.Get("X-Kabiro-Connector-Role"); role != "parent" && role != "child" {
			t.Error("invalid role")
			return
		}
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		registrations.Add(1)
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer target.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Header.Get("Authorization") != "" {
			t.Error("proxy received origin credentials or non-CONNECT")
			w.WriteHeader(403)
			return
		}
		connects.Add(1)
		upstream, err := net.Dial("tcp", target.Listener.Addr().String())
		if err != nil {
			t.Error(err)
			return
		}
		defer upstream.Close()
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer client.Close()
		io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		done := make(chan struct{})
		go func() { io.Copy(upstream, client); close(done) }()
		io.Copy(client, upstream)
		client.Close()
		<-done
	}))
	defer proxy.Close()
	denied := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(403) }))
	defer denied.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: target.Certificate().Raw})
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	must(t, err)
	cert := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "untrusted.invalid"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	must(t, err)
	wrongCA := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	for _, tc := range []struct {
		name, host, proxy, expect string
		trusted, rotate           bool
	}{
		{"parent-child-proxy", "example.com", proxy.URL, "success", true, false},
		{"wrong-serving-name", "not-in-certificate.invalid", proxy.URL, "failure", true, false},
		{"missing-ca", "example.com", proxy.URL, "failure", false, false},
		{"proxy-denied", "example.com", denied.URL, "failure", true, false},
		{"no-proxy-no-direct-route", "unresolvable.kabiro.invalid", "", "failure", true, false},
		{"ca-rotation", "example.com", proxy.URL, "failure", false, true},
		{"profile-ca-removal", "example.com", proxy.URL, "success", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			caFile, good, untrusted := filepath.Join(dir, "ca.pem"), filepath.Join(dir, "good.pem"), filepath.Join(dir, "untrusted.pem")
			must(t, os.WriteFile(untrusted, wrongCA, 0600))
			must(t, os.WriteFile(good, ca, 0600))
			content := wrongCA
			if tc.trusted {
				content = ca
			}
			must(t, os.WriteFile(caFile, content, 0600))
			cmd := exec.Command(os.Args[0], "-test.run=^TestControlProxySubprocess$")
			for _, e := range os.Environ() {
				k := strings.SplitN(e, "=", 2)[0]
				if !strings.Contains(strings.ToLower(k), "proxy") && k != "KABIRO_CONNECTOR_CA_FILE" && k != "KABIRO_SUBSTRATE_ACTOR_UID" && k != "SSL_CERT_FILE" {
					cmd.Env = append(cmd.Env, e)
				}
			}
			extraCA := caFile
			if tc.name == "profile-ca-removal" {
				extraCA = ""
			}
			cmd.Env = append(cmd.Env, "KABIRO_PROXY_SUBPROCESS=1", "KABIRO_PROXY_CONTROL_URL=wss://"+tc.host+"/internal/runtime-connect",
				"KABIRO_PROXY_EXPECT="+tc.expect, "HTTPS_PROXY="+tc.proxy, "HTTP_PROXY="+tc.proxy, "NO_PROXY=",
				"KABIRO_CONNECTOR_CA_FILE="+extraCA, "KABIRO_SUBSTRATE_ACTOR_UID=owned-actor-uid")
			if tc.rotate {
				cmd.Env = append(cmd.Env, "KABIRO_PROXY_ROTATE_FROM="+good)
			}
			if tc.name == "profile-ca-removal" {
				cmd.Env = append(cmd.Env, "SSL_CERT_FILE="+caFile, "KABIRO_PROXY_REMOVE_TRUST="+untrusted)
			}
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("control subprocess: %v\n%s", err, out)
			}
		})
	}
	if registrations.Load() != 6 || connects.Load() < 14 {
		t.Fatalf("registrations=%d CONNECTs=%d", registrations.Load(), connects.Load())
	}
}
