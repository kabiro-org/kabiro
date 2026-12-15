package connector

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/commands"
	ctrlpkg "kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/sshserver"
	"kabiro.dev/services/runtime-connector/internal/terminal"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	must     = testutil.Must
	check    = testutil.Check
	checkf   = testutil.Checkf
	awaitSig = testutil.AwaitSig
	waitMsg  = testutil.WaitForMessage
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func assignWith(t testing.TB, ch []protocol.Channel, procs []protocol.Process) protocol.Assignment {
	t.Helper()
	a := testutil.ValidAssignment()
	a.WorkspaceFolder, a.Processes = t.TempDir(), procs
	if ch != nil {
		a.Channels = ch
	}
	return a
}

type httpStreamResult struct {
	first        protocol.Message
	status       int
	headers      map[string]string
	cookies      []string
	body, errMsg string
}

func readHTTPMessages(t testing.TB, msgs <-chan protocol.Message, streamID string) httpStreamResult {
	t.Helper()
	var res httpStreamResult
	var buf strings.Builder
	for seen := false; ; {
		msg := waitMsg(t, msgs, func(m protocol.Message) bool { return m.StreamID == streamID })
		if !seen {
			res.first, seen = msg, true
		}
		switch msg.Type {
		case "http-response":
			res.status, res.headers, res.cookies = msg.Status, msg.Headers, msg.Cookies
		case "stream-data":
			b, err := msg.PayloadBytes()
			must(t, err)
			buf.Write(b)
		case "stream-end", "stream-error":
			res.body, res.errMsg = buf.String(), msg.Error
			return res
		default:
			t.Fatalf("unexpected HTTP stream message: %#v", msg)
		}
	}
}

func readWSMessages(c *websocket.Conn, emit func(protocol.Message) bool) {
	for {
		var m protocol.Message
		if ctrlpkg.ReadMessage(c, &m) != nil || !emit(m) {
			return
		}
	}
}

func dialControlWith(t *testing.T, ctx context.Context, a protocol.Assignment, token string, h func(*websocket.Conn, *http.Request)) *ctrlpkg.Connection {
	t.Helper()
	a.ControlURL = testutil.WSURL(testutil.StartWSServer(t, true, h))
	ctrl, err := ctrlpkg.Dial(ctx, a, "child", token)
	must(t, err)
	t.Cleanup(func() { ctrl.Close() })
	return ctrl
}

func startCollectorControl(t *testing.T, buf int) (*ctrlpkg.Connection, chan protocol.Message) {
	t.Helper()
	msgs := make(chan protocol.Message, buf)
	return dialControlWith(t, t.Context(), testutil.ValidAssignment(), "owned-test-control", func(c *websocket.Conn, _ *http.Request) {
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		readWSMessages(c, func(m protocol.Message) bool { msgs <- m; return true })
	}), msgs
}

func startReadLoopHarness(t *testing.T, ctx context.Context, a protocol.Assignment, token string, rt *childRuntime) *websocket.Conn {
	t.Helper()
	accepted := make(chan *websocket.Conn, 1)
	ctrl := dialControlWith(t, ctx, a, token, func(c *websocket.Conn, r *http.Request) {
		if token == "" || r.Header.Get("Authorization") == "Bearer "+token {
			accepted <- c
			<-ctx.Done()
		}
	})
	rt.assignment, rt.control = a, ctrl
	peer := <-accepted
	_ = peer.SetReadDeadline(time.Now().Add(4 * time.Second))
	done := make(chan error, 1)
	go func() { done <- rt.readLoop(ctx, ctrl) }()
	t.Cleanup(func() { ctrl.Close(); peer.Close(); testutil.AwaitErr(t, done, 2*time.Second, "readLoop") })
	return peer
}

type controlPeer struct {
	conn                      *websocket.Conn
	attempt, token, role, uid string
	hello                     protocol.Message
	msgs                      chan protocol.Message
}

func (p controlPeer) send(t *testing.T, m protocol.Message) { t.Helper(); must(t, p.conn.WriteJSON(m)) }
func (p controlPeer) waitMsg(t *testing.T, fn func(protocol.Message) bool) protocol.Message {
	t.Helper()
	return waitMsg(t, p.msgs, fn)
}
func (p controlPeer) httpRequest(t *testing.T, m protocol.Message) httpStreamResult {
	t.Helper()
	m.Type = "http-request"
	p.send(t, m)
	return readHTTPMessages(t, p.msgs, m.StreamID)
}
func (p controlPeer) sendOp(t *testing.T, id, action, data string) protocol.Message {
	t.Helper()
	p.send(t, protocol.Message{Type: "operation-request", OperationID: id, Action: action, Data: data})
	return p.waitMsg(t, func(m protocol.Message) bool { return m.Type == "operation-response" && m.OperationID == id })
}

func startHelloPeerServer(t *testing.T) (*httptest.Server, chan controlPeer) {
	t.Helper()
	peers := make(chan controlPeer, 4)
	return testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		var hello protocol.Message
		for hello.Type != "hello" {
			if conn.ReadJSON(&hello) != nil {
				return
			}
		}
		msgs := make(chan protocol.Message, 128)
		defer close(msgs)
		peers <- controlPeer{conn: conn, attempt: r.Header.Get("X-Kabiro-Runtime-Attempt"), token: r.Header.Get("Authorization"), role: r.Header.Get("X-Kabiro-Connector-Role"), uid: r.Header.Get("X-Kabiro-Runtime-Actor-UID"), hello: hello, msgs: msgs}
		readWSMessages(conn, func(m protocol.Message) bool {
			select {
			case msgs <- m:
			default:
			}
			return true
		})
	}), peers
}

func newProcessManager(t *testing.T, a protocol.Assignment) *processes.Manager {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	mgr := processes.NewManager(ctx, a)
	t.Cleanup(func() { mgr.StopAll(); cancel() })
	return mgr
}

