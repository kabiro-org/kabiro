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

type asyncRes[T any] struct {
	v   T
	err error
}

func runAsync[T any](wg *sync.WaitGroup, fn func() (T, error)) <-chan asyncRes[T] {
	ch := make(chan asyncRes[T], 1)
	wg.Add(1)
	go func() { defer wg.Done(); v, err := fn(); ch <- asyncRes[T]{v, err} }()
	return ch
}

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
		Scope: RuntimeRequest{SessionID: "01994a7d-0000-7000-8000-000000000002", TurnID: "01994a7d-0000-7000-8000-000000000003", OwnerID: strings.Repeat("a", 64), AgentSessionID: "ses_native_browser_unit"},
		Apps:  []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}},
	}
}

func unitInspectionCtx(b nativeBrowserBootstrap, app string) *InspectionContext {
	return &InspectionContext{SessionID: b.Scope.SessionID, TurnID: b.Scope.TurnID, AttemptID: b.AttemptID, Generation: b.Generation, App: app, HeadCommit: strings.Repeat("c", 40)}
}

func nativeBrowserUnitOperation(t *testing.T, b nativeBrowserBootstrap, scope RuntimeRequest, action string) protocol.Message {
	t.Helper()
	data, err := json.Marshal(scope)
	mustOK(t, err)
	return protocol.Message{Type: "operation-request", OperationID: "01994a7d-0000-7000-8000-000000000005", AttemptID: b.AttemptID, Generation: b.Generation, Action: action, Data: string(data)}
}

type nativeBrowserUnitInput struct{ bytes.Buffer }

func (*nativeBrowserUnitInput) Close() error { return nil }

func nativeBrowserUnitWorker(t *testing.T, opened bool) (*nativeBrowserWorker, nativeBrowserBootstrap, *nativeBrowserUnitInput) {
	t.Helper()
	b := nativeBrowserUnitBootstrap()
	w := newNativeBrowserWorker(context.Background(), protocol.Assignment{RuntimeAttemptID: b.AttemptID, Generation: b.Generation, Channels: b.Apps}, b.Scope)
	w.directory, w.startProxy = filepath.Join(t.TempDir(), "not-created"), func(context.Context) (func(), error) {
		t.Error("unexpected proxy")
		return nil, errors.New("forbidden")
	}
	in := &nativeBrowserUnitInput{}
	if opened {
		w.directory, w.process, w.input, w.responses, w.pageID, w.app = t.TempDir(), &exec.Cmd{}, in, make(chan browserMCPReply, 4), 7, "web"
	}
	t.Cleanup(func() { mustOK(t, w.close()) })
	return w, b, in
}

func callUnitWorker(t *testing.T, w *nativeBrowserWorker, b nativeBrowserBootstrap, ttl time.Duration, action string, tool ...ToolCall) protocol.Message {
	t.Helper()
	s := b.Scope
	s.ExpiresAt = time.Now().Add(ttl)
	if len(tool) > 0 {
		s.Call = tool[0]
	}
	return w.handle(context.Background(), nativeBrowserUnitOperation(t, b, s, action))
}

type stubDesktopDriver struct{ calls int }

func (*stubDesktopDriver) Name() string    { return "stub" }
func (*stubDesktopDriver) Available() bool { return true }
func (s *stubDesktopDriver) Execute(context.Context, string, json.RawMessage) ([]byte, error) {
	s.calls++
	return []byte(`{"ok":true}`), nil
}

