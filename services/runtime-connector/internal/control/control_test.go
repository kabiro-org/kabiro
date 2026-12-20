package control

import (
	"bytes"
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

func drainWS(c *websocket.Conn) {
	for _, _, err := c.ReadMessage(); err == nil; _, _, err = c.ReadMessage() {
	}
}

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

func TestControlTransportCloseQueueEOFHeartbeatsAndBinary(t *testing.T) {
	// Nil-safe Close & announced-close refuses writes before TCP close finishes.
	var nilConn *Connection
	testutil.Must(t, nilConn.Close())

	srv := testutil.StartWSServer(t, false, func(c *websocket.Conn, _ *http.Request) { drainWS(c) })
	started, release := make(chan struct{}), make(chan struct{})
	var pause atomic.Bool
	var writes atomic.Int32
	raw, _, err := (&websocket.Dialer{
		HandshakeTimeout: time.Second,
		NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &delayedControlCloseConnection{c, &pause, &writes, started, release}, nil
		},
	}).Dial(testutil.WSURL(srv), nil)
	testutil.Must(t, err)
	conn := &Connection{connection: raw, done: make(chan struct{})}
	joined := make(chan struct{})
	pause.Store(true)
	go func() { conn.Close(); close(joined) }()
	testutil.AwaitSig(t, started, 5*time.Second, "TCP close start")
	testutil.AwaitSig(t, conn.Done(), time.Millisecond, "announced close")
	err = conn.Write(protocol.Message{Type: "status", Phase: "failed", Error: "original producer failed"})
	close(release)
	<-joined
	testutil.Check(t, errors.Is(err, net.ErrClosed) && writes.Load() == 0, err, writes.Load())

	// Bounded receive queue: drain in order and close while full.
	for _, closeFull := range []bool{false, true} {
		const total = procutil.ControlReadQueueLimit + 24
		sent := make(chan struct{})
		_, c := dialWSFixture(t, testutil.ValidAssignment(), func(ws *websocket.Conn) {
			var hello protocol.Message
			if ws.ReadJSON(&hello) != nil {
				return
			}
			for i := range total {
				if ws.WriteJSON(protocol.Message{Type: "operation-request", OperationID: fmt.Sprint(i)}) != nil {
					return
				}
			}
			close(sent)
			drainWS(ws)
		})
		testutil.Must(t, c.Write(protocol.Message{Type: "hello", Role: "parent"}))
		testutil.AwaitSig(t, sent, 5*time.Second, "burst")
		testutil.WaitUntil(t, time.Second, time.Millisecond, func() bool { return len(c.incoming) == procutil.ControlReadQueueLimit }, "bound")
		testutil.Check(t, cap(c.incoming) == procutil.ControlReadQueueLimit, "cap")
		if !closeFull {
			for i := range total {
				var msg protocol.Message
				testutil.Check(t, c.Read(&msg) == nil && msg.OperationID == fmt.Sprint(i), i)
			}
		}
		c.Close()
		testutil.AwaitSig(t, c.readerDone, 5*time.Second, "reader join")
	}

	// Preserves complete frames before EOF, refuses new writes.
	_, cEOF := dialWSFixture(t, testutil.ValidAssignment(), func(ws *websocket.Conn) {
		var hello protocol.Message
		if ws.ReadJSON(&hello) == nil {
			for _, kind := range []string{"fixture-message", "stop"} {
				_ = ws.WriteJSON(protocol.Message{Type: kind})
			}
		}
	})
	testutil.Must(t, cEOF.Write(protocol.Message{Type: "hello", Role: "parent"}))
	testutil.AwaitSig(t, cEOF.readerDone, 5*time.Second, "eof")
	for _, kind := range []string{"fixture-message", "stop"} {
		var msg protocol.Message
		testutil.Check(t, cEOF.Read(&msg) == nil && msg.Type == kind, kind)
	}
	var extra protocol.Message
	testutil.Check(t, cEOF.Read(&extra) != nil && errors.Is(cEOF.Write(protocol.Message{Type: "status", Phase: "ready"}), net.ErrClosed), "eof closed")

	// Half-open timeout, ping keepalive, backoff jitter & clock jump detection.
	rel := make(chan struct{})
	defer close(rel)
	_, cHalf := dialWSFixture(t, testutil.ValidAssignment(), func(*websocket.Conn) { <-rel })
	cHalf.ArmReadDeadline(200 * time.Millisecond)
	t0 := time.Now()
	testutil.Check(t, cHalf.Read(&extra) != nil && time.Since(t0) <= 3*time.Second, "half-open")

	_, cPing := dialWSFixture(t, testutil.ValidAssignment(), func(ws *websocket.Conn) {
		go drainWS(ws)
		for range 8 {
			time.Sleep(100 * time.Millisecond)
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
		}
		_ = ws.WriteJSON(protocol.Message{Type: "stop"})
	})
	cPing.ArmReadDeadline(300 * time.Millisecond)
	testutil.Check(t, cPing.Read(&extra) == nil && extra.Type == "stop", extra)

	var backoff Backoff
	floor := procutil.ControlReconnectMin
	for range 12 {
		d := backoff.Next()
		testutil.Check(t, d >= floor && d <= floor+floor/2, d, floor)
		floor = min(floor*2, procutil.ControlReconnectMax)
	}
	backoff.Reset()
	seen := map[time.Duration]bool{}
	for range 20 {
		var fresh Backoff
		seen[fresh.Next()] = true
	}
	now := time.Now()
	testutil.Check(t, floor == procutil.ControlReconnectMax && backoff.Next() <= procutil.ControlReconnectMin+procutil.ControlReconnectMin/2 && len(seen) >= 2 &&
		!clockJumped(now, now.Add(250*time.Millisecond)) && !clockJumped(now, now.Add(1750*time.Millisecond)) &&
		clockJumped(now, now.Round(0).Add(5*time.Second)) && !clockJumped(now, now.Round(0).Add(-3*time.Second)), "backoff/clock")

	// Keepalive headroom inside native proxy idle window.
	const scale, idle = 100, 300 * time.Millisecond
	resCh := make(chan error, 1)
	kCtx, cKeep := dialWSFixture(t, testutil.ValidAssignment(), func(ws *websocket.Conn) {
		var hello protocol.Message
		if err := ws.ReadJSON(&hello); err != nil {
			resCh <- err
			return
		}
		_ = ws.SetReadDeadline(time.Now().Add(idle))
		ws.SetPingHandler(func(data string) error {
			_ = ws.SetReadDeadline(time.Now().Add(idle))
			return ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(time.Second))
		})
		readErr, rDone := make(chan error, 1), make(chan struct{})
		go func() {
			defer close(rDone)
			for _, _, e := ws.ReadMessage(); e == nil; _, _, e = ws.ReadMessage() {
			}
			readErr <- errors.New("read ended")
		}()
		defer func() { ws.Close(); <-rDone }()
		select {
		case <-time.After(2 * idle):
			resCh <- ws.WriteJSON(protocol.Message{Type: "fixture-complete"})
		case e := <-readErr:
			resCh <- e
		}
	})
	testutil.Must(t, cKeep.Write(protocol.Message{Type: "hello", Role: "parent"}))
	time.Sleep(idle / 4)
	go cKeep.KeepAlive(kCtx, procutil.ControlPingInterval/scale)
	testutil.AwaitErr(t, resCh, 5*time.Second, "keepalive")
	testutil.Check(t, cKeep.Read(&extra) == nil && extra.Type == "fixture-complete" && procutil.ControlReadTimeout == 90*time.Second, extra)

	// Binary frame round-trip + malformed rejections.
	type wf struct {
		mt  int
		raw []byte
	}
	peerRx := make(chan wf, 8)
	_, cBin := dialWSFixture(t, testutil.ValidAssignment(), func(ws *websocket.Conn) {
		for range 4 {
			mt, b, e := ws.ReadMessage()
			if e != nil {
				return
			}
			peerRx <- wf{mt, b}
		}
		for _, raw := range [][]byte{
			append([]byte{protocol.BinaryOpStreamData, 3, 's', '-', '1'}, []byte("raw-http-chunk")...),
			append([]byte{protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSText, 4, 'w', 's', '-', '1'}, []byte("hello-text")...),
			append([]byte{protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, 4, 'w', 's', '-', '2'}, 0x00, 0xff, 0x02),
			{protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSText, 4, 'w', 's', '-', '3'},
		} {
			if ws.WriteMessage(websocket.BinaryMessage, raw) != nil {
				return
			}
		}
		_ = ws.WriteJSON(protocol.Message{Type: "stream-data", StreamID: "legacy-1", Data: "bGVnYWN5"})
	})
	testutil.Must(t, cBin.WriteBinary(protocol.BinaryOpStreamData, 0, "http-1", []byte("body-chunk")))
	testutil.Must(t, cBin.WriteBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSText, "ws-t", []byte("hi")))
	testutil.Must(t, cBin.WriteBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, "ws-b", []byte{0, 255, 7}))
	testutil.Must(t, cBin.WriteBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSText, "ws-e", nil))
	for _, want := range [][]byte{
		append([]byte{0x01, 6}, append([]byte("http-1"), []byte("body-chunk")...)...),
		append([]byte{0x02, 0x00, 4}, append([]byte("ws-t"), []byte("hi")...)...),
		append([]byte{0x02, 0x01, 4}, append([]byte("ws-b"), 0, 255, 7)...),
		append([]byte{0x02, 0x00, 4}, []byte("ws-e")...),
	} {
		got := <-peerRx
		testutil.Check(t, got.mt == websocket.BinaryMessage && bytes.Equal(got.raw, want), got.raw)
	}
	for _, want := range []struct {
		typ, id string
		mt      int
		payload []byte
		binary  bool
	}{
		{"stream-data", "s-1", 0, []byte("raw-http-chunk"), true},
		{"websocket-message", "ws-1", websocket.TextMessage, []byte("hello-text"), true},
		{"websocket-message", "ws-2", websocket.BinaryMessage, []byte{0x00, 0xff, 0x02}, true},
		{"websocket-message", "ws-3", websocket.TextMessage, []byte{}, true},
		{"stream-data", "legacy-1", 0, []byte("legacy"), false},
	} {
		var msg protocol.Message
		testutil.Must(t, cBin.Read(&msg))
		got, err := msg.PayloadBytes()
		testutil.Check(t, err == nil && msg.Type == want.typ && msg.StreamID == want.id && msg.MessageType == want.mt && bytes.Equal(got, want.payload) && (msg.RawData != nil) == want.binary, want.id)
	}
	for _, bad := range [][]byte{{}, {0x01}, {0x01, 0x00}, {0x01, 0x05, 'a'}, {0x02, 0x00}, {0x02, 0x02, 1, 'a'}, {0x02, 0x00, 0}, {0x02, 0x01, 5, 'a'}, {0x99, 1, 'a'}} {
		_, err := protocol.DecodeBinaryFrame(bad)
		testutil.Check(t, err != nil, bad)
	}
}