func TestManagedProcessesReadinessTimingAndOpenCodePassword(t *testing.T) {
	a := assignWith(t, []protocol.Channel{{Name: "ide", Kind: "ide"}}, []protocol.Process{
		{Name: "app", Command: []string{"sh", "-c", "trap 'touch terminated; exit 0' TERM INT; touch ready; while :; do sleep 0.1; done"}},
		{Name: "exit7", Command: []string{"sh", "-c", "exit 7"}},
		{Name: "agent", Command: []string{"/kabiro-missing-command"}},
		{Name: "ide", Command: []string{"sh", "-c", "sleep 30"}},
	})
	mgr := newProcessManager(t, a)
	must(t, mgr.StartAll())
	testutil.WaitUntil(t, 3*time.Second, 10*time.Millisecond, func() bool { _, e := os.Stat(filepath.Join(a.WorkspaceFolder, "ready")); return e == nil }, "ready")
	must(t, mgr.Stop("app"))
	_, termErr := os.Stat(filepath.Join(a.WorkspaceFolder, "terminated"))
	_, _, done7 := mgr.State("exit7")
	awaitSig(t, done7, 5*time.Second, "exit7")
	st7, code7, _ := mgr.State("exit7")
	ideSt, _, _ := mgr.State("ide")
	agSt, _, _ := mgr.State("agent")
	check(t, termErr == nil && st7 == "failed" && code7 != nil && *code7 == 7 && ideSt == "running" && agSt == "failed", st7, ideSt, agSt)

	ide := testutil.StatusServer(t, 200)
	for _, tc := range []struct {
		ch              []protocol.Channel
		validate, wantE bool
	}{
		{[]protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1", HealthPath: "/"}, {Name: "ide", Kind: "ide", Target: ide.URL, HealthPath: "/"}}, false, false},
		{[]protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}, {Name: "ide", Kind: "ide", Target: ide.URL, HealthPath: "/"}}, false, false},
		{[]protocol.Channel{{Name: "ide", Kind: "ide"}, {Name: "app", Kind: "app", Target: "http://127.0.0.1:1", HealthPath: "/"}}, true, false},
		{[]protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}}, false, true},
	} {
		ar := testutil.ValidAssignment()
		ar.Channels = tc.ch
		if tc.validate {
			must(t, ar.Validate())
		}
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		check(t, (waitForChannels(ctx, ar, nil) != nil) == tc.wantE, tc.ch)
		cancel()
	}

	s503 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(503)
		_, _ = io.WriteString(w, "owned-private-health-body")
	}))
	defer s503.Close()
	a5 := assignWith(t, []protocol.Channel{{Name: "app", Kind: "app", Target: s503.URL, HealthPath: "/health"}}, []protocol.Process{{Name: "app"}})
	a5.RuntimeEnvironment = map[string]string{"APP_SECRET": "owned-startup-private-value"}
	m5 := processes.NewManager(context.Background(), a5)
	m5.WriteOutput("app", []byte("Error: missing Content configuration; APP_SECRET=owned-startup-private-value\n"))
	ctx5, cancel5 := context.WithTimeout(context.Background(), 100*time.Millisecond)
	e5 := waitForChannels(ctx5, a5, m5)
	cancel5()
	check(t, errors.Is(e5, context.DeadlineExceeded) && strings.Contains(e5.Error(), "HTTP 503") && strings.Contains(e5.Error(), "missing Content configuration") && !strings.Contains(e5.Error(), "owned-startup-private-value") && !strings.Contains(e5.Error(), "owned-private-health-body") && !strings.Contains(e5.Error(), s503.URL), e5)

	single := []protocol.Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"}}
	dual := append(append([]protocol.Channel{}, single...), protocol.Channel{Name: "forms", Kind: "app", Target: "http://forms.invalid", HealthPath: "/ready"})
	for _, tc := range []struct {
		ch             []protocol.Channel
		readyAt        time.Duration
		failForms      bool
		minDur, maxDur time.Duration
		minN           int
	}{
		{single, 50 * time.Millisecond, false, 70 * time.Millisecond, 70 * time.Millisecond, 3},
		{single, 45 * time.Second, false, 45 * time.Second, 45*time.Second + 100*time.Millisecond, 121},
		{dual, 250 * time.Millisecond, false, 270 * time.Millisecond, 270 * time.Millisecond, 1},
		{dual, 400 * time.Second, true, 420 * time.Second, 420 * time.Second, 1},
	} {
		synctest.Test(t, func(t *testing.T) {
			started, n, as := time.Now(), atomic.Int64{}, testutil.ValidAssignment()
			as.Channels = tc.ch
			client := &http.Client{Transport: testutil.RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				n.Add(1)
				if !tc.failForms && time.Since(started) < tc.readyAt {
					return nil, errors.New("connection refused")
				}
				code, body := 200, "ok"
				if tc.failForms && (r.URL.Host != "app.invalid" || time.Since(started) < tc.readyAt) {
					code, body = 503, "private health body"
				}
				return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
			})}
			err, d := waitForChannelsWithClient(context.Background(), as, nil, client), time.Since(started)
			check(t, (tc.failForms && errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), `channel "forms"`) && d == tc.minDur && !strings.Contains(err.Error(), "private health body")) || (!tc.failForms && err == nil && d >= tc.minDur && d <= tc.maxDur && int(n.Load()) >= tc.minN), d, n.Load(), err)
		})
	}

	ap := testutil.ValidAssignment()
	ap.Processes = []protocol.Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "owned-generation-password"}}}
	for _, kind := range []string{"agent", "app", "ide"} {
		req := httptest.NewRequest("GET", "http://127.0.0.1:4096/api/info", nil)
		req.Header.Set("Authorization", "Bearer browser-input")
		authorizeAgentRequest(req, protocol.Channel{Name: "agent", Kind: kind}, ap)
		u, p, ok := req.BasicAuth()
		check(t, (kind == "agent" && ok && u == "opencode" && p == "owned-generation-password") || (kind != "agent" && req.Header.Get("Authorization") == "Bearer browser-input"), kind)
	}
}

