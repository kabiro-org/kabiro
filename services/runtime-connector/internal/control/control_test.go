package control

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func dialWSFixture(t *testing.T, a protocol.Assignment, peerFn func(*websocket.Conn)) (context.Context, *Connection) {
	t.Helper()
	srv := testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) { peerFn(c) })
	a.ControlURL = testutil.WSURL(srv)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	conn, err := Dial(ctx, a, "parent", "owned-bootstrap-capability")
	testutil.Must(t, err)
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
	srv := testutil.StartWSServer(t, false, func(c *websocket.Conn, _ *http.Request) {
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	})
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
	raw, _, err := dialer.Dial(testutil.WSURL(srv), nil)
	testutil.Must(t, err)
	conn := &Connection{connection: raw, done: make(chan struct{})}
	joined := make(chan struct{})
	defer func() { close(release); <-joined }()
	pause.Store(true)
	go func() { conn.Close(); close(joined) }()
	testutil.AwaitSig(t, started, 5*time.Second, "original TCP close did not start")
	select {
	case <-conn.Done():
	default:
		t.Fatal("fixture did not reach the announced-close boundary")
	}
	err = conn.Write(protocol.Message{Type: "status", Phase: "failed", Error: "original producer failed"})
	testutil.Checkf(t, errors.Is(err, net.ErrClosed) && writes.Load() == 0, "a closed control transport accepted another write: err=%v writes=%d", err, writes.Load())
}