func TestNativeBrowserGatewayAndWorkerUnit(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	b := nativeBrowserUnitBootstrap()
	mustOK(t, b.validate())
	gw := newNativeBrowserGateway(ctx, b, nativeBrowserUnitUID)
	srv := httptest.NewServer(gw)
	t.Cleanup(func() {
		gw.mu.Lock()
		gw.closing = true
		gw.mu.Unlock()
		cancel()
		srv.Close()
		gw.handlers.Wait()
	})
	addr, baseHdr := "ws"+strings.TrimPrefix(srv.URL, "http"), http.Header{"Authorization": {"Bearer " + b.Token}, "X-Kabiro-Actor-Uid": {nativeBrowserUnitUID}, "X-Kabiro-Browser-Session": {b.Scope.SessionID}}
	type dialReq struct {
		h http.Header
		p string
		s []string
	}
	dial := func(want int, muts ...func(*dialReq)) *websocket.Conn {
		r := dialReq{baseHdr.Clone(), nativeBrowserPath, []string{nativeBrowserProtocol}}
		for _, m := range muts {
			m(&r)
		}
		conn, resp, err := (&websocket.Dialer{Subprotocols: r.s, HandshakeTimeout: 2 * time.Second}).Dial(addr+r.p, r.h)
		if resp != nil {
			defer resp.Body.Close()
		}
		if want != 101 {
			if conn != nil {
				conn.Close()
			}
			check(t, err != nil && resp != nil && resp.StatusCode == want, want)
			return nil
		}
		mustOK(t, err)
		t.Cleanup(func() { conn.Close() })
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var hello struct{ Type, ActorUID, SessionID string }
		mustOK(t, conn.ReadJSON(&hello))
		check(t, conn.Subprotocol() == nativeBrowserProtocol && resp.Header.Get("X-Kabiro-Actor-Uid") == nativeBrowserUnitUID && hello.Type == "browser-connected" && hello.ActorUID == nativeBrowserUnitUID && hello.SessionID == b.Scope.SessionID, hello)
		return conn
	}
	for _, mut := range []func(*dialReq){
		func(r *dialReq) { r.h.Set("X-Kabiro-Actor-Uid", nativeBrowserOtherUID) }, func(r *dialReq) { r.h.Set("Authorization", "Bearer "+strings.Repeat("c", 64)) },
		func(r *dialReq) { r.h.Set("X-Kabiro-Browser-Session", nativeBrowserOtherUID) }, func(r *dialReq) { r.h.Set("Origin", "https://foreign.test") },
		func(r *dialReq) { r.p += "?credential=forbidden" }, func(r *dialReq) { r.s = []string{"wrong-protocol"} },
		func(r *dialReq) { r.h.Add("X-Kabiro-Browser-Session", b.Scope.SessionID) },
	} {
		dial(403, mut)
		check(t, !gw.connected.Load(), "slot")
	}
	req, _ := http.NewRequest("GET", srv.URL+nativeBrowserPath, nil)
	req.Header = baseHdr.Clone()
	req.Header.Set("Sec-WebSocket-Protocol", nativeBrowserProtocol)
	resp, err := http.DefaultClient.Do(req)
	mustOK(t, err)
	resp.Body.Close()
	check(t, resp.StatusCode == 400 && !gw.connected.Load(), "upgrade")
	conn := dial(101)
	s := b.Scope
	s.ExpiresAt = time.Now().Add(20 * time.Second)
	op := nativeBrowserUnitOperation(t, b, s, "browser-close")
	mustOK(t, conn.WriteJSON(nativeBrowserFrame{Type: "operation-request", Operation: &op}))
	var frame nativeBrowserFrame
	mustOK(t, conn.ReadJSON(&frame))
	check(t, frame.Type == "operation-response" && frame.Operation != nil && frame.Operation.Error == "", frame)
	dial(409)
	conn.Close()
	gw.handlers.Wait()
	dial(409)

	// Worker close idempotency, malformed/ended rejections, desktop-call, cache TTL, HTTP obs & parallel observe.
	w, wb, _ := nativeBrowserUnitWorker(t, false)
	for range 2 {
		r := callUnitWorker(t, w, wb, 20*time.Second, "browser-close")
		_, stErr := os.Stat(w.directory)
		check(t, r.Error == "" && w.process == nil && w.proxyStop == nil && errors.Is(stErr, os.ErrNotExist), r)
	}
	snapCall := ToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	openCall := ToolCall{Name: "browser_open", Arguments: json.RawMessage(`{"app":"web"}`)}
	for _, tc := range []struct {
		name  string
		scope func(*RuntimeRequest)
		msg   func(*protocol.Message)
		end   string
	}{
		{"session-traversal", func(s *RuntimeRequest) { s.SessionID = "../escape" }, nil, ""},
		{"owner-raw", func(s *RuntimeRequest) { s.OwnerID = "raw-secret" }, nil, ""},
		{"attempt", nil, func(m *protocol.Message) { m.AttemptID = nativeBrowserOtherUID }, ""},
		{"generation", nil, func(m *protocol.Message) { m.Generation++ }, ""},
		{"operation", nil, func(m *protocol.Message) { m.OperationID = "" }, ""},
		{"unknown-field", nil, func(m *protocol.Message) { m.Data = strings.Replace(m.Data, `"ownerId"`, `"unknown"`, 1) }, ""},
		{"trailing-json", nil, func(m *protocol.Message) { m.Data += "{}" }, ""},
		{"oversize", nil, func(m *protocol.Message) { m.Data = strings.Repeat(" ", 16385) }, ""},
		{"caller-cancelled", func(s *RuntimeRequest) { s.Call = openCall }, func(m *protocol.Message) { m.Action = "browser-call" }, "caller"},
		{"worker-cancelled", func(s *RuntimeRequest) { s.Call = openCall }, func(m *protocol.Message) { m.Action = "browser-call" }, "worker"}, {"unsupported-action", nil, func(m *protocol.Message) { m.Action = "browser-other" }, ""},
		{"unopened-snapshot", func(s *RuntimeRequest) { s.Call = snapCall }, func(m *protocol.Message) { m.Action = "browser-call" }, ""},
	} {
		w2, b2, _ := nativeBrowserUnitWorker(t, false)
		sc := b2.Scope
		sc.ExpiresAt = time.Now().Add(20 * time.Second)
		if tc.scope != nil {
			tc.scope(&sc)
		}
		m := nativeBrowserUnitOperation(t, b2, sc, "browser-call")
		if tc.msg != nil {
			tc.msg(&m)
		}
		c2, cancel2 := context.WithCancel(context.Background())
		if tc.end == "caller" {
			cancel2()
		} else if tc.end == "worker" {
			w2.cancel()
		}
		r := w2.handle(c2, m)
		cancel2()
		_, stErr := os.Stat(w2.directory)
		check(t, r.Error != "" && w2.process == nil && errors.Is(stErr, os.ErrNotExist), tc.name)
	}

	w3, b3, _ := nativeBrowserUnitWorker(t, true)
	drv := &stubDesktopDriver{}
	w3.desktopDriver = drv
	deskCall := ToolCall{Name: "desktop_snapshot", Arguments: json.RawMessage(`{}`)}
	check(t, callUnitWorker(t, w3, b3, 20*time.Second, "desktop-call", deskCall).Error == "" && drv.calls == 1, "desktop")
	for _, ttl := range []time.Duration{-time.Second, time.Minute} {
		check(t, callUnitWorker(t, w3, b3, ttl, "browser-close").Error == "", ttl)
	}
	check(t, w3.closed && w3.ctx.Err() != nil && callUnitWorker(t, w3, b3, 20*time.Second, "browser-call", openCall).Error != "" && callUnitWorker(t, w3, b3, 20*time.Second, "desktop-call", deskCall).Error != "" && drv.calls == 1, "closed")

	wc, bc, in := nativeBrowserUnitWorker(t, true)
	obsN := 0
	wc.observe = func(_ context.Context, _ RuntimeRequest, app string) (*InspectionContext, error) {
		obsN++
		return unitInspectionCtx(bc, app), nil
	}
	snapReply := func(id int, url string) browserMCPReply {
		return browserMCPReply{ID: id, Result: json.RawMessage(`{"content":[{"type":"text","text":"Snap"}],"structuredContent":{"snapshot":{"role":"RootWebArea","url":"http://web.kabiro.invalid` + url + `"}}}`)}
	}
	for i, page := range []string{"/form", "/submitted"} {
		wc.responses <- snapReply(i+1, page+"?private=value#frag")
		r := callUnitWorker(t, wc, bc, 20*time.Second, "browser-call", snapCall)
		var res browserMCPContent
		check(t, r.Error == "" && json.Unmarshal([]byte(r.Data), &res) == nil && !res.IsError && res.StructuredContent.App == "web" && res.StructuredContent.HeadCommit == strings.Repeat("c", 40) && res.StructuredContent.Page == page, page)
	}
	wc.responses <- browserMCPReply{ID: 3, Result: json.RawMessage(`{"content":[{"type":"text","text":"Open"}],"structuredContent":{"pages":[{"id":7,"url":"http://web.kabiro.invalid/home","selected":true}]}}`)}
	rOpen := callUnitWorker(t, wc, bc, 20*time.Second, "browser-call", ToolCall{Name: "browser_open", Arguments: json.RawMessage(`{"app":"web","path":"/home"}`)})
	wc.responses <- snapReply(4, "/stale")
	rStale := callUnitWorker(t, wc, bc, 20*time.Second, "browser-call", snapCall)
	check(t, rOpen.Error == "" && rStale.Error == "" && obsN == 4, obsN)
	dec := json.NewDecoder(&in.Buffer)
	for i, wantTool := range []string{"take_snapshot", "take_snapshot", "navigate_page", "take_snapshot"} {
		var r struct {
			ID     int
			Method string
			Params struct {
				Name      string
				Arguments struct{ PageID int }
			}
		}
		check(t, dec.Decode(&r) == nil && r.ID == i+1 && r.Method == "tools/call" && r.Params.Name == wantTool && r.Params.Arguments.PageID == 7, wantTool)
	}

	for _, unavail := range []bool{false, true} {
		wh, bh, inh := nativeBrowserUnitWorker(t, true)
		reads, obs := 0, 0
		wh.httpRead = func(_ context.Context, _ string, _ uint64) (json.RawMessage, error) {
			reads++
			if unavail {
				return nil, errors.New("private upstream diagnostic")
			}
			return json.RawMessage(`{"content":[{"type":"text","text":"bounded HTTP metadata"}]}`), nil
		}
		wh.observe = func(context.Context, RuntimeRequest, string) (*InspectionContext, error) {
			obs++
			return unitInspectionCtx(bh, "web"), nil
		}
		r := callUnitWorker(t, wh, bh, 20*time.Second, "browser-call", ToolCall{Name: "browser_http_observations", Arguments: json.RawMessage(`{"after":3}`)})
		check(t, r.Error == "" && reads == 1 && inh.Len() == 0 && wh.sequence == 0 && ((unavail && strings.Contains(r.Data, `"isError":true`) && !strings.Contains(r.Data, "private upstream diagnostic") && obs == 0) || (!unavail && strings.Contains(r.Data, "bounded HTTP metadata") && obs == 1)), unavail)
	}

	wp, bp, _ := nativeBrowserUnitWorker(t, true)
	rpcDispatched, obsStarted, done := make(chan struct{}, 2), make(chan struct{}, 2), make(chan error, 1)
	wp.input = browserSignalInput{started: rpcDispatched}
	wp.observe = func(_ context.Context, _ RuntimeRequest, app string) (*InspectionContext, error) {
		obsStarted <- struct{}{}
		return unitInspectionCtx(bp, app), nil
	}
	ps := bp.Scope
	ps.ExpiresAt = time.Now().Add(20 * time.Second)
	for i, tc := range []struct {
		call  ToolCall
		reply string
	}{
		{ToolCall{Name: "browser_open", Arguments: json.RawMessage(`{"app":"web","path":"/"}`)}, `{"content":[{"type":"text","text":"Opened"}],"structuredContent":{"pages":[{"id":7,"url":"http://web.kabiro.invalid/","selected":true}]}}`},
		{snapCall, `{"content":[{"type":"text","text":"Snapshot"}]}`},
	} {
		ps.Call = tc.call
		go func(sc RuntimeRequest) { _, e := wp.call(sc); done <- e }(ps)
		awaitSig(t, rpcDispatched, time.Second, "RPC")
		awaitSig(t, obsStarted, time.Second, "observe")
		wp.responses <- browserMCPReply{ID: i + 1, Result: json.RawMessage(tc.reply)}
		mustOK(t, awaitChan(t, done, "call"))
	}
}

