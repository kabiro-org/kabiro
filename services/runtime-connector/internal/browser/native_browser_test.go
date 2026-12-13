package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	nativeBrowserUnitUID  = "01994a7d-0000-7000-8000-000000000004"
	nativeBrowserOtherUID = "01994a7d-0000-7000-8000-000000000099"
	nativeBrowserUnitURL  = "http://127.0.0.1:3000/"
)

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func awaitChan[T any](t *testing.T, ch <-chan T, msg string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(2 * time.Second):
		t.Fatal(msg)
		var zero T
		return zero
	}
}

func nativeBrowserUnitBootstrap() nativeBrowserBootstrap {
	return nativeBrowserBootstrap{
		Version: 1, AttemptID: "01994a7d-0000-7000-8000-000000000001", Generation: 7, Token: strings.Repeat("b", 64),
		Scope: browserRuntimeRequest{
			SessionID: "01994a7d-0000-7000-8000-000000000002", TurnID: "01994a7d-0000-7000-8000-000000000003",
			OwnerID: strings.Repeat("a", 64), AgentSessionID: "ses_native_browser_unit",
		},
		Apps: []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}},
	}
}

func unitInspectionCtx(b nativeBrowserBootstrap, app string) *browserInspectionContext {
	return &browserInspectionContext{SessionID: b.Scope.SessionID, TurnID: b.Scope.TurnID, AttemptID: b.AttemptID, Generation: b.Generation, App: app, HeadCommit: strings.Repeat("c", 40)}
}

func nativeBrowserUnitOperation(t *testing.T, b nativeBrowserBootstrap, scope browserRuntimeRequest, action string) protocol.Message {
	t.Helper()
	data, err := json.Marshal(scope)
	mustOK(t, err)
	return protocol.Message{Type: "operation-request", OperationID: "01994a7d-0000-7000-8000-000000000005", AttemptID: b.AttemptID, Generation: b.Generation, Action: action, Data: string(data)}
}

type unitDialReq struct {
	headers http.Header
	path    string
	protos  []string
}

func nativeBrowserUnitGateway(t *testing.T) (*nativeBrowserGateway, string, http.Header, func(*testing.T, int, ...func(*unitDialReq)) *websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	b := nativeBrowserUnitBootstrap()
	if err := b.validate(); err != nil {
		cancel()
		t.Fatal(err)
	}
	gw := newNativeBrowserGateway(ctx, b, nativeBrowserUnitUID)
	srv := httptest.NewServer(gw)
	t.Cleanup(func() { gw.mu.Lock(); gw.closing = true; gw.mu.Unlock(); cancel(); srv.Close(); gw.handlers.Wait() })
	addr := "ws" + strings.TrimPrefix(srv.URL, "http")
	baseHeaders := http.Header{
		"Authorization": {"Bearer " + b.Token}, "X-Kabiro-Actor-Uid": {nativeBrowserUnitUID}, "X-Kabiro-Browser-Session": {b.Scope.SessionID},
	}
	dial := func(t *testing.T, status int, muts ...func(*unitDialReq)) *websocket.Conn {
		t.Helper()
		r := unitDialReq{headers: baseHeaders.Clone(), path: nativeBrowserPath, protos: []string{nativeBrowserProtocol}}
		for _, m := range muts {
			m(&r)
		}
		conn, resp, err := (&websocket.Dialer{Subprotocols: r.protos, HandshakeTimeout: 2 * time.Second}).Dial(addr+r.path, r.headers)
		if resp != nil {
			defer resp.Body.Close()
		}
		if status != http.StatusSwitchingProtocols {
			if conn != nil {
				conn.Close()
			}
			checkf(t, err != nil && resp != nil && resp.StatusCode == status, "rejection: status=%v err=%v want %d", resp, err, status)
			return nil
		}
		mustOK(t, err)
		t.Cleanup(func() { conn.Close() })
		check(t, conn.Subprotocol() == nativeBrowserProtocol && resp.Header.Get("X-Kabiro-Actor-Uid") == nativeBrowserUnitUID, "admitted socket lost protocol/identity")
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var hello struct{ Type, ActorUID, SessionID string }
		mustOK(t, conn.ReadJSON(&hello))
		check(t, hello.Type == "browser-connected" && hello.ActorUID == nativeBrowserUnitUID && hello.SessionID == r.headers.Get("X-Kabiro-Browser-Session"), "hello mismatch")
		return conn
	}
	return gw, addr, baseHeaders, dial
}

func TestNativeBrowserGatewayUnitRejectedAdmissionDoesNotConsumeConnection(t *testing.T) {
	b := nativeBrowserUnitBootstrap()
	for _, tc := range []struct {
		name   string
		mutate func(*unitDialReq)
	}{
		{"uid", func(r *unitDialReq) { r.headers.Set("X-Kabiro-Actor-Uid", nativeBrowserOtherUID) }},
		{"token", func(r *unitDialReq) { r.headers.Set("Authorization", "Bearer "+strings.Repeat("c", 64)) }},
		{"session", func(r *unitDialReq) { r.headers.Set("X-Kabiro-Browser-Session", nativeBrowserOtherUID) }},
		{"origin", func(r *unitDialReq) { r.headers.Set("Origin", "https://foreign.test") }},
		{"path", func(r *unitDialReq) { r.path += "/other" }},
		{"query", func(r *unitDialReq) { r.path += "?credential=forbidden" }},
		{"protocol", func(r *unitDialReq) { r.protos = []string{"wrong-protocol"} }},
		{"missing-protocol", func(r *unitDialReq) { r.protos = nil }},
		{"duplicate-authorization", func(r *unitDialReq) { r.headers.Add("Authorization", r.headers.Get("Authorization")) }},
		{"duplicate-uid", func(r *unitDialReq) { r.headers.Add("X-Kabiro-Actor-Uid", nativeBrowserUnitUID) }},
		{"duplicate-session", func(r *unitDialReq) { r.headers.Add("X-Kabiro-Browser-Session", b.Scope.SessionID) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gw, _, _, dial := nativeBrowserUnitGateway(t)
			dial(t, http.StatusForbidden, tc.mutate)
			check(t, !gw.connected.Load(), "rejected admission consumed connection")
			conn := dial(t, http.StatusSwitchingProtocols)
			scope := gw.bootstrap.Scope
			scope.ExpiresAt = time.Now().Add(20 * time.Second)
			op := nativeBrowserUnitOperation(t, gw.bootstrap, scope, "browser-renew")
			mustOK(t, conn.WriteJSON(nativeBrowserFrame{Type: "operation-request", Operation: &op}))
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			var frame nativeBrowserFrame
			mustOK(t, conn.ReadJSON(&frame))
			checkf(t, frame.Type == "operation-response" && frame.Operation != nil && frame.Operation.OperationID == op.OperationID && frame.Operation.Error == "", "renewal failed: %+v", frame.Operation)
		})
	}
}