func TestControlReceiveQueueIsBoundedOrderedAndJoinedOnClose(t *testing.T) {
	for _, closeWhileFull := range []bool{false, true} {
		t.Run(map[bool]string{false: "drain in order", true: "close while full"}[closeWhileFull], func(t *testing.T) {
			const total = procutil.ControlReadQueueLimit + 24
			sent := make(chan struct{})
			ctx, conn := dialWSFixture(t, testutil.ValidAssignment(), func(c *websocket.Conn) {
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
			testutil.Must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
			select {
			case <-sent:
			case <-ctx.Done():
				t.Fatal("fixture did not send its bounded burst")
			}
			testutil.WaitUntil(t, time.Second, time.Millisecond, func() bool {
				return len(conn.incoming) == procutil.ControlReadQueueLimit
			}, "transport queue did not apply its fixed bound")
			testutil.Check(t, cap(conn.incoming) == procutil.ControlReadQueueLimit, "unexpected queue cap")
			if !closeWhileFull {
				for i := range total {
					var msg protocol.Message
					err := conn.Read(&msg)
					testutil.Checkf(t, err == nil && msg.OperationID == fmt.Sprint(i), "queued message %d was lost or reordered: %+v %v", i, msg, err)
				}
			}
			conn.Close()
			select {
			case <-conn.readerDone:
			case <-ctx.Done():
				t.Fatal("closing the transport did not join its blocked reader")
			}
		})
	}
}

func TestControlPreservesCompleteFramesBeforeEOFButRefusesNewWrites(t *testing.T) {
	ctx, conn := dialWSFixture(t, testutil.ValidAssignment(), func(c *websocket.Conn) {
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
	testutil.Must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
	select {
	case <-conn.readerDone:
	case <-ctx.Done():
		t.Fatal("peer EOF did not finish its reader")
	}
	for _, kind := range []string{"fixture-message", "stop"} {
		var msg protocol.Message
		err := conn.Read(&msg)
		testutil.Checkf(t, err == nil && msg.Type == kind, "complete frame before EOF was lost: %+v %v", msg, err)
	}
	var msg protocol.Message
	testutil.Check(t, conn.Read(&msg) != nil, "closed transport supplied an invented message")
	testutil.Check(t, errors.Is(conn.Write(protocol.Message{Type: "status", Phase: "ready"}), net.ErrClosed), "EOF allowed a new readiness report")
}

func TestControlReadDeadlinePingsAndBackoff(t *testing.T) {
	t.Run("half-open-timeout", func(t *testing.T) {
		release := make(chan struct{})
		defer close(release)
		_, ctrl := dialWSFixture(t, testutil.ValidAssignment(), func(*websocket.Conn) { <-release })
		ctrl.ArmReadDeadline(200 * time.Millisecond)
		started := time.Now()
		var msg protocol.Message
		testutil.Check(t, ctrl.Read(&msg) != nil && time.Since(started) <= 3*time.Second, "half-open peer not detected within deadline")
	})

	t.Run("pings-keep-idle-socket-alive", func(t *testing.T) {
		_, ctrl := dialWSFixture(t, testutil.ValidAssignment(), func(conn *websocket.Conn) {
			go func() {
				for {
					if _, _, err := conn.ReadMessage(); err != nil {
						return
					}
				}
			}()
			for range 8 {
				time.Sleep(100 * time.Millisecond)
				if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
					return
				}
			}
			conn.WriteJSON(protocol.Message{Type: "stop"})
		})
		ctrl.ArmReadDeadline(300 * time.Millisecond)
		var msg protocol.Message
		testutil.Checkf(t, ctrl.Read(&msg) == nil && msg.Type == "stop", "heartbeat failed: %#v", msg)
	})

	t.Run("backoff-grows-with-jitter-and-resets", func(t *testing.T) {
		var backoff Backoff
		floor := procutil.ControlReconnectMin
		for i := range 12 {
			delay := backoff.Next()
			testutil.Checkf(t, delay >= floor && delay <= floor+floor/2, "attempt %d waited %v, floor %v", i, delay, floor)
			floor = min(floor*2, procutil.ControlReconnectMax)
		}
		testutil.Check(t, floor == procutil.ControlReconnectMax, "backoff never reached cap")
		backoff.Reset()
		testutil.Check(t, backoff.Next() <= procutil.ControlReconnectMin+procutil.ControlReconnectMin/2, "reset did not restart backoff")
		seen := map[time.Duration]bool{}
		for range 20 {
			var fresh Backoff
			seen[fresh.Next()] = true
		}
		testutil.Check(t, len(seen) >= 2, "reconnect delays have no jitter")
	})
}

func TestControlKeepaliveHasHeadroomInsideTheNativeProxyIdleWindow(t *testing.T) {
	const scale = 100
	const idle = 30 * time.Second / scale
	result := make(chan error, 1)
	ctx, conn := dialWSFixture(t, testutil.ValidAssignment(), func(c *websocket.Conn) {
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
	testutil.Must(t, conn.Write(protocol.Message{Type: "hello", Role: "parent"}))
	time.Sleep(idle / 4)
	go conn.KeepAlive(ctx, procutil.ControlPingInterval/scale)
	select {
	case err := <-result:
		testutil.Must(t, err)
	case <-ctx.Done():
		t.Fatal("proxy-window fixture did not finish")
	}
	var msg protocol.Message
	err := conn.Read(&msg)
	testutil.Checkf(t, err == nil && msg.Type == "fixture-complete" && procutil.ControlReadTimeout == 90*time.Second, "idle preparation lost its original transport or deadline: %+v %v", msg, err)
}

func TestControlCloseIsNilSafe(t *testing.T) {
	var conn *Connection
	testutil.Must(t, conn.Close())
}

func TestControlProxySubprocess(t *testing.T) {
	if os.Getenv("KABIRO_PROXY_SUBPROCESS") != "1" {
		return
	}
	a := testutil.ValidAssignment()
	a.ControlURL = os.Getenv("KABIRO_PROXY_CONTROL_URL")
	dialBoth := func(wantOK bool, label string) {
		for _, role := range []string{"parent", "child"} {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			c, err := Dial(ctx, a, role, "scoped-connector-capability")
			cancel()
			if c != nil {
				c.Close()
			}
			testutil.Checkf(t, (err == nil) == wantOK, "%s (%s): %v", role, label, err)
		}
	}
	dialBoth(os.Getenv("KABIRO_PROXY_EXPECT") == "success", "initial")
	if src := os.Getenv("KABIRO_PROXY_ROTATE_FROM"); src != "" {
		b, err := os.ReadFile(src)
		testutil.Must(t, err)
		testutil.Must(t, os.WriteFile(os.Getenv("KABIRO_CONNECTOR_CA_FILE"), b, 0600))
		dialBoth(true, "after CA rotation")
	}
	if src := os.Getenv("KABIRO_PROXY_REMOVE_TRUST"); src != "" {
		b, err := os.ReadFile(src)
		testutil.Must(t, err)
		testutil.Must(t, os.WriteFile(os.Getenv("SSL_CERT_FILE"), b, 0600))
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
	proxy := testutil.StartCONNECTProxy(t, target.Listener.Addr().String(), func(http.ResponseWriter, *http.Request) bool {
		connects.Add(1)
		return false
	})
	denied := testutil.StatusServer(t, http.StatusForbidden)
	ca := testutil.CertPEM(target.Certificate())
	_, _, wrongCA := testutil.SelfSignedCert(t, "untrusted.invalid", false)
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
			testutil.Must(t, os.WriteFile(untrusted, wrongCA, 0600))
			testutil.Must(t, os.WriteFile(good, ca, 0600))
			content := wrongCA
			if tc.trusted {
				content = ca
			}
			testutil.Must(t, os.WriteFile(caFile, content, 0600))
			extraCA := caFile
			if tc.name == "profile-ca-removal" {
				extraCA = ""
			}
			env := []string{
				"KABIRO_PROXY_SUBPROCESS=1", "KABIRO_PROXY_CONTROL_URL=wss://" + tc.host + "/internal/runtime-connect",
				"KABIRO_PROXY_EXPECT=" + tc.expect, "HTTPS_PROXY=" + tc.proxy, "HTTP_PROXY=" + tc.proxy, "NO_PROXY=",
				"KABIRO_CONNECTOR_CA_FILE=" + extraCA, "KABIRO_SUBSTRATE_ACTOR_UID=owned-actor-uid",
			}
			if tc.rotate {
				env = append(env, "KABIRO_PROXY_ROTATE_FROM="+good)
			}
			if tc.name == "profile-ca-removal" {
				env = append(env, "SSL_CERT_FILE="+caFile, "KABIRO_PROXY_REMOVE_TRUST="+untrusted)
			}
			testutil.RunTestSubprocess(t, "TestControlProxySubprocess",
				[]string{"KABIRO_CONNECTOR_CA_FILE", "KABIRO_SUBSTRATE_ACTOR_UID", "SSL_CERT_FILE"}, nil, env...)
		})
	}
	testutil.Checkf(t, registrations.Load() == 6 && connects.Load() >= 14, "registrations=%d CONNECTs=%d", registrations.Load(), connects.Load())
}