type nativeBrowserUnitWriteGate struct {
	net.Conn
	mu   sync.Mutex
	next <-chan struct{}
}

func (g *nativeBrowserUnitWriteGate) Write(d []byte) (int, error) {
	n, err := g.Conn.Write(d)
	g.mu.Lock()
	r := g.next
	g.next = nil
	g.mu.Unlock()
	if r != nil {
		<-r
	}
	return n, err
}

func (g *nativeBrowserUnitWriteGate) pauseNext(t *testing.T) func() {
	rel := make(chan struct{})
	g.mu.Lock()
	g.next = rel
	g.mu.Unlock()
	var once sync.Once
	res := func() { once.Do(func() { close(rel) }) }
	t.Cleanup(res)
	return res
}

type nativeBrowserUnitPeer struct {
	peer   *nativeBrowserPeer
	remote *websocket.Conn
	jobs   sync.WaitGroup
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
		if c, e := up.Upgrade(w, r, nil); e == nil {
			defer c.Close()
			conns <- c
			<-release
		}
	}))
	dialer := websocket.Dialer{Subprotocols: []string{nativeBrowserProtocol}, HandshakeTimeout: 2 * time.Second}
	if len(gates) > 0 && gates[0] != nil {
		gate := gates[0]
		dialer.NetDialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, e := (&net.Dialer{}).DialContext(ctx, network, addr)
			if e != nil {
				return nil, e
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
	b := nativeBrowserUnitBootstrap()
	peer, err := newNativeBrowserPeer(ctx, conn, b.Scope, b.Apps)
	mustOK(t, err)
	f := &nativeBrowserUnitPeer{peer: peer, remote: <-conns}
	t.Cleanup(func() {
		cancel()
		f.peer.close()
		f.remote.Close()
		close(release)
		srv.Close()
		handlers.Wait()
		f.jobs.Wait()
	})
	return f
}

func (f *nativeBrowserUnitPeer) frame(t *testing.T) nativeBrowserFrame {
	t.Helper()
	_ = f.remote.SetReadDeadline(time.Now().Add(2 * time.Second))
	var fr nativeBrowserFrame
	mustOK(t, f.remote.ReadJSON(&fr))
	return fr
}
func (f *nativeBrowserUnitPeer) recv(t *testing.T, frames ...nativeBrowserFrame) {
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
	check(t, n == 0, "pending")
}
func peerHTTPReq(t *testing.T, method, addr string, body io.Reader) *http.Request {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, method, addr, body)
	mustOK(t, err)
	return req
}
func (f *nativeBrowserUnitPeer) startReq(t *testing.T, req *http.Request) (nativeBrowserFrame, <-chan asyncRes[*http.Response]) {
	t.Helper()
	res := runAsync(&f.jobs, func() (*http.Response, error) { return f.peer.RoundTrip(req) })
	fr := f.frame(t)
	for fr.Type == "relay-cancel" {
		fr = f.frame(t)
	}
	return fr, res
}
func (f *nativeBrowserUnitPeer) openApp(t *testing.T, method, addr string, body io.Reader, status int, hdrs http.Header) (nativeBrowserFrame, *http.Response) {
	t.Helper()
	req, res := f.startReq(t, peerHTTPReq(t, method, addr, body))
	f.recv(t, nativeBrowserFrame{Type: "app-head", ID: req.ID, Status: status, Headers: hdrs})
	r := awaitChan(t, res, "HTTP settle")
	mustOK(t, r.err)
	t.Cleanup(func() { r.v.Body.Close() })
	return req, r.v
}