func TestNativeBrowserGatewayUnitOnlyOneConnectionIncludingAfterDisconnect(t *testing.T) {
	gw, _, _, dial := nativeBrowserUnitGateway(t)
	conn := dial(t, http.StatusSwitchingProtocols)
	dial(t, http.StatusConflict)
	conn.Close()
	gw.handlers.Wait()
	dial(t, http.StatusConflict)
}

func TestNativeBrowserGatewayUnitFailedUpgradeDoesNotConsumeConnection(t *testing.T) {
	gw, addr, headers, dial := nativeBrowserUnitGateway(t)
	req, err := http.NewRequest(http.MethodGet, "http"+strings.TrimPrefix(addr, "ws")+nativeBrowserPath, nil)
	mustOK(t, err)
	req.Header = headers.Clone()
	req.Header.Set("Sec-WebSocket-Protocol", nativeBrowserProtocol)
	resp, err := http.DefaultClient.Do(req)
	mustOK(t, err)
	resp.Body.Close()
	checkf(t, resp.StatusCode == http.StatusBadRequest && !gw.connected.Load(), "failed upgrade status=%d connected=%v", resp.StatusCode, gw.connected.Load())
	dial(t, http.StatusSwitchingProtocols)
}

type nativeBrowserUnitInput struct{ bytes.Buffer }

func (*nativeBrowserUnitInput) Close() error { return nil }

func nativeBrowserUnitWorker(t *testing.T, opened bool) (*nativeBrowserWorker, nativeBrowserBootstrap, *nativeBrowserUnitInput) {
	t.Helper()
	b := nativeBrowserUnitBootstrap()
	w := newNativeBrowserWorker(context.Background(), protocol.Assignment{RuntimeAttemptID: b.AttemptID, Generation: b.Generation, Channels: b.Apps}, b.Scope)
	w.runtime.directory = filepath.Join(t.TempDir(), "not-created")
	in := &nativeBrowserUnitInput{}
	w.startProxy = func(context.Context) (func(), error) { t.Error("unexpected proxy start"); return nil, errors.New("forbidden") }
	w.command = func(context.Context, string, ...string) ([]byte, error) { t.Error("unexpected command"); return nil, errors.New("forbidden") }
	if opened {
		w.runtime.directory, w.runtime.command, w.runtime.input, w.runtime.responses, w.runtime.pageID, w.runtime.app = t.TempDir(), &exec.Cmd{}, in, make(chan browserMCPReply, 4), 7, "web"
	}
	t.Cleanup(func() {
		if err := w.close(); err != nil {
			t.Error(err)
		}
	})
	return w, b, in
}

func callUnitWorker(t *testing.T, w *nativeBrowserWorker, b nativeBrowserBootstrap, ttl time.Duration, action string, tool ...browserToolCall) protocol.Message {
	t.Helper()
	s := b.Scope
	s.ExpiresAt = time.Now().Add(ttl)
	if len(tool) > 0 {
		s.Call = tool[0]
	}
	return w.handle(context.Background(), nativeBrowserUnitOperation(t, b, s, action))
}

func TestNativeBrowserWorkerUnitRenewBeforeFirstCallDoesNotCreateExecution(t *testing.T) {
	w, b, _ := nativeBrowserUnitWorker(t, false)
	for range 2 {
		resp := callUnitWorker(t, w, b, 20*time.Second, "browser-renew")
		checkf(t, resp.Error == "" && resp.Type == "operation-response" && resp.OperationID == "01994a7d-0000-7000-8000-000000000005" && resp.Action == "browser-renew" && resp.Data == "", "renewal failed: %+v", resp)
		_, statErr := os.Stat(w.runtime.directory)
		check(t, w.runtime.command == nil && w.runtime.expiresAt.IsZero() && w.proxyStop == nil && errors.Is(statErr, os.ErrNotExist), "renewal created execution or storage")
	}
}

func TestNativeBrowserWorkerUnitRejectsUnadmittedOrEndedScopeWithoutExecution(t *testing.T) {
	for _, tc := range []struct {
		name  string
		scope func(*browserRuntimeRequest)
		msg   func(*protocol.Message)
		end   string
	}{
		{name: "session", scope: func(s *browserRuntimeRequest) { s.SessionID = nativeBrowserOtherUID }},
		{name: "turn", scope: func(s *browserRuntimeRequest) { s.TurnID = nativeBrowserOtherUID }},
		{name: "owner", scope: func(s *browserRuntimeRequest) { s.OwnerID = strings.Repeat("d", 64) }},
		{name: "agent-session", scope: func(s *browserRuntimeRequest) { s.AgentSessionID = "ses_other" }},
		{name: "expired", scope: func(s *browserRuntimeRequest) { s.ExpiresAt = time.Now().Add(-time.Second) }},
		{name: "excessive-lease", scope: func(s *browserRuntimeRequest) { s.ExpiresAt = time.Now().Add(time.Minute) }},
		{name: "attempt", msg: func(m *protocol.Message) { m.AttemptID = nativeBrowserOtherUID }},
		{name: "generation", msg: func(m *protocol.Message) { m.Generation++ }},
		{name: "operation", msg: func(m *protocol.Message) { m.OperationID = "" }},
		{name: "unknown-field", msg: func(m *protocol.Message) { m.Data = strings.Replace(m.Data, `"ownerId"`, `"unknown"`, 1) }},
		{name: "trailing-json", msg: func(m *protocol.Message) { m.Data += "{}" }},
		{name: "oversize", msg: func(m *protocol.Message) { m.Data = strings.Repeat(" ", 16385) }},
		{name: "caller-cancelled", end: "caller"},
		{name: "worker-cancelled", end: "worker"},
		{name: "unsupported-action", msg: func(m *protocol.Message) { m.Action = "browser-other" }},
		{name: "unopened-snapshot", scope: func(s *browserRuntimeRequest) { s.Call = browserToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)} }, msg: func(m *protocol.Message) { m.Action = "browser-call" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, b, _ := nativeBrowserUnitWorker(t, false)
			scope := b.Scope
			scope.ExpiresAt = time.Now().Add(20 * time.Second)
			if tc.scope != nil {
				tc.scope(&scope)
			}
			msg := nativeBrowserUnitOperation(t, b, scope, "browser-renew")
			if tc.msg != nil {
				tc.msg(&msg)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.end == "caller" {
				cancel()
			} else if tc.end == "worker" {
				w.runtime.cancel()
			}
			resp := w.handle(ctx, msg)
			_, statErr := os.Stat(w.runtime.directory)
			check(t, resp.Error != "" && w.runtime.command == nil && errors.Is(statErr, os.ErrNotExist), "unadmitted op acknowledged or created execution/storage")
		})
	}
}

