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

func dialWSFixture(t *testing.T, peerFn func(*websocket.Conn)) *Connection {
	t.Helper()
	srv := testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) { peerFn(c) })
	a := testutil.ValidAssignment()
	a.ControlURL = testutil.WSURL(srv)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	conn, err := Dial(ctx, a, "parent", "owned-bootstrap-capability")
	testutil.Must(t, err)
	t.Cleanup(func() { conn.Close() })
	return conn
}

func TestControlTransportQueueHeartbeatsAndBinary(t *testing.T) {
	var nilConn *Connection
	testutil.Must(t, nilConn.Close())

	// Bounded receive queue & EOF frame preservation.
	const total = procutil.ControlReadQueueLimit + 12
	sent := make(chan struct{})
	c := dialWSFixture(t, func(ws *websocket.Conn) {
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
	for i := range total {
		var msg protocol.Message
		testutil.Check(t, c.Read(&msg) == nil && msg.OperationID == fmt.Sprint(i), i)
	}
	c.Close()
	testutil.AwaitSig(t, c.readerDone, 5*time.Second, "reader join")

	cEOF := dialWSFixture(t, func(ws *websocket.Conn) {
		var h protocol.Message
		if ws.ReadJSON(&h) == nil {
			_ = ws.WriteJSON(protocol.Message{Type: "stop"})
		}
	})
	testutil.Must(t, cEOF.Write(protocol.Message{Type: "hello", Role: "parent"}))
	testutil.AwaitSig(t, cEOF.readerDone, 5*time.Second, "eof")
	var m1, extra protocol.Message
	testutil.Check(t, cEOF.Read(&m1) == nil && m1.Type == "stop" && cEOF.Read(&extra) != nil && errors.Is(cEOF.Write(protocol.Message{Type: "status"}), net.ErrClosed), "eof")

	// Half-open timeout, ping keepalive, backoff & clock jump.
	rel := make(chan struct{})
	defer close(rel)
	cHalf := dialWSFixture(t, func(*websocket.Conn) { <-rel })
	cHalf.ArmReadDeadline(120 * time.Millisecond)
	testutil.Check(t, cHalf.Read(&extra) != nil, "half-open")

	cPing := dialWSFixture(t, func(ws *websocket.Conn) {
		go drainWS(ws)
		for range 4 {
			time.Sleep(60 * time.Millisecond)
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
		}
		_ = ws.WriteJSON(protocol.Message{Type: "stop"})
	})
	cPing.ArmReadDeadline(200 * time.Millisecond)
	var backoff Backoff
	d1, now := backoff.Next(), time.Now()
	backoff.Reset()
	testutil.Check(t, cPing.Read(&extra) == nil && extra.Type == "stop" && d1 >= procutil.ControlReconnectMin &&
		!clockJumped(now, now.Add(250*time.Millisecond)) && clockJumped(now, now.Round(0).Add(5*time.Second)), "ping/clock")

	// Binary round-trip + malformed rejections.
	peerRx := make(chan []byte, 4)
	cBin := dialWSFixture(t, func(ws *websocket.Conn) {
		for range 2 {
			if _, b, e := ws.ReadMessage(); e == nil {
				peerRx <- b
			}
		}
		_ = ws.WriteMessage(websocket.BinaryMessage, append([]byte{protocol.BinaryOpStreamData, 3, 's', '-', '1'}, []byte("chunk")...))
		_ = ws.WriteMessage(websocket.BinaryMessage, append([]byte{protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, 4, 'w', 's', '-', '2'}, 0, 255))
	})
	testutil.Must(t, cBin.WriteBinary(protocol.BinaryOpStreamData, 0, "http-1", []byte("body")))
	testutil.Must(t, cBin.WriteBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, "ws-b", []byte{0, 255}))
	testutil.Check(t, bytes.Equal(<-peerRx, append([]byte{0x01, 6}, []byte("http-1body")...)) && bytes.Equal(<-peerRx, append([]byte{0x02, 0x01, 4}, append([]byte("ws-b"), 0, 255)...)), "tx")
	var r1, r2 protocol.Message
	testutil.Must(t, cBin.Read(&r1))
	testutil.Must(t, cBin.Read(&r2))
	b1, _ := r1.PayloadBytes()
	b2, _ := r2.PayloadBytes()
	testutil.Check(t, r1.Type == "stream-data" && string(b1) == "chunk" && r2.MessageType == websocket.BinaryMessage && bytes.Equal(b2, []byte{0, 255}), "rx")
	for _, bad := range [][]byte{{}, {0x01}, {0x01, 0}, {0x02, 2, 1, 'a'}, {0x99, 1, 'a'}} {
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
	dial := func(wantOK bool) {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		c, err := Dial(ctx, a, "parent", "scoped-cap")
		cancel()
		if c != nil {
			c.Close()
		}
		testutil.Checkf(t, (err == nil) == wantOK, "dial: %v", err)
	}
	dial(os.Getenv("KABIRO_PROXY_EXPECT") == "success")
	if src := os.Getenv("KABIRO_PROXY_ROTATE_FROM"); src != "" {
		b, err := os.ReadFile(src)
		testutil.Must(t, err)
		testutil.Must(t, os.WriteFile(os.Getenv("KABIRO_CONNECTOR_CA_FILE"), b, 0600))
		dial(true)
	}
}

func TestControlProxyTLSAndRotation(t *testing.T) {
	var regs atomic.Int32
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer scoped-cap" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != "uid" {
			w.WriteHeader(401)
			return
		}
		if c, err := up.Upgrade(w, r, nil); err == nil {
			defer c.Close()
			regs.Add(1)
			drainWS(c)
		}
	}))
	defer target.Close()
	proxy := testutil.StartCONNECTProxy(t, target.Listener.Addr().String())
	ca := testutil.CertPEM(target.Certificate())
	_, _, wrongCA := testutil.SelfSignedCert(t, "untrusted.invalid", false)
	for _, tc := range []struct {
		name, host, expect string
		trusted, rotate    bool
	}{
		{"ok", "example.com", "success", true, false},
		{"wrong-host", "bad.invalid", "failure", true, false},
		{"ca-rotation", "example.com", "failure", false, true},
	} {
		dir := t.TempDir()
		caFile, good := filepath.Join(dir, "ca.pem"), filepath.Join(dir, "good.pem")
		testutil.Must(t, os.WriteFile(good, ca, 0600))
		content := wrongCA
		if tc.trusted {
			content = ca
		}
		testutil.Must(t, os.WriteFile(caFile, content, 0600))
		env := []string{
			"KABIRO_PROXY_SUBPROCESS=1", "KABIRO_PROXY_CONTROL_URL=wss://" + tc.host + "/connect",
			"KABIRO_PROXY_EXPECT=" + tc.expect, "HTTPS_PROXY=" + proxy.URL, "HTTP_PROXY=" + proxy.URL, "NO_PROXY=",
			"KABIRO_CONNECTOR_CA_FILE=" + caFile, "KABIRO_SUBSTRATE_ACTOR_UID=uid",
		}
		if tc.rotate {
			env = append(env, "KABIRO_PROXY_ROTATE_FROM="+good)
		}
		testutil.RunTestSubprocess(t, "TestControlProxySubprocess", []string{"KABIRO_CONNECTOR_CA_FILE", "KABIRO_SUBSTRATE_ACTOR_UID", "SSL_CERT_FILE"}, env...)
	}
	testutil.Check(t, regs.Load() == 2, regs.Load())
}