func TestNativeBrowserPeerWebSocketHTTPAndProxy(t *testing.T) {
	b := nativeBrowserUnitBootstrap()
	for _, ended := range []string{"request", "control", "authority", "upstream"} {
		f, opened, cancelled := newNativeBrowserUnitPeer(t), make(chan nativeBrowserFrame, 1), make(chan struct{})
		f.jobs.Add(2)
		go func() {
			defer f.jobs.Done()
			for fr, e := readNativeBrowserFrame(f.peer.connection); e == nil && f.peer.receive(fr) == nil; fr, e = readNativeBrowserFrame(f.peer.connection) {
			}
			f.peer.close()
		}()
		go func() {
			defer f.jobs.Done()
			defer close(cancelled)
			for fr, e := readNativeBrowserFrame(f.remote); e == nil && fr.Type != "relay-cancel"; fr, e = readNativeBrowserFrame(f.remote) {
				switch fr.Type {
				case "app-socket-open":
					opened <- fr
					if f.remote.WriteJSON(nativeBrowserFrame{Type: "app-socket-ready", ID: fr.ID, Protocol: "owned-app"}) != nil {
						return
					}
				case "app-socket-message":
					if ended == "upstream" && string(fr.RawData) == "finish" {
						w, _ := protocol.EncodeBinarySocketFrame(nativeBrowserBinAppSocket, protocol.BinaryFlagWSText, fr.ID, []byte("last frame"))
						_ = f.remote.WriteMessage(websocket.BinaryMessage, w)
						_ = f.remote.WriteJSON(nativeBrowserFrame{Type: "app-socket-close", ID: fr.ID})
						return
					}
					fl := protocol.BinaryFlagWSText
					if fr.MessageType == websocket.BinaryMessage {
						fl = protocol.BinaryFlagWSBinary
					}
					if w, _ := protocol.EncodeBinarySocketFrame(nativeBrowserBinAppSocket, fl, fr.ID, fr.RawData); f.remote.WriteMessage(websocket.BinaryMessage, w) != nil {
						return
					}
				default:
					return
				}
			}
		}()
		ctx, cancel := context.WithCancel(f.peer.ctx)
		proxy, err := newBrowserAppProxy(ctx, b.Apps, f.peer)
		mustOK(t, err)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.URL.Scheme, r.URL.Host = "http", "web.kabiro.invalid"
			proxy.ServeHTTP(w, r)
		}))
		conn, resp, err := (&websocket.Dialer{Subprotocols: []string{"owned-app"}, EnableCompression: true}).Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/hmr?q=original", http.Header{"Authorization": {"Bearer isolated-app"}, "Cookie": {"session=app-only"}, "Origin": {"http://web.kabiro.invalid"}})
		if resp != nil {
			resp.Body.Close()
		}
		mustOK(t, err)
		fr := <-opened
		check(t, fr.App == "web" && fr.Path == "/hmr?q=original" && fr.Headers.Get("Authorization") == "Bearer isolated-app" && fr.Headers.Get("Cookie") == "session=app-only" && fr.Scope.SessionID == f.peer.scope.SessionID && conn.Subprotocol() == "owned-app", ended)
		readWS := func() (int, string, error) {
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			k, d, e := conn.ReadMessage()
			return k, string(d), e
		}
		for _, tc := range []struct {
			k int
			d []byte
		}{{websocket.TextMessage, []byte("original text")}, {websocket.TextMessage, nil}, {websocket.BinaryMessage, []byte{0, 255, 1}}, {websocket.BinaryMessage, nil}} {
			mustOK(t, conn.WriteMessage(tc.k, tc.d))
			k, d, e := readWS()
			check(t, e == nil && k == tc.k && d == string(tc.d), ended)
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
			k, d, e := readWS()
			check(t, e == nil && k == websocket.TextMessage && d == "last frame", ended)
		}
		if ended != "request" {
			_, _, e := readWS()
			check(t, e != nil, ended)
		}
		awaitSig(t, cancelled, 2*time.Second, ended)
		conn.Close()
		srv.Close()
		proxy.close()
		cancel()
	}

	for _, tc := range []struct {
		name              string
		skipReady, closes bool
		count             int
		mutate            func(*nativeBrowserFrame, *nativeBrowserPending)
	}{
		{"frame", false, false, 1, func(fr *nativeBrowserFrame, _ *nativeBrowserPending) { fr.RawData = make([]byte, (64<<10)+1) }},
		{"queue", false, true, 17, nil}, {"total", false, true, 1, func(_ *nativeBrowserFrame, p *nativeBrowserPending) { p.bytes = protocol.MaxResponseBytes }},
		{"kind", false, false, 1, func(fr *nativeBrowserFrame, _ *nativeBrowserPending) { fr.MessageType = 3 }}, {"before-ready", true, false, 1, nil},
	} {
		f := newNativeBrowserUnitPeer(t)
		p, release, err := f.peer.request(context.Background(), nativeBrowserFrame{Type: "app-socket-open", App: "web"})
		mustOK(t, err)
		req := f.frame(t)
		if !tc.skipReady {
			f.recv(t, nativeBrowserFrame{Type: "app-socket-ready", ID: req.ID})
		}
		fr := nativeBrowserFrame{Type: "app-socket-message", ID: req.ID, MessageType: 2, RawData: []byte("x")}
		if tc.mutate != nil {
			tc.mutate(&fr, p)
		}
		for range tc.count {
			err = f.peer.receive(fr)
		}
		if tc.closes {
			awaitSig(t, p.done, time.Millisecond, tc.name)
		} else {
			check(t, err != nil, tc.name)
		}
		release()
	}

	cookies := []string{"session=owned; Path=/private; HttpOnly", "theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/"}
	f := newNativeBrowserUnitPeer(t)
	req := peerHTTPReq(t, "POST", "http://127.0.0.1:3000/forms?q=a%2Fb", strings.NewReader("owned-body"))
	req.Header = http.Header{"Authorization": {"Bearer app-only"}, "Cookie": {"session=owned"}, "X-App": {"first", "second"}}
	app, httpRes := f.startReq(t, req)
	payload, _ := base64.StdEncoding.DecodeString(app.Data)
	observed := runAsync(&f.jobs, func() (*InspectionContext, error) { return f.peer.observation(context.Background(), b.Scope, "web") })
	insp, wantCtx := f.frame(t), unitInspectionCtx(b, "web")
	f.recv(t, nativeBrowserFrame{Type: "relay-error", ID: "unknown", Error: "unrelated"}, nativeBrowserFrame{Type: "inspection-context", ID: insp.ID, Context: wantCtx}, nativeBrowserFrame{Type: "app-head", ID: app.ID, Status: 201, Headers: http.Header{"content-type": {"text/plain"}, "x-app": {"first", "second"}, "set-cookie": cookies}})
	resp := awaitChan(t, httpRes, "HTTP")
	f.recv(t, nativeBrowserFrame{Type: "app-data", ID: app.ID, RawData: []byte("first-")}, nativeBrowserFrame{Type: "app-data", ID: app.ID, RawData: []byte("final")}, nativeBrowserFrame{Type: "app-end", ID: app.ID})
	body, _ := io.ReadAll(resp.v.Body)
	resp.v.Body.Close()
	obs := awaitChan(t, observed, "insp")
	check(t, string(payload) == "owned-body" && reflect.DeepEqual(app.Headers, req.Header) && protocol.UUIDPattern.MatchString(app.ID) && resp.v.StatusCode == 201 && reflect.DeepEqual(resp.v.Header, http.Header{"Content-Type": {"text/plain"}, "X-App": {"first", "second"}, "Set-Cookie": cookies}) && string(body) == "first-final" && reflect.DeepEqual(obs.v, wantCtx), "demux")

	fr, r2 := f.openApp(t, "POST", "http://127.0.0.1:3000/submit", strings.NewReader(strings.Repeat("x", maxBrowserRequestBytes)), 200, nil)
	b2, _ := base64.StdEncoding.DecodeString(fr.Data)
	chunk := strings.Repeat("y", 64<<10)
	f.recv(t, nativeBrowserFrame{Type: "app-data", ID: fr.ID, RawData: []byte(chunk)}, nativeBrowserFrame{Type: "app-end", ID: fr.ID})
	d2, _ := io.ReadAll(r2.Body)
	r2.Body.Close()
	check(t, len(b2) == maxBrowserRequestBytes && string(d2) == chunk, "bounds")

	proxy, err := newBrowserAppProxy(f.peer.ctx, b.Apps, f.peer)
	mustOK(t, err)
	defer proxy.close()
	for _, m := range []string{"GET", "HEAD", "POST"} {
		replied := make(chan error, 1)
		f.jobs.Add(1)
		go func(m string) {
			defer f.jobs.Done()
			rq := f.frame(t)
			for rq.Type == "relay-cancel" {
				rq = f.frame(t)
			}
			e := f.peer.receive(nativeBrowserFrame{Type: "app-head", ID: rq.ID, Status: 200, Headers: http.Header{"Content-Type": {"text/plain"}}})
			if e == nil && m != "HEAD" {
				e = f.peer.receive(nativeBrowserFrame{Type: "app-data", ID: rq.ID, RawData: []byte("original App response")})
			}
			if e == nil {
				e = f.peer.receive(nativeBrowserFrame{Type: "app-end", ID: rq.ID})
			}
			replied <- e
		}(m)
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, httptest.NewRequest(m, "http://web.kabiro.invalid/screen?q=owned", nil))
		check(t, <-replied == nil && rec.Code == 200 && (m == "HEAD" || rec.Body.String() == "original App response"), m)
	}

	gate := &nativeBrowserUnitWriteGate{}
	fg := newNativeBrowserUnitPeer(t, gate)
	for _, tc := range []struct {
		m      string
		status int
		chunks []string
	}{{"GET", 204, nil}, {"HEAD", 200, nil}, {"GET", 200, []string{"small-", "final"}}} {
		resume := gate.pauseNext(t)
		rq, res := fg.startReq(t, peerHTTPReq(t, tc.m, "http://127.0.0.1:3000/init", nil))
		fg.recv(t, nativeBrowserFrame{Type: "app-head", ID: rq.ID, Status: tc.status, Headers: http.Header{"set-cookie": cookies, "x-app": {"ready"}}})
		for _, c := range tc.chunks {
			fg.recv(t, nativeBrowserFrame{Type: "app-data", ID: rq.ID, RawData: []byte(c)})
		}
		fg.recv(t, nativeBrowserFrame{Type: "app-end", ID: rq.ID})
		fg.peer.mu.Lock()
		p := fg.peer.pending[rq.ID]
		fg.peer.mu.Unlock()
		awaitSig(t, p.done, time.Millisecond, "buffered")
		resume()
		r := awaitChan(t, res, "settle")
		data, _ := io.ReadAll(r.v.Body)
		r.v.Body.Close()
		check(t, r.err == nil && string(data) == strings.Join(tc.chunks, "") && r.v.StatusCode == tc.status && reflect.DeepEqual(r.v.Header.Values("Set-Cookie"), cookies) && fg.frame(t).Type == "relay-cancel", tc.m)
		fg.noPending(t)
	}
}