func TestNativeBrowserWorkerUnitFreshCallsUseOwnedContextAndDoNotRegressRenewal(t *testing.T) {
	w, b, in := nativeBrowserUnitWorker(t, true)
	observations := 0
	w.observe = func(_ context.Context, scope browserRuntimeRequest, app string) (*browserInspectionContext, error) {
		observations++
		if !sameBrowserScope(scope, b.Scope) || scope.ExpiresAt.IsZero() || app != "web" {
			t.Error("observation lost fresh scope")
		}
		return unitInspectionCtx(b, app), nil
	}
	scope := b.Scope
	scope.ExpiresAt, scope.Call = time.Now().Add(20*time.Second), browserToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	for seq := 1; seq <= 2; seq++ {
		w.runtime.responses <- browserMCPReply{ID: seq, Result: json.RawMessage(`{"content":[{"type":"text","text":"Current App snapshot"}],"structuredContent":{"snapshot":{"role":"RootWebArea","url":"http://web.kabiro.invalid/form?private=value#fragment"}}}`)}
		resp := w.handle(context.Background(), nativeBrowserUnitOperation(t, b, scope, "browser-call"))
		check(t, resp.Error == "", resp.Error)
		var res browserMCPContent
		mustOK(t, json.Unmarshal([]byte(resp.Data), &res))
		checkf(t, !res.IsError && res.StructuredContent != nil && res.StructuredContent.App == "web" && res.StructuredContent.HeadCommit == strings.Repeat("c", 40) && res.StructuredContent.Page == "/form", "call mismatch: %s", resp.Data)
		if seq == 1 {
			renewal := scope
			renewal.ExpiresAt = time.Now().Add(25 * time.Second)
			r := w.handle(context.Background(), nativeBrowserUnitOperation(t, b, renewal, "browser-renew"))
			check(t, r.Error == "" && w.runtime.expiresAt.Equal(renewal.ExpiresAt), "renewal failed", r.Error)
		}
	}
	check(t, observations == 2 && w.runtime.expiresAt.After(scope.ExpiresAt), "lease regressed or observations skipped")
	dec := json.NewDecoder(&in.Buffer)
	for seq := 1; seq <= 2; seq++ {
		var req struct {
			ID     int
			Method string
			Params struct {
				Name      string
				Arguments struct{ PageID int }
			}
		}
		check(t, dec.Decode(&req) == nil && req.ID == seq && req.Method == "tools/call" && req.Params.Name == "take_snapshot" && req.Params.Arguments.PageID == 7, "MCP dispatch changed")
	}
}

func TestNativeBrowserWorkerUnitHTTPObservationDoesNotDispatchMCP(t *testing.T) {
	for _, unavail := range []bool{false, true} {
		t.Run(map[bool]string{false: "observed", true: "unavailable"}[unavail], func(t *testing.T) {
			w, b, in := nativeBrowserUnitWorker(t, true)
			reads, obs := 0, 0
			w.httpRead = func(ctx context.Context, app string, after uint64) (json.RawMessage, error) {
				reads++
				if ctx.Err() != nil || app != "web" || after != 3 {
					t.Error("HTTP read changed App/cursor")
				}
				if unavail {
					return nil, errors.New("private upstream diagnostic")
				}
				return json.RawMessage(`{"content":[{"type":"text","text":"bounded HTTP metadata"}]}`), nil
			}
			w.observe = func(context.Context, browserRuntimeRequest, string) (*browserInspectionContext, error) {
				obs++
				return unitInspectionCtx(b, "web"), nil
			}
			resp := callUnitWorker(t, w, b, 20*time.Second, "browser-call", browserToolCall{Name: "browser_http_observations", Arguments: json.RawMessage(`{"after":3}`)})
			check(t, resp.Error == "" && reads == 1 && in.Len() == 0 && w.runtime.sequence == 0, "HTTP observation dispatched MCP or failed", resp.Error)
			if unavail {
				check(t, strings.Contains(resp.Data, `"isError":true`) && strings.Contains(resp.Data, "No App request ran") && !strings.Contains(resp.Data, "private upstream diagnostic") && obs == 0, "unavailable leaked diagnostic or fabricated success")
			} else {
				check(t, strings.Contains(resp.Data, "bounded HTTP metadata") && obs == 1, "local HTTP observation lost context")
			}
		})
	}
}

func TestNativeBrowserWorkerUnitCloseAfterExpiryIsIdempotent(t *testing.T) {
	w, b, _ := nativeBrowserUnitWorker(t, true)
	for range 2 {
		check(t, callUnitWorker(t, w, b, -time.Second, "browser-close").Error == "", "close after expiry failed")
	}
	check(t, w.runtime.closed && w.runtime.ctx.Err() != nil, "owned close did not end execution")
}

type stubDesktopDriver struct{ calls int }

func (*stubDesktopDriver) Name() string    { return "stub" }
func (*stubDesktopDriver) Available() bool { return true }
func (s *stubDesktopDriver) Execute(context.Context, string, json.RawMessage) ([]byte, error) {
	s.calls++
	return []byte(`{"ok":true}`), nil
}

func TestNativeBrowserWorkerUnitCallDesktopRenewsAuthority(t *testing.T) {
	w, b, _ := nativeBrowserUnitWorker(t, true)
	drv := &stubDesktopDriver{}
	w.runtime.desktopDriver = drv
	scope := b.Scope
	scope.ExpiresAt, scope.Call = time.Now().Add(20*time.Second), browserToolCall{Name: "desktop_snapshot", Arguments: json.RawMessage(`{}`)}
	r := w.handle(context.Background(), nativeBrowserUnitOperation(t, b, scope, "desktop-call"))
	checkf(t, r.Error == "" && drv.calls == 1 && w.runtime.expiresAt.Equal(scope.ExpiresAt), "desktop-call failed: err=%q calls=%d", r.Error, drv.calls)
	w.runtime.authority.Lock()
	w.runtime.expiresAt = time.Now().Add(-time.Second)
	w.runtime.authority.Unlock()
	exp := w.handle(context.Background(), nativeBrowserUnitOperation(t, b, scope, "desktop-call"))
	checkf(t, exp.Error != "" && drv.calls == 1, "desktop-call ran after expiry: err=%q calls=%d", exp.Error, drv.calls)
}

type nativeBrowserUnitTrip struct {
	response *http.Response
	err      error
}

type nativeBrowserUnitObs struct {
	value *browserInspectionContext
	err   error
}

type nativeBrowserUnitPeer struct {
	peer   *nativeBrowserPeer
	remote *websocket.Conn
	jobs   sync.WaitGroup
}

type nativeBrowserUnitWriteGate struct {
	net.Conn
	mu   sync.Mutex
	next <-chan struct{}
}