func TestControlProxySubprocess(t *testing.T) {
	if os.Getenv("KABIRO_PROXY_SUBPROCESS") != "1" {
		return
	}
	a := testutil.ValidAssignment()
	a.ControlURL = os.Getenv("KABIRO_PROXY_CONTROL_URL")
	dialBoth := func(wantOK bool, label string) {
		for _, role := range []string{"parent", "child"} {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			c, err := Dial(ctx, a, role, "scoped-connector-capability")
			cancel()
			if c != nil {
				c.Close()
			}
			testutil.Checkf(t, (err == nil) == wantOK, "%s (%s): %v", role, label, err)
		}
	}
	copyEnvFile := func(srcEnv, dstEnv string) bool {
		src := os.Getenv(srcEnv)
		if src == "" {
			return false
		}
		b, err := os.ReadFile(src)
		testutil.Must(t, err)
		testutil.Must(t, os.WriteFile(os.Getenv(dstEnv), b, 0600))
		return true
	}
	dialBoth(os.Getenv("KABIRO_PROXY_EXPECT") == "success", "initial")
	if copyEnvFile("KABIRO_PROXY_ROTATE_FROM", "KABIRO_CONNECTOR_CA_FILE") {
		dialBoth(true, "after CA rotation")
	}
	if copyEnvFile("KABIRO_PROXY_REMOVE_TRUST", "SSL_CERT_FILE") {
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
		if c, err := up.Upgrade(w, r, nil); err == nil {
			defer c.Close()
			registrations.Add(1)
			drainWS(c)
		}
	}))
	defer target.Close()
	proxy := testutil.StartCONNECTProxy(t, target.Listener.Addr().String(), func(http.ResponseWriter, *http.Request) bool {
		connects.Add(1)
		return false
	})
	denied, ca := testutil.StatusServer(t, http.StatusForbidden), testutil.CertPEM(target.Certificate())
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
			testutil.RunTestSubprocess(t, "TestControlProxySubprocess", []string{"KABIRO_CONNECTOR_CA_FILE", "KABIRO_SUBSTRATE_ACTOR_UID", "SSL_CERT_FILE"}, nil, env...)
		})
	}
	testutil.Checkf(t, registrations.Load() == 6 && connects.Load() >= 14, "registrations=%d CONNECTs=%d", registrations.Load(), connects.Load())
}