func TestNativeBrowserPeerValidationCancellationInspectionAndBinary(t *testing.T) {
	f, b := newNativeBrowserUnitPeer(t), nativeBrowserUnitBootstrap()
	for _, ch := range [][]protocol.Channel{
		{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096"}}, {{Name: "web", Kind: "app", Target: "http://foreign.test:3000"}},
		{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "other", Kind: "app", Target: "http://localhost:3000"}},
	} {
		p, e := newNativeBrowserPeer(context.Background(), f.peer.connection, b.Scope, ch)
		check(t, e != nil && p == nil, ch)
	}
	const unsup = "not a supported declared App request"
	for _, tc := range []struct {
		m, addr, want string
		mut           func(*http.Request) *http.Request
	}{
		{"GET", "http://foreign.test:3000/", unsup, nil}, {"GET", "http://127.0.0.1:3001/", unsup, nil},
		{"GET", "https://127.0.0.1:3000/", unsup, nil}, {"GET", "http://user:password@127.0.0.1:3000/", unsup, nil},
		{http.MethodConnect, nativeBrowserUnitURL, unsup, nil},
		{"GET", nativeBrowserUnitURL, unsup, func(r *http.Request) *http.Request { r.Header.Set("Upgrade", "websocket"); return r }},
		{"GET", nativeBrowserUnitURL, "request exceeds its bound", func(r *http.Request) *http.Request {
			r.Body = io.NopCloser(strings.NewReader(strings.Repeat("x", maxBrowserRequestBytes+1)))
			return r
		}},
		{"GET", nativeBrowserUnitURL, "authority ended", func(r *http.Request) *http.Request {
			ctx, c := context.WithCancel(context.Background())
			c()
			return r.WithContext(ctx)
		}},
	} {
		req := peerHTTPReq(t, tc.m, tc.addr, nil)
		if tc.mut != nil {
			req = tc.mut(req)
		}
		resp, err := f.peer.RoundTrip(req)
		check(t, resp == nil && err != nil && strings.Contains(err.Error(), tc.want), tc.addr)
		f.noPending(t)
	}

	for _, tc := range []struct {
		afterHead, rejectRecv bool
		frame                 nativeBrowserFrame
	}{
		{false, true, nativeBrowserFrame{Type: "app-data", RawData: []byte("x")}}, {false, true, nativeBrowserFrame{Type: "unknown-response"}},
		{false, false, nativeBrowserFrame{Type: "app-head", Status: 199}}, {false, false, nativeBrowserFrame{Type: "inspection-context", Context: &InspectionContext{}}},
		{false, false, nativeBrowserFrame{Type: "app-end"}}, {true, true, nativeBrowserFrame{Type: "app-data"}},
		{true, true, nativeBrowserFrame{Type: "app-data", RawData: []byte{}}}, {true, true, nativeBrowserFrame{Type: "app-data", RawData: make([]byte, (64<<10)+1)}},
		{true, true, nativeBrowserFrame{Type: "app-head", Status: 200}},
	} {
		fp := newNativeBrowserUnitPeer(t)
		if tc.afterHead {
			req, _ := fp.openApp(t, "GET", nativeBrowserUnitURL, nil, 200, nil)
			fr := tc.frame
			fr.ID = req.ID
			check(t, fp.peer.receive(fr) != nil, fr.Type)
			continue
		}
		req, res := fp.startReq(t, peerHTTPReq(t, "GET", nativeBrowserUnitURL, nil))
		fr := tc.frame
		fr.ID = req.ID
		if tc.rejectRecv {
			check(t, fp.peer.receive(fr) != nil, fr.Type)
			fp.peer.close()
		} else {
			fp.recv(t, fr)
		}
		r := awaitChan(t, res, "settle")
		check(t, r.err != nil && r.v == nil, fr.Type)
	}

	for _, ov := range []bool{false, true} {
		fp := newNativeBrowserUnitPeer(t)
		req, resp := fp.openApp(t, "GET", nativeBrowserUnitURL, nil, 200, nil)
		want, count, exp := "too slow", 17, 16
		if ov {
			fp.peer.mu.Lock()
			fp.peer.pending[req.ID].bytes = protocol.MaxResponseBytes - 1
			fp.peer.mu.Unlock()
			want, count, exp = "exceeds its bound", 2, 1
		}
		for range count {
			fp.recv(t, nativeBrowserFrame{Type: "app-data", ID: req.ID, RawData: []byte("x")})
		}
		data, err := io.ReadAll(resp.Body)
		check(t, err != nil && strings.Contains(err.Error(), want) && len(data) == exp, ov)
	}
	for _, disc := range []bool{false, true} {
		fp := newNativeBrowserUnitPeer(t)
		fr, res := fp.startReq(t, peerHTTPReq(t, "GET", nativeBrowserUnitURL, nil))
		if disc {
			fp.peer.close()
		} else {
			fp.recv(t, nativeBrowserFrame{Type: "relay-error", ID: fr.ID, Error: "private infrastructure credential"})
		}
		r := awaitChan(t, res, "settle")
		check(t, r.err != nil && r.v == nil && !strings.Contains(r.err.Error(), "private infrastructure credential"), disc)
		fp.noPending(t)
	}

	for _, afterHead := range []bool{false, true} {
		fc := newNativeBrowserUnitPeer(t)
		ctx, cancel := context.WithCancel(context.Background())
		fr, res := fc.startReq(t, peerHTTPReq(t, "POST", "http://127.0.0.1:3000/submit", strings.NewReader("one")).WithContext(ctx))
		if afterHead {
			fc.recv(t, nativeBrowserFrame{Type: "app-head", ID: fr.ID, Status: 200})
			r := awaitChan(t, res, "settle")
			cancel()
			_, err := r.v.Body.Read(make([]byte, 1))
			check(t, r.err == nil && errors.Is(err, context.Canceled), err)
			r.v.Body.Close()
		} else {
			cancel()
			r := awaitChan(t, res, "settle")
			check(t, r.err != nil && r.v == nil, "cancel")
		}
		c := fc.frame(t)
		_ = fc.remote.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
		var extra nativeBrowserFrame
		var timeout net.Error
		check(t, c.Type == "relay-cancel" && c.ID == fr.ID && errors.As(fc.remote.ReadJSON(&extra), &timeout) && timeout.Timeout(), afterHead)
		fc.noPending(t)
	}

	want := unitInspectionCtx(b, "web")
	for i, ended := range []string{"live", "request-ended", "peer-ended", "callback-error", "missing-context", "request-cancelled", "wire-eof"} {
		var gate *nativeBrowserUnitWriteGate
		if i < 3 {
			gate = &nativeBrowserUnitWriteGate{}
		}
		fi := newNativeBrowserUnitPeer(t, gate)
		var resume func()
		if gate != nil {
			resume = gate.pauseNext(t)
		}
		ctx, cancel := context.WithCancel(context.Background())
		res := runAsync(&fi.jobs, func() (*InspectionContext, error) { return fi.peer.observation(ctx, b.Scope, "web") })
		req := fi.frame(t)
		switch ended {
		case "live", "request-ended", "peer-ended":
			fi.recv(t, nativeBrowserFrame{Type: "inspection-context", ID: req.ID, Context: want})
			if ended == "request-ended" {
				cancel()
			} else if ended == "peer-ended" {
				fi.peer.close()
			}
			resume()
		case "callback-error":
			fi.recv(t, nativeBrowserFrame{Type: "relay-error", ID: req.ID, Error: "private Source diagnostic"})
		case "missing-context":
			fi.recv(t, nativeBrowserFrame{Type: "inspection-context", ID: req.ID})
		case "request-cancelled":
			cancel()
		case "wire-eof":
			fi.jobs.Add(1)
			go func() { defer fi.jobs.Done(); defer fi.peer.close(); _, _, _ = fi.peer.connection.ReadMessage() }()
			fi.remote.Close()
		}
		obs := awaitChan(t, res, ended)
		cancel()
		check(t, (ended == "live" && obs.err == nil && reflect.DeepEqual(obs.v, want)) || (ended != "live" && obs.v == nil && obs.err != nil && (gate != nil || obs.err.Error() == "native Browser Source context is unavailable")), ended)
		if ended == "live" || ended == "request-ended" {
			check(t, fi.frame(t).Type == "relay-cancel", ended)
		}
		fi.noPending(t)
	}

	for _, tc := range []struct {
		op, fl  byte
		id, typ string
		data    []byte
		msgType int
	}{
		{nativeBrowserBinVNCData, 0, "vnc-1", "vnc-data", []byte("RFB 003.008\n"), 0},
		{nativeBrowserBinAppData, 0, "req-1", "app-data", []byte{1, 2, 3, 4}, 0},
		{nativeBrowserBinAppSocket, 1, "ws-1", "app-socket-message", []byte{}, websocket.BinaryMessage},
	} {
		var wire []byte
		var err error
		if tc.op == nativeBrowserBinAppSocket {
			wire, err = protocol.EncodeBinarySocketFrame(tc.op, tc.fl, tc.id, tc.data)
		} else {
			wire, err = protocol.EncodeBinaryStreamFrame(tc.op, tc.id, tc.data)
		}
		mustOK(t, err)
		dec, err := decodeNativeBrowserBinary(wire)
		check(t, err == nil && dec.Type == tc.typ && dec.ID == tc.id && dec.MessageType == tc.msgType && dec.RawData != nil && bytes.Equal(dec.RawData, tc.data), tc.typ)
	}
	for _, bad := range [][]byte{{}, {0x01}, {0x01, 0}, {0x01, 5, 'a'}, {0x03, 0}, {0x03, 2, 1, 'a'}, {0x03, 0, 0}, {0x99, 1, 'a'}} {
		_, err := decodeNativeBrowserBinary(bad)
		check(t, err != nil, bad)
	}
}