func (g *nativeBrowserUnitWriteGate) Write(data []byte) (int, error) {
	n, err := g.Conn.Write(data)
	g.mu.Lock()
	resume := g.next
	g.next = nil
	g.mu.Unlock()
	if resume != nil {
		<-resume
	}
	return n, err
}

func (g *nativeBrowserUnitWriteGate) pauseNextWrite(t *testing.T) func() {
	t.Helper()
	release := make(chan struct{})
	g.mu.Lock()
	g.next = release
	g.mu.Unlock()
	var once sync.Once
	resume := func() { once.Do(func() { close(release) }) }
	t.Cleanup(resume)
	return resume
}

func newNativeBrowserUnitPeer(t *testing.T, gates ...*nativeBrowserUnitWriteGate) *nativeBrowserUnitPeer {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	conns, release := make(chan *websocket.Conn, 1), make(chan struct{})
	var handlers sync.WaitGroup
	up := websocket.Upgrader{Subprotocols: []string{nativeBrowserProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlers.Add(1)
		defer handlers.Done()
		if c, err := up.Upgrade(w, r, nil); err == nil {
			defer c.Close()
			conns <- c
			<-release
		}
	}))
	f := &nativeBrowserUnitPeer{}
	t.Cleanup(func() {
		cancel()
		if f.peer != nil {
			f.peer.close()
		}
		if f.remote != nil {
			f.remote.Close()
		}
		close(release)
		srv.Close()
		handlers.Wait()
		f.jobs.Wait()
	})
	dialer := websocket.Dialer{Subprotocols: []string{nativeBrowserProtocol}, HandshakeTimeout: 2 * time.Second}
	if len(gates) > 0 && gates[0] != nil {
		gate := gates[0]
		dialer.NetDialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			gate.Conn = c
			return gate, nil
		}
	}
	conn, resp, err := dialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if resp != nil {
		resp.Body.Close()
	}
	mustOK(t, err)
	f.remote = <-conns
	b := nativeBrowserUnitBootstrap()
	f.peer, err = newNativeBrowserPeer(ctx, conn, b.Scope, b.Apps)
	if err != nil {
		conn.Close()
		t.Fatal(err)
	}
	return f
}

func (f *nativeBrowserUnitPeer) roundTrip(req *http.Request) <-chan nativeBrowserUnitTrip {
	res := make(chan nativeBrowserUnitTrip, 1)
	f.jobs.Add(1)
	go func() { defer f.jobs.Done(); r, err := f.peer.RoundTrip(req); res <- nativeBrowserUnitTrip{r, err} }()
	return res
}

func (f *nativeBrowserUnitPeer) observe(ctx context.Context, scope browserRuntimeRequest, app string) <-chan nativeBrowserUnitObs {
	res := make(chan nativeBrowserUnitObs, 1)
	f.jobs.Add(1)
	go func() { defer f.jobs.Done(); v, err := f.peer.observation(ctx, scope, app); res <- nativeBrowserUnitObs{v, err} }()
	return res
}

func (f *nativeBrowserUnitPeer) frame(t *testing.T) nativeBrowserFrame {
	t.Helper()
	_ = f.remote.SetReadDeadline(time.Now().Add(2 * time.Second))
	var frame nativeBrowserFrame
	mustOK(t, f.remote.ReadJSON(&frame))
	return frame
}

func (f *nativeBrowserUnitPeer) receive(t *testing.T, frames ...nativeBrowserFrame) {
	t.Helper()
	for _, fr := range frames {
		mustOK(t, f.peer.receive(fr))
	}
}

func (f *nativeBrowserUnitPeer) noPending(t *testing.T) {
	t.Helper()
	f.peer.mu.Lock()
	n := len(f.peer.pending)
	f.peer.mu.Unlock()
	check(t, n == 0, "native Browser operation retained pending state")
}

func (f *nativeBrowserUnitPeer) openApp(t *testing.T, method, addr string, body io.Reader, status int, headers http.Header) (nativeBrowserFrame, *http.Response) {
	t.Helper()
	res := f.roundTrip(peerHTTPRequest(t, method, addr, body))
	req := f.frame(t)
	f.receive(t, nativeBrowserFrame{Type: "app-head", ID: req.ID, Status: status, Headers: headers})
	resp := awaitChan(t, res, "native Browser HTTP operation did not settle")
	mustOK(t, resp.err)
	t.Cleanup(func() { resp.response.Body.Close() })
	return req, resp.response
}

func peerHTTPRequest(t *testing.T, method, addr string, body io.Reader) *http.Request {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, method, addr, body)
	mustOK(t, err)
	return req
}

func TestNativeBrowserPeerUnitWebSocketLoopbackTextBinaryAndCancellation(t *testing.T) {
	for _, ended := range []string{"request", "control", "authority", "upstream"} {
		t.Run(ended, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			f.jobs.Add(2)
			go func() {
				defer f.jobs.Done()
				for {
					var frame nativeBrowserFrame
					if f.peer.connection.ReadJSON(&frame) != nil || f.peer.receive(frame) != nil {
						f.peer.close()
						return
					}
				}
			}()
			opened, cancelled := make(chan nativeBrowserFrame, 1), make(chan struct{})
			go func() {
				defer f.jobs.Done()
				defer close(cancelled)
				for {
					var frame nativeBrowserFrame
					if f.remote.ReadJSON(&frame) != nil || frame.Type == "relay-cancel" {
						return
					}
					switch frame.Type {
					case "app-socket-open":
						opened <- frame
						if f.remote.WriteJSON(nativeBrowserFrame{Type: "app-socket-ready", ID: frame.ID, Protocol: "owned-app"}) != nil {
							return
						}
					case "app-socket-message":
						if frame.Scope == nil || !sameBrowserScope(*frame.Scope, f.peer.scope) {
							return
						}
						if ended == "upstream" && frame.Data == b64([]byte("finish")) {
							_ = f.remote.WriteJSON(nativeBrowserFrame{Type: "app-socket-message", ID: frame.ID, MessageType: 1, Data: b64([]byte("last frame"))})
							_ = f.remote.WriteJSON(nativeBrowserFrame{Type: "app-socket-close", ID: frame.ID})
							return
						}
						if f.remote.WriteJSON(frame) != nil {
							return
						}
					default:
						return
					}
				}
			}()
			ctx, cancel := context.WithCancel(f.peer.ctx)
			defer cancel()
			proxy, err := newNativeBrowserAppProxy(ctx, nativeBrowserUnitBootstrap().Apps, f.peer)
			mustOK(t, err)
			defer proxy.close()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				r.URL.Scheme, r.URL.Host = "http", "web.kabiro.invalid"
				proxy.ServeHTTP(w, r)
			}))
			defer srv.Close()
			conn, resp, err := (&websocket.Dialer{Subprotocols: []string{"owned-app"}, EnableCompression: true}).Dial(
				"ws"+strings.TrimPrefix(srv.URL, "http")+"/hmr?q=original",
				http.Header{"Authorization": {"Bearer isolated-app"}, "Cookie": {"session=app-only"}, "Origin": {"http://web.kabiro.invalid"}})
			if resp != nil {
				defer resp.Body.Close()
			}
			mustOK(t, err)
			defer conn.Close()
			frame := <-opened
			check(t, frame.App == "web" && frame.Path == "/hmr?q=original" && frame.Headers.Get("Authorization") == "Bearer isolated-app" && frame.Headers.Get("Cookie") == "session=app-only" && frame.Scope != nil && sameBrowserScope(*frame.Scope, f.peer.scope) && conn.Subprotocol() == "owned-app", "upgrade changed scope/headers")
			readWS := func() (int, string, error) {
				_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
				k, d, err := conn.ReadMessage()
				return k, string(d), err
			}
			for _, kind := range []int{websocket.TextMessage, websocket.BinaryMessage} {
				for _, payload := range [][]byte{[]byte("original text"), {0, 255, 1}, {}} {
					if kind == websocket.TextMessage && len(payload) > 0 && payload[0] == 0 {
						continue
					}
					mustOK(t, conn.WriteMessage(kind, payload))
					gotKind, data, err := readWS()
					check(t, err == nil && gotKind == kind && data == string(payload), "WebSocket frame changed", gotKind, err)
				}
			}
			switch ended {
			case "request":
				conn.Close()
			case "control":
				f.peer.close()
			case "authority":
				cancel()
			case "upstream":
				mustOK(t, conn.WriteMessage(websocket.TextMessage, []byte("finish")))
				k, data, err := readWS()
				check(t, err == nil && k == websocket.TextMessage && data == "last frame", "upstream close lost final frame", err)
			}
			if ended != "request" {
				_, _, err := readWS()
				check(t, err != nil, "ended authority retained WebSocket")
			}
			awaitSig(t, cancelled, 2*time.Second, "ended upgrade retained relay")
		})
	}
}