func TestDevelopmentChildEarlyChannelsAndTerminalSessions(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	checkout, canceled := t.TempDir(), make(chan struct{}, 1)
	ws := filepath.Join(checkout, "services", "api")
	must(t, os.MkdirAll(ws, 0700))
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/progressive" {
			w.WriteHeader(503)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		canceled <- struct{}{}
	}))
	defer app.Close()
	agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != "opencode" || p != "owned-agent-pw" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"version":"2.3.2"}`)
	}))
	defer agent.Close()

	srv, peers := startHelloPeerServer(t)
	a := assignWith(t,
		[]protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}, {Name: "agent", Kind: "agent", Target: agent.URL, HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}},
		[]protocol.Process{{Name: "agent", Command: []string{"/kabiro-missing-command"}, Env: map[string]string{"OPENCODE_PASSWORD": "owned-agent-pw"}}},
	)
	a.WorkspaceFolder, a.CheckoutFolder, a.ControlURL = ws, checkout, testutil.WSURL(srv)
	ctx, cancel := context.WithCancel(context.Background())
	res := startChild(t, ctx, a, "owned-dev-token")
	t.Cleanup(func() { cancel(); testutil.AwaitErr(t, res, 5*time.Second, "child stop") })
	p := <-peers
	op, ag := p.sendOp(t, "ctx", "file-context", "{}"), p.httpRequest(t, protocol.Message{StreamID: "ag", Channel: "agent", Method: "GET", Path: "/api/info"})
	var obs struct {
		WorkspaceFolder, CheckoutFolder string
		UserID                          int
	}
	check(t, p.token == "Bearer owned-dev-token" && len(p.hello.Channels) == 3 && op.Error == "" && json.Unmarshal([]byte(op.Data), &obs) == nil && obs.WorkspaceFolder == ws && obs.CheckoutFolder == checkout && obs.UserID == os.Geteuid() && ag.status == 200 && ag.body == `{"version":"2.3.2"}`, "dev-child")

	p.send(t, protocol.Message{Type: "websocket-open", Channel: "terminal", StreamID: "pty", Path: "/owned-terminal"})
	check(t, p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "pty" }).Type == "websocket-ready", "pty")
	p.send(t, protocol.Message{Type: "websocket-message", StreamID: "pty", MessageType: websocket.BinaryMessage, Data: b64("printf 'child-pty-%s\\n' ready\n")})
	var ptyOut strings.Builder
	p.waitMsg(t, func(m protocol.Message) bool {
		if m.StreamID == "pty" && m.Type == "websocket-message" {
			b, _ := m.PayloadBytes()
			ptyOut.Write(b)
		}
		return strings.Contains(ptyOut.String(), "child-pty-ready")
	})
	p.send(t, protocol.Message{Type: "http-request", StreamID: "sse", Channel: "app", Method: "GET", Path: "/progressive"})
	cb, _ := p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "sse" && m.Type == "stream-data" }).PayloadBytes()
	p.send(t, protocol.Message{Type: "stream-close", StreamID: "sse"})
	awaitSig(t, canceled, 3*time.Second, "SSE cancel")
	check(t, string(cb) == "data: first\n\n", "sse")

	tCtx, tCancel := context.WithCancel(context.Background())
	msgs := make(chan protocol.Message, 256)
	mgr := terminal.NewManager(tCtx, assignWith(t, nil, nil), func(m protocol.Message) error { msgs <- m; return nil }, func(_, _ byte, id string, d []byte) error {
		msgs <- protocol.Message{Type: "websocket-message", StreamID: id, MessageType: websocket.BinaryMessage, RawData: append([]byte(nil), d...)}
		return nil
	})
	t.Cleanup(func() { mgr.CloseAll(); tCancel() })
	attach := func(s, path string) {
		mgr.Attach(protocol.Message{StreamID: s, Path: path})
		waitMsg(t, msgs, func(m protocol.Message) bool { return m.Type == "websocket-ready" && m.StreamID == s })
	}
	attach("s1", "/term-a")
	first := mgr.Observation()
	_, _ = mgr.Write(protocol.Message{StreamID: "s1", MessageType: websocket.BinaryMessage, RawData: []byte("export KABIRO_REATTACH=ok; printf 'rep-%s\\n' 1\n")})
	waitMsg(t, msgs, func(m protocol.Message) bool {
		return m.StreamID == "s1" && strings.Contains(string(m.RawData), "rep-1")
	})
	check(t, mgr.Detach("s1") && *mgr.Observation().TerminalCount == 1, "detach")
	attach("s2", "/term-a")
	waitMsg(t, msgs, func(m protocol.Message) bool {
		return m.StreamID == "s2" && strings.Contains(string(m.RawData), "rep-1")
	})
	_, _ = mgr.Write(protocol.Message{StreamID: "s2", MessageType: websocket.BinaryMessage, RawData: []byte("printf 'env=%s\\n' \"$KABIRO_REATTACH\"\n")})
	waitMsg(t, msgs, func(m protocol.Message) bool {
		return m.StreamID == "s2" && strings.Contains(string(m.RawData), "env=ok")
	})
	must(t, mgr.Close("term-a"))
	check(t, *mgr.Observation().TerminalCount == 0 && *mgr.Observation().TerminalRevision > *first.TerminalRevision, "close")
	for i := range 8 {
		attach(fmt.Sprintf("ls-%d", i), fmt.Sprintf("/lt-%d", i))
	}
	mgr.Attach(protocol.Message{StreamID: "ninth", Path: "/ninth"})
	waitMsg(t, msgs, func(m protocol.Message) bool {
		return m.Type == "stream-error" && m.StreamID == "ninth" && m.Error == "terminal session limit reached"
	})
	must(t, mgr.Close("lt-0"))
	attach("rep", "/rep")
	mgr.CloseAll()
	check(t, !mgr.Detach("ninth") && *mgr.Observation().TerminalCount == 0, "cap/CloseAll")
}

func TestChildAppAuthorizationCookiesBoundsAndProxySSH(t *testing.T) {
	for i, v := range []string{
		"Bearer isolated-app", "Bearer " + strings.Repeat("x", protocol.MaxAppAuthorizationBytes-7),
		"Bearer " + strings.Repeat("x", protocol.MaxAppAuthorizationBytes-6),
		"Bearer a\r\nX: b", "Bearer a\x00", "Bearer a\tb", "Bearer a\u0100",
	} {
		check(t, protocol.ValidAppAuthorization(v) == (i < 2), v)
	}

	var conns atomic.Int32
	var observed chan *http.Request
	var appDone chan struct{}
	var respCookies []string
	var respCT string
	var respBody []byte
	var lastReq *http.Request
	up := websocket.Upgrader{Subprotocols: []string{"owned-hmr"}, CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/hmr" {
			defer close(appDone)
			observed <- r.Clone(context.Background())
			if c, e := up.Upgrade(w, r, nil); e == nil {
				defer c.Close()
				for k, d, e := c.ReadMessage(); e == nil && c.WriteMessage(k, d) == nil; k, d, e = c.ReadMessage() {
				}
			}
			return
		}
		lastReq = r.Clone(context.Background())
		for _, c := range respCookies {
			w.Header().Add("Set-Cookie", c)
		}
		if respCT != "" {
			w.Header().Set("Content-Type", respCT)
		}
		if respBody != nil {
			_, _ = w.Write(respBody)
		} else {
			w.WriteHeader(204)
		}
	}))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			conns.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()

	wsHdrs := map[string]string{
		"Authorization": "Bearer kabiro", "aUtHoRiZaTiOn": "Bearer alt", "Proxy-Authorization": "Bearer p",
		"Proxy-Connection": "keep-alive", "X-Kabiro-Parent-Token": "p", "X-Kabiro-Connector-Role": "parent",
		"ATE-Target-Actor": "foreign/actor", "Host": "foreign.test", "cookie": "app_session=owned", "X-App": "ordinary", "origin": "http://app.kabiro.invalid",
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rtWS := &childRuntime{streams: make(map[string]*wsStream)}
	rtWS.managers.terminals = terminal.NewManager(ctx, assignWith(t, nil, nil), rtWS.send, rtWS.sendBinary)
	defer rtWS.managers.terminals.CloseAll()
	remote := startReadLoopHarness(t, ctx, assignWith(t, nil, nil), "child-control-only", rtWS)
	for _, tc := range [][4]string{
		{"isolated-app", "app", "app", "Bearer isolated-app"}, {"generic-stripped", "app", "app", ""},
		{"additional-app", "app-forms", "app", "Bearer isolated-app"}, {"CRLF", "app", "app", "Bearer a\r\nX: b"},
		{"agent", "agent", "agent", "Bearer isolated-app"}, {"ide", "ide", "ide", "Bearer isolated-app"},
		{"app-name-not-kind", "app", "agent", "Bearer isolated-app"}, {"undeclared", "app", "app", "Bearer isolated-app"},
		{"terminal-alias", "terminal", "app", "Bearer isolated-app"}, {"language-alias", "language", "app", "Bearer isolated-app"},
	} {
		sid, chName, invalid := "auth-"+tc[0], tc[1], tc[0] != "isolated-app" && tc[0] != "generic-stripped" && tc[0] != "additional-app"
		if tc[0] == "undeclared" {
			chName = "another-app"
		}
		conns.Store(0)
		observed, appDone = make(chan *http.Request, 1), make(chan struct{})
		rtWS.mu.Lock()
		rtWS.assignment = protocol.Assignment{WorkspaceFolder: t.TempDir(), Channels: []protocol.Channel{{Name: chName, Kind: tc[2], Target: srv.URL}}}
		rtWS.mu.Unlock()
		must(t, remote.WriteJSON(protocol.Message{Type: "websocket-open", StreamID: sid, Channel: tc[1], Path: "/hmr?q=original", Protocol: "owned-hmr", AppAuthorization: tc[3], Headers: wsHdrs}))
		var first protocol.Message
		for first.StreamID != sid {
			must(t, ctrlpkg.ReadMessage(remote, &first))
		}
		if invalid {
			check(t, first.Type == "stream-error" && first.Error == "invalid App authorization" && conns.Load() == 0 && *rtWS.managers.terminals.Observation().TerminalCount == 0, tc[0])
			continue
		}
		req := <-observed
		check(t, first.Type == "websocket-ready" && first.Protocol == "owned-hmr" && req.URL.RequestURI() == "/hmr?q=original" && req.Host == strings.TrimPrefix(srv.URL, "http://") && req.Header.Get("Authorization") == tc[3] && req.Header.Get("Cookie") == "app_session=owned" && req.Header.Get("X-App") == "ordinary", tc[0])
		for _, h := range []string{"Proxy-Authorization", "Proxy-Connection", "X-Kabiro-Parent-Token", "X-Kabiro-Connector-Role", "ATE-Target-Actor"} {
			check(t, req.Header.Get(h) == "", tc[0], h)
		}
		if tc[0] == "isolated-app" {
			for _, f := range []struct {
				k  int
				fl byte
				d  []byte
			}{{websocket.TextMessage, protocol.BinaryFlagWSText, []byte("owned text")}, {websocket.BinaryMessage, protocol.BinaryFlagWSBinary, []byte{0, 255, 7}}} {
				wire, _ := protocol.EncodeBinaryFrame(protocol.BinaryOpWebSocketMessage, f.fl, sid, f.d)
				must(t, remote.WriteMessage(websocket.BinaryMessage, wire))
				var echoed protocol.Message
				must(t, ctrlpkg.ReadMessage(remote, &echoed))
				got, _ := echoed.PayloadBytes()
				check(t, echoed.MessageType == f.k && bytes.Equal(got, f.d), tc[0])
			}
		}
		must(t, remote.WriteJSON(protocol.Message{Type: "stream-close", StreamID: sid}))
		awaitSig(t, appDone, 4*time.Second, tc[0])
		check(t, conns.Load() == 1, tc[0])
	}

	ctrl, msgs := startCollectorControl(t, 32)
	rt := &childRuntime{control: ctrl, httpClient: srv.Client()}
	doHTTP := func(kind string, m protocol.Message) httpStreamResult {
		lastReq, rt.assignment = nil, protocol.Assignment{Channels: []protocol.Channel{{Name: m.Channel, Kind: kind, Target: srv.URL}}}
		done := make(chan struct{})
		go func() { defer close(done); rt.handleHTTPRequest(t.Context(), m) }()
		res := readHTTPMessages(t, msgs, m.StreamID)
		<-done
		return res
	}
	for i, tc := range [][3]string{
		{"isolated", "app", "Bearer isolated-app"}, {"stripped", "app", ""}, {"CRLF", "app", "Bearer a\r\nX: b"},
		{"agent", "agent", "Bearer isolated-app"}, {"ide", "ide", "Bearer isolated-app"}, {"source", "source", "Bearer isolated-app"},
	} {
		invalid := i >= 2
		res := doHTTP(tc[1], protocol.Message{StreamID: "h-" + tc[0], Channel: "app", Method: "GET", Path: "/", Headers: map[string]string{"cookie": "app_session=owned", "authorization": "Bearer strip"}, AppAuthorization: tc[2]})
		check(t, (invalid && res.first.Type == "stream-error" && res.errMsg == "invalid App authorization" && lastReq == nil) || (!invalid && res.status == 204 && lastReq.Header.Get("Authorization") == tc[2] && lastReq.Header.Get("Cookie") == "app_session=owned"), tc[0])
	}

	atLimit := make([]string, 128)
	for i := range atLimit {
		atLimit[i] = fmt.Sprintf("s%d=owned", i)
	}
	respBody = []byte("App")
	for _, tc := range []struct {
		name    string
		cookies []string
		invalid bool
	}{
		{"absent", nil, false}, {"separate", []string{"session=owned; Path=/private; HttpOnly", "theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/", "session=; Max-Age=0; Path=/old"}, false},
		{"count-limit", atLimit, false}, {"count-exceeded", append(append([]string{}, atLimit...), "extra=owned"), true},
		{"byte-limit", []string{"large=" + strings.Repeat("x", (64<<10)-6)}, false},
		{"aggregate-exceeded", []string{"first=" + strings.Repeat("x", (32<<10)-6), "other=" + strings.Repeat("x", (32<<10)-5)}, true}, {"empty-header", []string{""}, true},
	} {
		respCookies = tc.cookies
		res := doHTTP("app", protocol.Message{StreamID: "c-" + tc.name, Channel: "app", Method: "GET", Path: "/", Cookies: []string{"response_only=strip"}})
		check(t, lastReq.Header.Get("Cookie") == "" && ((tc.invalid && res.first.Type == "stream-error" && res.errMsg == "invalid channel response cookies" && len(res.first.Cookies) == 0 && len(res.first.Headers) == 0) || (!tc.invalid && res.errMsg == "" && res.status == 200 && reflect.DeepEqual(res.cookies, tc.cookies))), tc.name)
		for name := range res.headers {
			check(t, !strings.EqualFold(name, "Set-Cookie"), tc.name)
		}
	}

	respCookies, respBody = nil, bytes.Repeat([]byte("x"), protocol.MaxResponseBytes+1024)
	for i, tc := range [][4]string{
		{"events", "agent", "/api/event", "text/event-stream; charset=utf-8"}, {"follow-log", "agent", "/api/session/ses_owned/log?follow=true", "text/event-stream"},
		{"finite-log", "agent", "/api/session/ses_owned/log?follow=false", "text/event-stream"}, {"app", "app", "/api/event", "text/event-stream"},
		{"wrong-type", "agent", "/api/event", "application/json"}, {"other-path", "agent", "/api/info", "text/event-stream"},
	} {
		respCT = tc[3]
		res := doHTTP(tc[1], protocol.Message{StreamID: "s-" + tc[0], Channel: "owned", Method: "GET", Path: tc[2]})
		check(t, (i < 2 && res.errMsg == "" && len(res.body) == len(respBody)) || (i >= 2 && res.errMsg != "" && len(res.body) <= protocol.MaxResponseBytes), tc[0])
	}

	respBody, respCT = nil, ""
	for _, kind := range []string{"app", "agent"} {
		for _, auth := range [][2]string{{"owned-app.runtime.localhost:58310", "http"}, {"owned-app.preview.example.test", "https"}, {"[::1]:58310", "http"}} {
			origin, wantHost := auth[1]+"://"+auth[0], strings.TrimPrefix(srv.URL, "http://")
			if kind == "app" {
				wantHost = auth[0]
			}
			_ = doHTTP(kind, protocol.Message{StreamID: "p-" + kind, Channel: "owned", Method: "OPTIONS", Path: "/admin", Headers: map[string]string{"origin": origin, "x-forwarded-host": auth[0], "x-forwarded-proto": auth[1], "host": "bad.invalid"}})
			check(t, lastReq.Host == wantHost && lastReq.Header.Get("Origin") == origin, kind, lastReq.Host)
		}
	}
	for _, hdrs := range []map[string]string{
		{"x-forwarded-host": "user@other.invalid", "x-forwarded-proto": "http"}, {"x-forwarded-host": "app.invalid/path", "x-forwarded-proto": "http"},
		{"x-forwarded-host": "app.invalid\r\ninjected: value", "x-forwarded-proto": "http"}, {"x-forwarded-host": "app.invalid", "x-forwarded-proto": "file"},
		{"x-forwarded-host": "app.invalid"}, {"x-forwarded-proto": "http"},
	} {
		_ = doHTTP("app", protocol.Message{StreamID: "bad-p", Channel: "app", Method: "OPTIONS", Path: "/", Headers: hdrs})
		check(t, lastReq == nil, hdrs)
	}

	sshMgr, err := sshserver.NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(protocol.Message) error { return nil }, nil)
	must(t, err)
	defer sshMgr.CloseAll()
	ch := []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}
	(&childRuntime{assignment: protocol.Assignment{Channels: ch}, managers: childManagers{ssh: sshMgr}}).openWebSocket(ctx, protocol.Message{StreamID: "ssh-app", Channel: "ssh", AppAuthorization: "Bearer app-only"})
	prodRt := childRuntime{assignment: protocol.Assignment{Channels: ch}}
	prodRt.openWebSocket(ctx, protocol.Message{StreamID: "ssh-non-dev", Channel: "ssh"})
	check(t, !sshMgr.Detach("ssh-app") && len(prodRt.streams) == 0, "ssh")

	srvClosed := make(chan struct{})
	upSrv := testutil.StartWSServer(t, false, func(c *websocket.Conn, _ *http.Request) {
		defer close(srvClosed)
		for _, _, e := c.ReadMessage(); e == nil; _, _, e = c.ReadMessage() {
		}
	})
	stream := newWSStream(testutil.DialRawWS(t, upSrv))
	ovRT := &childRuntime{streams: map[string]*wsStream{"stalled": stream}, managers: childManagers{terminals: terminal.NewManager(context.Background(), testutil.ValidAssignment(), func(protocol.Message) error { return nil }, nil)}}
	defer ovRT.managers.terminals.CloseAll()
	msg := protocol.Message{StreamID: "stalled", MessageType: websocket.TextMessage, RawData: []byte("frame")}
	for range childWSWriteQueueSize {
		ovRT.writeWebSocket(msg)
	}
	done := make(chan struct{})
	go func() { defer close(done); ovRT.writeWebSocket(msg) }()
	awaitSig(t, done, time.Second, "overflow")
	awaitSig(t, stream.done, time.Millisecond, "stream done")
	awaitSig(t, srvClosed, 2*time.Second, "srv closed")
}

type blockedLanguageInput struct {
	pipe                 *io.PipeWriter
	started, closed      chan struct{}
	writeOnce, closeOnce sync.Once
}

func (i *blockedLanguageInput) Write(v []byte) (int, error) {
	i.writeOnce.Do(func() { close(i.started) })
	return i.pipe.Write(v)
}
func (i *blockedLanguageInput) Close() error {
	i.closeOnce.Do(func() { close(i.closed) })
	return i.pipe.Close()
}

func TestChildLifecycleLanguageReloadAutoStartAndFork(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	check(t, procutil.RuntimeReloadTimeout == 180*time.Second, "RuntimeReloadTimeout")
	waitContains := func(path, want string) {
		testutil.WaitUntil(t, 5*time.Second, 15*time.Millisecond, func() bool { b, e := os.ReadFile(path); return e == nil && strings.Contains(string(b), want) }, want)
	}
	nopSend := func(protocol.Message) error { return nil }

	// Initial 503 retry -> hello -> reconnect abort -> nil-manager safety + failed-app sanitized startup output.
	a, observed, reqs := assignWith(t, []protocol.Channel{{Name: "ide", Kind: "ide"}}, nil), make(chan protocol.Message, 2), atomic.Int32{}
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if reqs.Add(1) == 1 {
			http.Error(w, "restarting", http.StatusServiceUnavailable)
			return
		}
		if c, e := up.Upgrade(w, r, nil); e == nil {
			defer c.Close()
			readWSMessages(c, func(m protocol.Message) bool { observed <- m; return true })
		}
	}))
	a.ControlURL = testutil.WSURL(srv)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	done := startChild(t, ctx, a, "owned-cap")
	h := waitMsg(t, observed, func(m protocol.Message) bool { return m.Type == "hello" })
	srv.Close()
	time.Sleep(350 * time.Millisecond)
	cancel()
	testutil.AwaitErr(t, done, 5*time.Second, "RunChild exit")
	check(t, h.Role == "child" && h.AttemptID == a.RuntimeAttemptID, "hello")
	nilRT := &childRuntime{streams: make(map[string]*wsStream)}
	nilRT.stopManagers(false, true)
	nilRT.disconnectStreams()
	nilRT.writeWebSocket(protocol.Message{StreamID: "s1"})
	nilRT.openWebSocket(context.Background(), protocol.Message{StreamID: "s1", Channel: "terminal"})

	app503, msgsCh := testutil.StatusServer(t, 503), make(chan []protocol.Message, 1)
	ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel2()
	control := testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) {
		_ = c.SetReadDeadline(time.Now().Add(4 * time.Second))
		var ms []protocol.Message
		readWSMessages(c, func(m protocol.Message) bool { ms = append(ms, m); return !(m.Type == "status" && m.Phase == "failed") })
		msgsCh <- ms
	})
	ver := uint64(1)
	a2 := assignWith(t, []protocol.Channel{{Name: "app", Kind: "app", Target: app503.URL, HealthPath: "/health"}}, []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "printf 'error: missing API_KEY=owned-startup-secret\\n'; exit 7"}}})
	a2.ControlURL, a2.EnvironmentVersion, a2.RuntimeEnvironment = testutil.WSURL(control), &ver, map[string]string{"API_KEY": "owned-startup-secret"}
	err := runChild(ctx2, a2, "owned-startup-token", childOptions{})
	var out strings.Builder
	var failedState, ready bool
	for _, m := range <-msgsCh {
		ready = ready || m.Type == "hello"
		if m.Type == "process-output" && m.Process == "app" {
			b, _ := base64.StdEncoding.DecodeString(m.Data)
			out.Write(b)
		}
		failedState = failedState || (m.Type == "process-state" && m.Process == "app" && m.ProcessState == "failed" && m.ExitCode != nil && *m.ExitCode == 7)
		check(t, !(m.Type == "status" && strings.Contains(m.Error, "owned-startup-secret")), "secret")
	}
	check(t, strings.Contains(out.String(), "error: missing API_KEY=") && failedState && !ready && ctx2.Err() == nil && err != nil && strings.Contains(err.Error(), `process "app"`) && !strings.Contains(err.Error(), "owned-startup-secret"), err)

	// Language stdin backpressure cannot block stream-close.
	ctx3, cancel3 := context.WithCancel(context.Background())
	defer cancel3()
	pr, pw := io.Pipe()
	defer pr.Close()
	langIn := &blockedLanguageInput{pipe: pw, started: make(chan struct{}), closed: make(chan struct{})}
	langMgr := language.NewManager(ctx3, testutil.ValidAssignment(), nopSend, nil)
	langMgr.RegisterSession("owned-language", "workspace-a", "/workspace", exec.Command("unused"), langIn)
	defer langMgr.CloseAll()
	lPeer := startReadLoopHarness(t, ctx3, testutil.ValidAssignment(), "owned-test-control", &childRuntime{managers: childManagers{languages: langMgr}})
	must(t, lPeer.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "owned-language", MessageType: 1, Data: b64(`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"kabiro-workspace://workspace-a/main.ts","languageId":"typescript","version":1,"text":"const n = 1;"}}}`)}))
	awaitSig(t, langIn.started, time.Second, "lang write")
	must(t, lPeer.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "owned-language"}))
	awaitSig(t, langIn.closed, time.Second, "lang close")

	// Prep hash, runtime-reload, hello update, timeout & AutoStart:false lazy HTTP start.
	home, ws := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	lockFile, prepRuns, appStarts := filepath.Join(ws, "package-lock.json"), filepath.Join(ws, "prep-runs"), filepath.Join(ws, "app-starts")
	must(t, os.WriteFile(lockFile, []byte(`{"v":1}`), 0644))
	prep, appSrv1, appSrv2 := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'prep\\n' >> " + prepRuns}}, testutil.StatusServer(t, 200), testutil.StatusServer(t, 200)
	ar := assignWith(t, []protocol.Channel{{Name: "app", Kind: "app", Target: appSrv1.URL, HealthPath: "/health"}}, []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "printf 'v1\\n' >> " + appStarts + "; while :; do sleep 0.1; done"}}})
	ar.RuntimeAttemptID, ar.Generation, ar.WorkspaceFolder = "attempt-reload", 3, ws
	rMgr := newProcessManager(t, ar)
	must(t, rMgr.StartAll())
	rRT := &childRuntime{ctx: ctx3, assignment: ar, preparation: prep, managers: childManagers{processes: rMgr, terminals: terminal.NewManager(ctx3, ar, nopSend, nil), commands: commands.NewManager(ctx3, ar, nopSend)}}
	defer rRT.stopManagers(false, true)
	sk1, e1 := runPreparationIfNeeded(ctx3, ar, prep, "")
	saved, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
	sk2, e2 := runPreparationIfNeeded(ctx3, ar, prep, "")
	_, failErr := runPreparationIfNeeded(ctx3, ar, &nativeProjectPreparation{Command: []string{"sh", "-c", "exit 1"}}, "")
	afterFail, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
	check(t, e1 == nil && !sk1 && len(strings.TrimSpace(string(saved))) == 64 && e2 == nil && sk2 && failErr != nil && string(saved) == string(afterFail), "prep hash")
	waitContains(appStarts, "v1\n")
	reloadOp := func(id, data string) protocol.Message {
		return protocol.Message{Type: "operation-request", OperationID: id, Action: "runtime-reload", Data: data}
	}
	res, err := rRT.handleRuntimeReload(ctx3, reloadOp("r1", fmt.Sprintf(`{"processes":[{"name":"app","command":["sh","-c","printf 'v2\\n' >> %s; while :; do sleep 0.1; done"]}]}`, appStarts)))
	prepData, _ := os.ReadFile(prepRuns)
	check(t, err == nil && res["reloaded"] == true && res["preparationSkipped"] == true && strings.Count(string(prepData), "prep\n") == 1, "reload skip")
	waitContains(appStarts, "v2\n")
	must(t, os.WriteFile(lockFile, []byte(`{"v":2}`), 0644))
	rCtrl, rRec := startCollectorControl(t, 32)
	rRT.setControl(rCtrl)
	rRT.managers.processes.Connect(rCtrl)
	rRT.handleOperation(reloadOp("r2", fmt.Sprintf(`{"processes":[{"name":"app","command":["sh","-c","while :; do sleep 0.1; done"]}],"channels":[{"name":"app","kind":"app","target":%q,"healthPath":"/health"}]}`, appSrv2.URL)))
	var gotHello *protocol.Message
	gotResp := waitMsg(t, rRec, func(m protocol.Message) bool {
		if m.Type == "hello" {
			c := m
			gotHello = &c
		}
		return m.Type == "operation-response" && m.OperationID == "r2"
	})
	prepData, _ = os.ReadFile(prepRuns)
	rRT.preparation = &nativeProjectPreparation{Command: []string{"sh", "-c", "sleep 30"}}
	sCtx, sCancel := context.WithTimeout(ctx3, 150*time.Millisecond)
	defer sCancel()
	_, toErr := rRT.handleRuntimeReload(sCtx, reloadOp("r3", `{}`))
	check(t, gotResp.Error == "" && strings.Count(string(prepData), "prep\n") == 2 && gotHello != nil && gotHello.AttemptID == "attempt-reload" && gotHello.Generation == 3 && gotHello.Channels[0].Target == appSrv2.URL && toErr != nil, "reload")

	lazyDir, falseVal := t.TempDir(), false
	marker := filepath.Join(lazyDir, "lazy-ready")
	lazy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, e := os.Stat(marker); e != nil {
			w.WriteHeader(503)
		} else if r.URL.Path != "/health" {
			_, _ = fmt.Fprint(w, "lazy-app-ready")
		}
	}))
	defer lazy.Close()
	aLazy := assignWith(t, []protocol.Channel{{Name: "app", Kind: "app", Target: appSrv1.URL, HealthPath: "/health"}, {Name: "app-lazy", Kind: "app", Target: lazy.URL, HealthPath: "/health"}}, []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "sleep 30"}}, {Name: "app-lazy", Command: []string{"sh", "-c", "sleep 0.05; touch " + marker + "; exec sleep 30"}, AutoStart: &falseVal}})
	aLazy.WorkspaceFolder = lazyDir
	lCtx, lCancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer lCancel()
	lMgr := newProcessManager(t, aLazy)
	must(t, lMgr.StartAll())
	must(t, waitForChannels(lCtx, aLazy, lMgr))
	st, _, _ := lMgr.State("app-lazy")
	lCtrl, lMsgs := startCollectorControl(t, 16)
	(&childRuntime{ctx: lCtx, assignment: aLazy, managers: childManagers{processes: lMgr}, control: lCtrl, httpClient: lazy.Client()}).handleHTTPRequest(lCtx, protocol.Message{Type: "http-request", StreamID: "lazy-1", Channel: "app-lazy", Method: "GET", Path: "/page"})
	lRes := readHTTPMessages(t, lMsgs, "lazy-1")
	stAfter, _, _ := lMgr.State("app-lazy")
	check(t, st == "stopped" && lRes.status == 200 && lRes.body == "lazy-app-ready" && stAfter == "running", st, stAfter)

	// Actor fork & reconcile end-to-end.
	const uid1, uid2 = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	fWS := t.TempDir()
	envLog := filepath.Join(fWS, "proc-env.log")
	cmd := "printf '%s\\n' \"$KABIRO_FORK_ENV\" >> " + envLog + "; while :; do sleep 0.1; done"
	forkAssign := func(attempt string, gen uint64, uid, ctrlURL, appURL, envVal string) protocol.Assignment {
		fa := testutil.ValidAssignment()
		fa.RuntimeAttemptID, fa.Generation, fa.WorkspaceFolder, fa.ControlURL, fa.RuntimeEnvironment = attempt, gen, fWS, ctrlURL, map[string]string{"KABIRO_FORK_ENV": envVal}
		fa.Channels = []protocol.Channel{{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"}, {Name: "app", Kind: "app", Target: appURL, HealthPath: "/health"}}
		fa.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", cmd}}}
		fa.SetNativeActorUID(uid)
		return fa
	}
	var curUID atomic.Value
	curUID.Store(uid1)
	var forkCalls atomic.Int32
	fSrv, peers := startHelloPeerServer(t)
	fCtx, fCancel := context.WithTimeout(t.Context(), 15*time.Second)
	fDone := make(chan error, 1)
	go func() {
		fDone <- runChild(fCtx, forkAssign("attempt-1", 1, uid1, testutil.WSURL(fSrv), appSrv1.URL, "source-actor"), "token-1", childOptions{
			readActorUID: func() (string, error) { return curUID.Load().(string), nil },
			onFork: func(_ context.Context, newUID string) (protocol.Assignment, string, error) {
				forkCalls.Add(1)
				return forkAssign("attempt-2", 2, newUID, testutil.WSURL(fSrv), appSrv2.URL, "forked-actor"), "token-2", nil
			},
		})
	}()
	t.Cleanup(func() { fCancel(); testutil.AwaitErr(t, fDone, 5*time.Second, "fork stop") })
	waitView := func(p controlPeer, action, id string, pred func(protocol.CommandView) bool, msg string) (last protocol.CommandView) {
		testutil.WaitUntil(t, 5*time.Second, 25*time.Millisecond, func() bool {
			r := p.sendOp(t, fmt.Sprintf("op-%s-%d", action, time.Now().UnixNano()), action, fmt.Sprintf(`{"id":%q}`, id))
			check(t, r.Error == "", action, r.Error)
			must(t, json.Unmarshal([]byte(r.Data), &last))
			return pred(last)
		}, msg)
		return last
	}
	const c1, c2, pty1, pty2 = "10000000-0000-4000-8000-000000000011", "10000000-0000-4000-8000-000000000012", "20000000-0000-4000-8000-000000000011", "20000000-0000-4000-8000-000000000012"
	p1 := <-peers
	must(t, p1.conn.Close())
	p1 = <-peers
	check(t, forkCalls.Load() == 0 && p1.attempt == "attempt-1" && p1.token == "Bearer token-1" && p1.uid == uid1 && p1.sendOp(t, "c1", "command-start", fmt.Sprintf(`{"id":%q,"command":"sleep 30","cwd":%q}`, c1, fWS)).Error == "" && p1.sendOp(t, "p1", "pty-open", fmt.Sprintf(`{"id":%q}`, pty1)).Error == "", "pre-fork")
	curUID.Store(uid2)
	must(t, p1.conn.Close())
	p2 := <-peers
	defer p2.conn.Close()
	appCh, hasApp := (protocol.Assignment{Channels: p2.hello.Channels}).Channel("app")
	inPayload, _ := json.Marshal(terminal.CommandInput{ID: pty2, Input: []byte("printf 'PTY=%s\\n' \"$KABIRO_FORK_ENV\"\n")})
	check(t, forkCalls.Load() == 1 && p2.token == "Bearer token-2" && p2.uid == uid2 && p2.hello.AttemptID == "attempt-2" && p2.hello.Generation == 2 && *p2.hello.TerminalCount == 0 && *p2.hello.CommandCount == 0 && hasApp && appCh.Target == appSrv2.URL && p2.sendOp(t, "old", "command-read", fmt.Sprintf(`{"id":%q}`, c1)).Error != "" && p2.sendOp(t, "c2", "command-start", fmt.Sprintf(`{"id":%q,"command":"printf '%%s' \"$KABIRO_FORK_ENV\"","cwd":%q}`, c2, fWS)).Error == "" && string(waitView(p2, "command-read", c2, func(v protocol.CommandView) bool { return v.State == "exited" }, "c2").Stdout) == "forked-actor" && p2.sendOp(t, "p2", "pty-open", fmt.Sprintf(`{"id":%q}`, pty2)).Error == "" && p2.sendOp(t, "pi", "pty-input", string(inPayload)).Error == "", "forked")
	waitView(p2, "pty-read", pty2, func(v protocol.CommandView) bool { return strings.Contains(string(v.Stdout), "PTY=forked-actor") }, "pty2 env")
	waitContains(envLog, "forked-actor\n")
}