func TestNativeBrowserPeerUnitWebSocketOutputBounds(t *testing.T) {
	for _, tc := range []struct {
		name              string
		skipReady, closes bool
		count             int
		mutate            func(*nativeBrowserFrame, *nativeBrowserPending)
	}{
		{name: "frame", mutate: func(fr *nativeBrowserFrame, _ *nativeBrowserPending) { fr.Data = b64(make([]byte, (64<<10)+1)) }},
		{name: "queue", count: 17, closes: true},
		{name: "total", closes: true, mutate: func(_ *nativeBrowserFrame, p *nativeBrowserPending) { p.bytes = protocol.MaxResponseBytes }},
		{name: "kind", mutate: func(fr *nativeBrowserFrame, _ *nativeBrowserPending) { fr.MessageType = 3 }},
		{name: "before-ready", skipReady: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			pending, release, err := f.peer.request(context.Background(), nativeBrowserFrame{Type: "app-socket-open", App: "web"})
			mustOK(t, err)
			defer release()
			req := f.frame(t)
			if !tc.skipReady {
				f.receive(t, nativeBrowserFrame{Type: "app-socket-ready", ID: req.ID})
			}
			frame := nativeBrowserFrame{Type: "app-socket-message", ID: req.ID, MessageType: 2, Data: "eA=="}
			if tc.mutate != nil {
				tc.mutate(&frame, pending)
			}
			for range max(tc.count, 1) {
				err = f.peer.receive(frame)
			}
			if tc.closes {
				awaitSig(t, pending.done, time.Millisecond, "unbounded App WebSocket output")
			} else {
				check(t, err != nil, "invalid App WebSocket output admitted")
			}
		})
	}
}

func TestNativeBrowserPeerUnitStreamsAndDemultiplexesOwnedAppAndInspection(t *testing.T) {
	f := newNativeBrowserUnitPeer(t)
	req := peerHTTPRequest(t, http.MethodPost, "http://127.0.0.1:3000/forms?q=a%2Fb", strings.NewReader("owned-body"))
	req.Header = http.Header{"Authorization": {"Bearer app-only"}, "Cookie": {"session=owned"}, "X-App": {"first", "second"}}
	httpRes := f.roundTrip(req)
	app := f.frame(t)
	payload, err := base64.StdEncoding.DecodeString(app.Data)
	b := nativeBrowserUnitBootstrap()
	check(t, err == nil && string(payload) == "owned-body" && app.Type == "app-request" && app.App == "web" && app.Method == "POST" && app.Path == "/forms?q=a%2Fb" && app.Scope != nil && sameBrowserScope(*app.Scope, b.Scope) && app.Scope.ExpiresAt.IsZero() && reflect.DeepEqual(app.Headers, req.Header) && protocol.UUIDPattern.MatchString(app.ID), "App relay changed target/scope/headers/body")
	observed := f.observe(context.Background(), b.Scope, "web")
	insp := f.frame(t)
	check(t, insp.Type == "inspection-request" && insp.App == "web" && insp.ID != app.ID && insp.Scope != nil && sameBrowserScope(*insp.Scope, b.Scope), "inspection identity mismatch")
	wantCtx := unitInspectionCtx(b, "web")
	headers := http.Header{"Content-Type": {"text/plain"}, "X-App": {"first", "second"}, "Set-Cookie": {"session=owned; Path=/private; HttpOnly", "theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/"}}
	f.receive(t,
		nativeBrowserFrame{Type: "relay-error", ID: "unknown", Error: "unrelated"},
		nativeBrowserFrame{Type: "inspection-context", ID: insp.ID, Context: wantCtx},
		nativeBrowserFrame{Type: "app-head", ID: app.ID, Status: 201, Headers: headers},
	)
	resp := awaitChan(t, httpRes, "native Browser HTTP operation did not settle")
	check(t, resp.err == nil && resp.response != nil && resp.response.StatusCode == 201 && reflect.DeepEqual(resp.response.Header, headers), "App headers mismatch", resp.err)
	defer resp.response.Body.Close()
	f.receive(t,
		nativeBrowserFrame{Type: "app-data", ID: app.ID, Data: b64([]byte("first-"))},
		nativeBrowserFrame{Type: "app-data", ID: app.ID, Data: b64([]byte("final"))},
		nativeBrowserFrame{Type: "app-end", ID: app.ID},
	)
	var body strings.Builder
	for buf := make([]byte, 1); ; {
		n, err := resp.response.Body.Read(buf)
		body.Write(buf[:n])
		if errors.Is(err, io.EOF) {
			break
		}
		mustOK(t, err)
	}
	check(t, body.String() == "first-final", "lost final buffered data", body.String())
	obs := awaitChan(t, observed, "inspection did not settle")
	check(t, obs.err == nil && reflect.DeepEqual(obs.value, wantCtx), "inspection crossed stream", obs.err)
	resp.response.Body.Close()
	f.noPending(t)
}

func TestNativeBrowserPeerUnitCanonicalizesLowercaseResponseHeaders(t *testing.T) {
	f := newNativeBrowserUnitPeer(t)
	cookies := []string{"session=owned; Path=/private; HttpOnly", "theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/"}
	req, resp := f.openApp(t, "GET", nativeBrowserUnitURL, nil, 200, http.Header{"content-type": {"text/plain"}, "set-cookie": cookies, "x-app": {"first", "second"}})
	want := http.Header{"Content-Type": {"text/plain"}, "Set-Cookie": cookies, "X-App": {"first", "second"}}
	check(t, reflect.DeepEqual(resp.Header, want) && resp.Header.Get("Content-Type") == "text/plain" && reflect.DeepEqual(resp.Header.Values("Set-Cookie"), cookies), "canonical lookup lost")
	f.receive(t, nativeBrowserFrame{Type: "app-end", ID: req.ID})
	data, err := io.ReadAll(resp.Body)
	check(t, err == nil && len(data) == 0, "empty response did not end", err)
	resp.Body.Close()
	f.noPending(t)
}

func TestNativeBrowserPeerUnitProxyRelaysReadsAndWrites(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			proxy, err := newNativeBrowserAppProxy(f.peer.ctx, nativeBrowserUnitBootstrap().Apps, f.peer)
			mustOK(t, err)
			t.Cleanup(proxy.close)
			replied := make(chan error, 1)
			f.jobs.Add(1)
			go func() {
				defer f.jobs.Done()
				_ = f.remote.SetReadDeadline(time.Now().Add(time.Second))
				var req nativeBrowserFrame
				if err := f.remote.ReadJSON(&req); err != nil {
					replied <- err
					return
				}
				if req.Type != "app-request" || req.Method != method || req.App != "web" || req.Path != "/screen?q=owned" {
					replied <- errors.New("request mismatch")
					return
				}
				frames := []nativeBrowserFrame{{Type: "app-head", ID: req.ID, Status: 200, Headers: http.Header{"Content-Type": {"text/plain"}}}}
				if method != http.MethodHead {
					frames = append(frames, nativeBrowserFrame{Type: "app-data", ID: req.ID, Data: b64([]byte("original App response"))})
				}
				frames = append(frames, nativeBrowserFrame{Type: "app-end", ID: req.ID})
				for _, frame := range frames {
					if err := f.peer.receive(frame); err != nil {
						replied <- err
						return
					}
				}
				replied <- nil
			}()
			rec := httptest.NewRecorder()
			proxy.ServeHTTP(rec, httptest.NewRequest(method, "http://web.kabiro.invalid/screen?q=owned", nil))
			err = <-replied
			checkf(t, rec.Code == http.StatusOK && err == nil, "%s failed: HTTP %d body=%q err=%v", method, rec.Code, rec.Body.String(), err)
			check(t, method == http.MethodHead || rec.Body.String() == "original App response", "lost response body")
			f.noPending(t)
		})
	}
}

func TestNativeBrowserPeerUnitFastBufferedHeadAndEnd(t *testing.T) {
	cookies := []string{"session=owned; Path=/; HttpOnly", "init=ready; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/"}
	for _, tc := range []struct {
		name, method string
		status       int
		chunks       []string
	}{
		{"204-no-body", http.MethodGet, http.StatusNoContent, nil},
		{"head-no-body", http.MethodHead, http.StatusOK, nil},
		{"small-body", http.MethodGet, http.StatusOK, []string{"small-", "final"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gate := &nativeBrowserUnitWriteGate{}
			f := newNativeBrowserUnitPeer(t, gate)
			const attempts = 64
			lost := 0
			var firstErr error
			for i := range attempts {
				resume := gate.pauseNextWrite(t)
				res := f.roundTrip(peerHTTPRequest(t, tc.method, "http://127.0.0.1:3000/init", nil))
				req := f.frame(t)
				check(t, req.Type == "app-request" && req.Method == tc.method, "wrong request")
				f.receive(t, nativeBrowserFrame{Type: "app-head", ID: req.ID, Status: tc.status, Headers: http.Header{"set-cookie": cookies, "x-app": {"ready"}}})
				for _, chunk := range tc.chunks {
					f.receive(t, nativeBrowserFrame{Type: "app-data", ID: req.ID, Data: b64([]byte(chunk))})
				}
				f.receive(t, nativeBrowserFrame{Type: "app-end", ID: req.ID})
				f.peer.mu.Lock()
				pending := f.peer.pending[req.ID]
				f.peer.mu.Unlock()
				check(t, pending != nil && len(pending.first) == 1 && len(pending.data) == len(tc.chunks), "did not buffer complete response")
				awaitSig(t, pending.done, time.Millisecond, "did not end before resume")
				resume()
				resp := awaitChan(t, res, "native Browser HTTP operation did not settle")
				if resp.err != nil {
					lost++
					if firstErr == nil {
						firstErr = resp.err
					}
					if resp.response != nil {
						resp.response.Body.Close()
						t.Fatal("failed RoundTrip exposed response")
					}
				} else {
					data, err := io.ReadAll(resp.response.Body)
					resp.response.Body.Close()
					checkf(t, err == nil && string(data) == strings.Join(tc.chunks, "") && resp.response.StatusCode == tc.status && resp.response.Header.Get("X-App") == "ready" && reflect.DeepEqual(resp.response.Header.Values("Set-Cookie"), cookies), "iter %d mismatch: %q %v", i, data, err)
				}
				c := f.frame(t)
				check(t, c.Type == "relay-cancel" && c.ID == req.ID, "completed response did not release relay")
				f.noPending(t)
			}
			checkf(t, lost == 0, "discarded buffered app-head on %d/%d attempts: %v", lost, attempts, firstErr)
		})
	}
}

func TestNativeBrowserPeerUnitAcceptsExactRequestAndDataFrameBounds(t *testing.T) {
	f := newNativeBrowserUnitPeer(t)
	frame, resp := f.openApp(t, "POST", "http://127.0.0.1:3000/submit", strings.NewReader(strings.Repeat("x", maxBrowserRequestBytes)), 200, nil)
	body, err := base64.StdEncoding.DecodeString(frame.Data)
	check(t, err == nil && len(body) == maxBrowserRequestBytes, "request truncated at bound", err)
	chunk := strings.Repeat("y", 64<<10)
	f.receive(t, nativeBrowserFrame{Type: "app-data", ID: frame.ID, Data: b64([]byte(chunk))}, nativeBrowserFrame{Type: "app-end", ID: frame.ID})
	data, err := io.ReadAll(resp.Body)
	check(t, err == nil && string(data) == chunk, "response truncated at bound", err)
}

func TestNativeBrowserPeerUnitConstructorKeepsOnlyUniqueDeclaredAppTargets(t *testing.T) {
	for _, tc := range []struct {
		name     string
		channels []protocol.Channel
	}{
		{"non-app", []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096"}}},
		{"external-target", []protocol.Channel{{Name: "web", Kind: "app", Target: "http://foreign.test:3000"}}},
		{"duplicate-loopback-port", []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "other", Kind: "app", Target: "http://localhost:3000"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			if peer, err := newNativeBrowserPeer(context.Background(), f.peer.connection, nativeBrowserUnitBootstrap().Scope, tc.channels); err == nil || peer != nil {
				if peer != nil {
					peer.close()
				}
				t.Fatal("relay constructor admitted non-App or aliased destination")
			}
		})
	}
}

func TestNativeBrowserPeerUnitRejectsForeignTargetsAndUnsupportedRequests(t *testing.T) {
	const unsup = "not a supported declared App request"
	for _, tc := range []struct {
		name, method, addr, want string
		mutate                   func(*http.Request) *http.Request
	}{
		{"host", "GET", "http://foreign.test:3000/", unsup, nil},
		{"port", "GET", "http://127.0.0.1:3001/", unsup, nil},
		{"scheme", "GET", "https://127.0.0.1:3000/", unsup, nil},
		{"userinfo", "GET", "http://user:password@127.0.0.1:3000/", unsup, nil},
		{"connect", http.MethodConnect, nativeBrowserUnitURL, unsup, nil},
		{"upgrade", "GET", nativeBrowserUnitURL, unsup, func(r *http.Request) *http.Request { r.Header.Set("Upgrade", "websocket"); return r }},
		{"headers", "GET", nativeBrowserUnitURL, unsup, func(r *http.Request) *http.Request { r.Header["Bad Header"] = []string{"owned"}; return r }},
		{"body", "GET", nativeBrowserUnitURL, "request exceeds its bound", func(r *http.Request) *http.Request {
			r.Body = io.NopCloser(strings.NewReader(strings.Repeat("x", maxBrowserRequestBytes+1)))
			return r
		}},
		{"cancelled", "GET", nativeBrowserUnitURL, "authority ended", func(r *http.Request) *http.Request {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			return r.WithContext(ctx)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			req := peerHTTPRequest(t, tc.method, tc.addr, nil)
			if tc.mutate != nil {
				req = tc.mutate(req)
			}
			resp, err := f.peer.RoundTrip(req)
			check(t, resp == nil && err != nil && strings.Contains(err.Error(), tc.want), "unsupported request not rejected", err)
			f.noPending(t)
		})
	}
}

func TestNativeBrowserPeerUnitHeaderWireBounds(t *testing.T) {
	tooMany := make(http.Header)
	for i := range 129 {
		tooMany["X-"+strings.Repeat("a", i+1)] = []string{"owned"}
	}
	values := strings.Split(strings.Repeat("owned,", 65), ",")[:65]
	for _, tc := range []struct {
		name    string
		headers http.Header
		valid   bool
	}{
		{"multi-value-and-expiry", http.Header{"Set-Cookie": {"one=owned", "two=owned; Expires=Wed, 21 Oct 2037 07:28:00 GMT"}}, true},
		{"horizontal-tab-and-obs-text", http.Header{"X": {"owned\t\xff"}}, true},
		{"byte-limit", http.Header{"X": {strings.Repeat("x", (64<<10)-1)}}, true},
		{"byte-overflow", http.Header{"X": {strings.Repeat("x", 64<<10)}}, false},
		{"value-count-limit", http.Header{"X": values[:64]}, true},
		{"value-count-overflow", http.Header{"X": values}, false},
		{"header-count-overflow", tooMany, false},
		{"empty-name", http.Header{"": {"owned"}}, false},
		{"name-space", http.Header{"Bad Name": {"owned"}}, false},
		{"name-control", http.Header{"X-\x01": {"owned"}}, false},
		{"name-DEL", http.Header{"X-\x7f": {"owned"}}, false},
		{"name-non-ASCII", http.Header{"X-\u00e4": {"owned"}}, false},
		{"value-CRLF", http.Header{"X": {"owned\r\nInjected: true"}}, false},
		{"value-NUL", http.Header{"X": {"owned\x00"}}, false},
		{"value-control", http.Header{"X": {"owned\x1f"}}, false},
		{"value-DEL", http.Header{"X": {"owned\x7f"}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			check(t, validNativeBrowserHeaders(tc.headers) == tc.valid, "header validation lost wire bounds")
		})
	}
}

func TestNativeBrowserPeerUnitRejectsInvalidOrRepeatedResponseFrames(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		afterHead, rejectRecv bool
		frame                 nativeBrowserFrame
	}{
		{"data-before-head", false, true, nativeBrowserFrame{Type: "app-data", Data: "eA=="}},
		{"unsupported-frame", false, true, nativeBrowserFrame{Type: "unknown-response"}},
		{"invalid-status", false, false, nativeBrowserFrame{Type: "app-head", Status: 199}},
		{"invalid-headers", false, false, nativeBrowserFrame{Type: "app-head", Status: 200, Headers: http.Header{"Bad Name": {"owned"}}}},
		{"wrong-head-kind", false, false, nativeBrowserFrame{Type: "inspection-context", Context: &browserInspectionContext{}}},
		{"end-before-head", false, false, nativeBrowserFrame{Type: "app-end"}},
		{"invalid-base64", true, true, nativeBrowserFrame{Type: "app-data", Data: "not-base64!"}},
		{"empty-data", true, true, nativeBrowserFrame{Type: "app-data", Data: ""}},
		{"oversize-frame", true, true, nativeBrowserFrame{Type: "app-data", Data: b64(make([]byte, (64<<10)+1))}},
		{"repeated-head", true, true, nativeBrowserFrame{Type: "app-head", Status: 200}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			if tc.afterHead {
				req, _ := f.openApp(t, "GET", nativeBrowserUnitURL, nil, 200, nil)
				fr := tc.frame
				fr.ID = req.ID
				check(t, f.peer.receive(fr) != nil, "malformed/repeated App data accepted")
				return
			}
			res := f.roundTrip(peerHTTPRequest(t, "GET", nativeBrowserUnitURL, nil))
			req := f.frame(t)
			fr := tc.frame
			fr.ID = req.ID
			if tc.rejectRecv {
				check(t, f.peer.receive(fr) != nil, "invalid sequencing accepted")
				f.peer.close()
			} else {
				f.receive(t, fr)
			}
			resp := awaitChan(t, res, "native Browser HTTP operation did not settle")
			check(t, resp.err != nil && resp.response == nil, "invalid response exposed as HTTP success")
		})
	}
}

func TestNativeBrowserPeerUnitResponseBudgetAndSlowConsumer(t *testing.T) {
	for _, overflow := range []bool{false, true} {
		t.Run(map[bool]string{false: "slow-consumer", true: "response-budget"}[overflow], func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			req, resp := f.openApp(t, "GET", nativeBrowserUnitURL, nil, 200, nil)
			want, count, expected := "too slow", 17, 16
			if overflow {
				f.peer.mu.Lock()
				f.peer.pending[req.ID].bytes = protocol.MaxResponseBytes - 1
				f.peer.mu.Unlock()
				want, count, expected = "exceeds its bound", 2, 1
			}
			for range count {
				f.receive(t, nativeBrowserFrame{Type: "app-data", ID: req.ID, Data: "eA=="})
			}
			data, err := io.ReadAll(resp.Body)
			check(t, err != nil && strings.Contains(err.Error(), want) && len(data) == expected, "response bound mismatch", len(data), err)
		})
	}
}

func TestNativeBrowserPeerUnitCancellationDoesNotRetry(t *testing.T) {
	for _, afterHead := range []bool{false, true} {
		t.Run(map[bool]string{false: "before-head", true: "streaming"}[afterHead], func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			res := f.roundTrip(peerHTTPRequest(t, "POST", "http://127.0.0.1:3000/submit", strings.NewReader("one-mutation")).WithContext(ctx))
			frame := f.frame(t)
			if afterHead {
				f.receive(t, nativeBrowserFrame{Type: "app-head", ID: frame.ID, Status: 200})
				resp := awaitChan(t, res, "native Browser HTTP operation did not settle")
				mustOK(t, resp.err)
				cancel()
				_, err := resp.response.Body.Read(make([]byte, 1))
				check(t, errors.Is(err, context.Canceled), "cancelled stream retained authority", err)
				resp.response.Body.Close()
				resp.response.Body.Close()
			} else {
				cancel()
				resp := awaitChan(t, res, "native Browser HTTP operation did not settle")
				check(t, resp.err != nil && resp.response == nil, "cancelled mutation acknowledged")
			}
			c := f.frame(t)
			check(t, c.Type == "relay-cancel" && c.ID == frame.ID, "cancellation lost relay ID")
			f.noPending(t)
			_ = f.remote.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
			var extra nativeBrowserFrame
			var timeout net.Error
			err := f.remote.ReadJSON(&extra)
			check(t, errors.As(err, &timeout) && timeout.Timeout(), "cancelled mutation retried/duplicated", extra.Type, err)
		})
	}
}

func TestNativeBrowserPeerUnitRelayErrorAndDisconnectAreNotSuccess(t *testing.T) {
	for _, disconnect := range []bool{false, true} {
		t.Run(map[bool]string{false: "relay-error", true: "disconnect"}[disconnect], func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			res := f.roundTrip(peerHTTPRequest(t, "GET", nativeBrowserUnitURL, nil))
			frame := f.frame(t)
			if disconnect {
				f.peer.close()
			} else {
				f.receive(t, nativeBrowserFrame{Type: "relay-error", ID: frame.ID, Error: "private infrastructure credential"})
			}
			resp := awaitChan(t, res, "native Browser HTTP operation did not settle")
			check(t, resp.err != nil && resp.response == nil && !strings.Contains(resp.err.Error(), "private infrastructure credential"), "unconfirmed relay fabricated success or leaked diagnostic")
			f.noPending(t)
		})
	}
}

func TestNativeBrowserPeerUnitInspectionRejectsAnotherOwnerBeforeDispatch(t *testing.T) {
	f := newNativeBrowserUnitPeer(t)
	scope := nativeBrowserUnitBootstrap().Scope
	scope.TurnID = nativeBrowserOtherUID
	v, err := f.peer.observation(context.Background(), scope, "web")
	check(t, err != nil && v == nil, "inspection accepted another owner")
	f.noPending(t)
}

func TestNativeBrowserPeerUnitInspectionBufferedContextAndCancellation(t *testing.T) {
	b := nativeBrowserUnitBootstrap()
	want := unitInspectionCtx(b, "web")
	for _, ended := range []string{"live", "request-ended", "peer-ended"} {
		t.Run(ended, func(t *testing.T) {
			for i := range 64 {
				gate := &nativeBrowserUnitWriteGate{}
				f := newNativeBrowserUnitPeer(t, gate)
				resume := gate.pauseNextWrite(t)
				ctx, cancel := context.WithCancel(context.Background())
				t.Cleanup(cancel)
				res := f.observe(ctx, b.Scope, "web")
				req := f.frame(t)
				check(t, req.Type == "inspection-request", "Source callback not dispatched once", req.Type)
				f.receive(t, nativeBrowserFrame{Type: "inspection-context", ID: req.ID, Context: want})
				if ended == "request-ended" {
					cancel()
					check(t, errors.Is(ctx.Err(), context.Canceled) && f.peer.ctx.Err() == nil, "did not isolate request cancel")
				} else if ended == "peer-ended" {
					f.peer.close()
					check(t, ctx.Err() == nil && f.peer.ctx.Err() != nil, "did not isolate peer close")
				}
				resume()
				obs := awaitChan(t, res, "Source callback did not settle")
				if ended != "live" {
					checkf(t, obs.err != nil && obs.value == nil, "iter %d: cancelled inspection returned context", i)
				} else {
					checkf(t, obs.err == nil && reflect.DeepEqual(obs.value, want), "iter %d: context unavailable: %v", i, obs.err)
				}
				cancel()
				if ended != "peer-ended" {
					rel := f.frame(t)
					check(t, rel.Type == "relay-cancel" && rel.ID == req.ID, "callback did not release relay ID")
				}
				f.noPending(t)
			}
		})
	}
}

func TestNativeBrowserPeerUnitInspectionUnavailableConditions(t *testing.T) {
	for _, ended := range []string{"callback-error", "missing-context", "request-cancelled", "wire-eof"} {
		t.Run(ended, func(t *testing.T) {
			f := newNativeBrowserUnitPeer(t)
			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(cancel)
			res := f.observe(ctx, nativeBrowserUnitBootstrap().Scope, "web")
			req := f.frame(t)
			check(t, req.Type == "inspection-request", "Source callback not dispatched")
			switch ended {
			case "callback-error":
				f.receive(t, nativeBrowserFrame{Type: "relay-error", ID: req.ID, Error: "private Source diagnostic"})
			case "missing-context":
				f.receive(t, nativeBrowserFrame{Type: "inspection-context", ID: req.ID})
			case "request-cancelled":
				cancel()
			case "wire-eof":
				f.jobs.Add(1)
				go func() { defer f.jobs.Done(); defer f.peer.close(); _, _, _ = f.peer.connection.ReadMessage() }()
				f.remote.Close()
			}
			obs := awaitChan(t, res, "Source failure did not settle")
			check(t, obs.value == nil && obs.err != nil && obs.err.Error() == "native Browser Source context is unavailable", "Source failure mismatch", obs.err)
			f.noPending(t)
		})
	}
}
