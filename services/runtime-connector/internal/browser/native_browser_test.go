package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

type unitInput struct{ bytes.Buffer }

func TestBrowserProxySecurityBoundaries(t *testing.T) {
	var calls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		for name := range r.Header {
			lower := strings.ToLower(name)
			if lower == "authorization" || strings.HasPrefix(lower, "ate-") || (strings.HasPrefix(lower, "x-kabiro-") && lower != "x-kabiro-browser-token") {
				t.Errorf("forwarded privileged header %s", name)
			}
		}
		if r.Header.Get("X-Kabiro-Browser-Token") != "server-token" {
			t.Error("missing server token")
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer up.Close()
	upstream, err := newBrowserAppUpstream(up.URL+"/internal/browser-app/session", "server-token", "")
	testutil.Must(t, err)
	proxy, err := newBrowserAppProxy(t.Context(), unitBootstrap().Apps, upstream)
	testutil.Must(t, err)
	defer proxy.close()
	for _, field := range []string{"Path", "RawPath"} {
		for _, value := range []string{"/../../authorize", "/a/../b", "/a\\b", "/a\rb", "/a\nb", "/a\x00b"} {
			for _, socket := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/%q/socket=%t", field, value, socket), func(t *testing.T) {
					r := httptest.NewRequest(http.MethodGet, "http://web.kabiro.invalid/", nil)
					if field == "Path" {
						r.URL.Path = value
					} else {
						r.URL.RawPath = value
					}
					if socket {
						r.Header.Set("Connection", "upgrade")
						r.Header.Set("Upgrade", "websocket")
					}
					w := httptest.NewRecorder()
					proxy.ServeHTTP(w, r)
					testutil.Check(t, w.Code == http.StatusForbidden && calls.Load() == 0, w.Code)
				})
			}
		}
	}
	r := httptest.NewRequest(http.MethodGet, "http://web.kabiro.invalid/index", nil)
	r.Header.Set("Origin", "https://untrusted.invalid")
	for _, name := range []string{"Authorization", "Ate-Actor", "X-Kabiro-Secret", "X-Kabiro-Browser-Token"} {
		r.Header.Set(name, "client-secret")
	}
	w := httptest.NewRecorder()
	proxy.ServeHTTP(w, r)
	testutil.Check(t, w.Code == http.StatusOK && w.Header().Get("Access-Control-Allow-Origin") == "", w.Code, w.Header())
}

func (*unitInput) Close() error { return nil }

type notifyingInput struct {
	unitInput
	written chan struct{}
}

func (in *notifyingInput) Write(p []byte) (int, error) {
	n, err := in.unitInput.Write(p)
	close(in.written)
	return n, err
}

func unitBootstrap() nativeBrowserBootstrap {
	return nativeBrowserBootstrap{
		Version: 1, AttemptID: "01994a7d-0000-7000-8000-000000000001", Token: strings.Repeat("b", 64),
		AppProxyURL: "https://kabiro.internal/internal/browser-app/01994a7d-0000-7000-8000-000000000002",
		Scope:       RuntimeRequest{SessionID: "01994a7d-0000-7000-8000-000000000002", TurnID: "01994a7d-0000-7000-8000-000000000003"},
		Apps:        []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}},
	}
}

func unitOp(b nativeBrowserBootstrap, scope RuntimeRequest, action string) protocol.Message {
	data, _ := json.Marshal(scope)
	return protocol.Message{Type: "operation-request", OperationID: "01994a7d-0000-7000-8000-000000000005", AttemptID: b.AttemptID, Action: action, Data: string(data)}
}

func unitWorker(t *testing.T, opened bool) (*nativeBrowserWorker, nativeBrowserBootstrap, *unitInput) {
	t.Helper()
	b := unitBootstrap()
	w := newNativeBrowserWorker(context.Background(), protocol.Assignment{RuntimeAttemptID: b.AttemptID, Channels: b.Apps}, b.Scope)
	in := &unitInput{}
	if opened {
		w.process, w.input, w.responses, w.pageOpened, w.app = &exec.Cmd{}, in, make(chan browserMCPReply, 4), true, "web"
	}
	t.Cleanup(w.close)
	return w, b, in
}

func TestNativeBrowserRequestCancellationAndClose(t *testing.T) {
	for _, deadline := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel", true: "deadline"}[deadline], func(t *testing.T) {
			w, b, _ := unitWorker(t, true)
			written := make(chan struct{})
			w.input = &notifyingInput{written: written}
			scope := b.Scope
			scope.Call = ToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
			ctx, cancel := context.WithCancel(t.Context())
			if deadline {
				cancel()
				ctx, cancel = context.WithTimeout(t.Context(), 30*time.Millisecond)
			}
			defer cancel()
			done := make(chan protocol.Message, 1)
			go func() { done <- w.handle(ctx, unitOp(b, scope, "browser-call")) }()
			if !deadline {
				select {
				case <-written:
				case <-time.After(time.Second):
					t.Fatal("browser call did not start")
				}
				cancel()
			}
			select {
			case resp := <-done:
				testutil.Check(t, resp.Error != "", resp)
			case <-time.After(time.Second):
				t.Fatal("cancelled request retained the browser mutex")
			}
			w.close()
		})
	}

	w, _, _ := unitWorker(t, true)
	started, release, exited := make(chan struct{}), make(chan struct{}), make(chan struct{})
	defer func() {
		for _, ch := range []chan struct{}{release, exited} {
			select {
			case <-ch:
			default:
				close(ch)
			}
		}
	}()
	w.wait = exited
	w.proxyStop = func() { close(started); <-release }
	w.abort()
	<-started
	done := make(chan struct{})
	go func() { w.close(); close(done) }()
	select {
	case <-done:
		t.Fatal("close returned while abort teardown was still running")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	select {
	case <-done:
		t.Fatal("close returned before Chromium exit")
	case <-time.After(30 * time.Millisecond):
	}
	close(exited)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("close did not join abort teardown")
	}
}

func TestNativeBrowserGatewayWorkerAndTools(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	b := unitBootstrap()
	testutil.Must(t, b.validate())
	gw, err := newNativeBrowserGateway(ctx, b)
	testutil.Must(t, err)
	srv := httptest.NewServer(gw)
	t.Cleanup(func() { cancel(); srv.Close(); gw.close() })
	hdr := http.Header{"Authorization": {"Bearer " + b.Token}}

	// /readyz succeeds without auth; wrong bearer token on /operation is rejected with 403.
	rz, err := http.Get(srv.URL + "/readyz")
	testutil.Must(t, err)
	rz.Body.Close()
	testutil.Check(t, rz.StatusCode == 200, rz.StatusCode)

	badReq, _ := http.NewRequest("POST", srv.URL+nativeBrowserOperationPath, strings.NewReader("{}"))
	badReq.Header.Set("Authorization", "Bearer wrong")
	badResp, err := http.DefaultClient.Do(badReq)
	testutil.Must(t, err)
	badResp.Body.Close()
	testutil.Check(t, badResp.StatusCode == 403, badResp.StatusCode)

	// Unsupported actions are rejected cleanly.
	s := b.Scope
	opBody, _ := json.Marshal(unitOp(b, s, "unsupported-action"))
	req, _ := http.NewRequest("POST", srv.URL+nativeBrowserOperationPath, bytes.NewReader(opBody))
	req.Header = hdr.Clone()
	opResp, err := http.DefaultClient.Do(req)
	testutil.Must(t, err)
	var opReply protocol.Message
	testutil.Must(t, json.NewDecoder(opResp.Body).Decode(&opReply))
	opResp.Body.Close()
	testutil.Check(t, opResp.StatusCode == 200 && opReply.Error != "", opReply)

	// Worker page tracking & image size bounds.
	snapCall := ToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	w, wb, in := unitWorker(t, true)
	w.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"content":[{"type":"text","text":"Snap"}],"structuredContent":{"url":"http://web.kabiro.invalid/form?q=1#f"}}`)}
	sc := wb.Scope
	sc.Call = snapCall
	r1 := w.handle(context.Background(), unitOp(wb, sc, "browser-call"))
	var res browserMCPContent
	testutil.Check(t, r1.Error == "" && json.Unmarshal([]byte(r1.Data), &res) == nil && res.Page == "/form" && strings.Contains(in.String(), "agent_browser_snapshot"), res)

	imgMsg := func(raw []byte, mime string) []byte {
		b, _ := json.Marshal(map[string]any{"content": []map[string]string{{"type": "image", "mimeType": mime, "data": base64.StdEncoding.EncodeToString(raw)}}})
		return b
	}
	_, eOK := boundBrowserResult("browser_screenshot", imgMsg([]byte("png-bytes"), "image/png"))
	_, eJpg := boundBrowserResult("browser_screenshot", imgMsg([]byte("jpeg-bytes"), "image/jpeg"))
	_, eBad := boundBrowserResult("browser_screenshot", imgMsg([]byte("gif-bytes"), "image/gif"))
	env, eEnv := browserWorkerEnv(b.Apps)
	testutil.Check(t, eOK == nil && eJpg == nil && eBad != nil && eEnv == nil && strings.Contains(strings.Join(env, "\n"), "web.kabiro.invalid"), "img/env")

	// Tool allowlist & truncation.
	for _, tc := range [][3]string{
		{"browser_open", `{"app":"web","path":"/s?p=1"}`, "agent_browser_open"},
		{"browser_snapshot", `{}`, "agent_browser_snapshot"}, {"browser_console", `{}`, "agent_browser_console"},
		{"browser_screenshot", `{}`, "agent_browser_screenshot"}, {"browser_click", `{"uid":"e1"}`, "agent_browser_click"},
		{"browser_fill", `{"uid":"@e1","value":"v"}`, "agent_browser_fill"}, {"browser_wait", `{"text":"ok"}`, "agent_browser_wait_for_text"},
		{"browser_resize", `{"width":390,"height":720}`, "agent_browser_set_viewport"}, {"browser_press_key", `{"key":"Tab"}`, "agent_browser_press"},
	} {
		call, err := resolveBrowserTool(b.Apps, true, ToolCall{Name: tc[0], Arguments: json.RawMessage(tc[1])})
		testutil.Check(t, err == nil && call.Name == tc[2], tc[0])
	}
	for _, bad := range [][2]string{{"agent_browser_eval", `{}`}, {"browser_open", `{"app":"web","path":"//evil/"}`}, {"browser_click", `{}`}} {
		_, err := resolveBrowserTool(b.Apps, true, ToolCall{Name: bad[0], Arguments: json.RawMessage(bad[1])})
		testutil.Check(t, err != nil, bad)
	}
	enc, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": strings.Repeat("ä", 20000)}}})
	bCon, err := boundBrowserResult("browser_console", enc)
	testutil.Check(t, err == nil && len(bCon.Content[0].Text) <= 8<<10 && utf8.ValidString(bCon.Content[0].Text), "trunc")
}

func TestNativeBrowserUpstreamProxyAndConfinement(t *testing.T) {
	b := unitBootstrap()
	cookies := []string{"s=1; HttpOnly"}
	upgrader := websocket.Upgrader{Subprotocols: []string{"owned-app"}, CheckOrigin: func(*http.Request) bool { return true }}
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Kabiro-Browser-Token") != b.Token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if websocket.IsWebSocketUpgrade(r) {
			c, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			mt, data, err := c.ReadMessage()
			if err == nil {
				_ = c.WriteMessage(mt, data)
			}
			return
		}
		for _, ck := range cookies {
			w.Header().Add("Set-Cookie", ck)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, r.URL.RequestURI())
	}))
	defer upstreamSrv.Close()

	up, err := newBrowserAppUpstream(upstreamSrv.URL+"/internal/browser-app/s1", b.Token, "")
	testutil.Must(t, err)
	proxy, err := newBrowserAppProxy(context.Background(), b.Apps, up)
	testutil.Must(t, err)
	defer proxy.close()
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.URL.Scheme, r.URL.Host = "http", "web.kabiro.invalid"
		proxy.ServeHTTP(w, r)
	}))
	defer proxySrv.Close()

	hResp, err := http.Post(proxySrv.URL+"/submit?k=1", "text/plain", strings.NewReader("body"))
	testutil.Must(t, err)
	gotBody, _ := io.ReadAll(hResp.Body)
	hResp.Body.Close()
	testutil.Check(t, hResp.StatusCode == 201 && reflect.DeepEqual(hResp.Header.Values("Set-Cookie"), cookies) &&
		string(gotBody) == "/internal/browser-app/s1/web/submit?k=1", string(gotBody))

	c, resp, err := (&websocket.Dialer{Subprotocols: []string{"owned-app"}}).Dial(testutil.WSURL(proxySrv)+"/hmr", nil)
	if resp != nil {
		resp.Body.Close()
	}
	testutil.Must(t, err)
	testutil.Must(t, c.WriteMessage(websocket.TextMessage, []byte("hello")))
	k, d, err := c.ReadMessage()
	c.Close()
	testutil.Check(t, err == nil && k == websocket.TextMessage && string(d) == "hello", string(d))

	var escaped atomic.Int32
	infra := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { escaped.Add(1) }))
	defer infra.Close()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Kabiro-Browser-Token") != "tok-1" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/web/escape" {
			http.Redirect(w, r, infra.URL+"/secret", http.StatusFound)
		} else {
			_, _ = io.WriteString(w, r.URL.RequestURI())
		}
	}))
	defer app.Close()
	upstream, err := newBrowserAppUpstream(app.URL, "tok-1", "")
	testutil.Must(t, err)
	revCtx, revCancel := context.WithCancel(context.Background())
	pProxy, err := newBrowserAppProxy(revCtx, []protocol.Channel{{Name: "web", Kind: "app", Target: app.URL}}, upstream)
	testutil.Must(t, err)
	defer pProxy.close()
	pSrv := httptest.NewServer(pProxy)
	defer pSrv.Close()
	pu, _ := url.Parse(pSrv.URL)
	cl := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu)}, Timeout: time.Second}
	rEsc, err := cl.Get("http://web.kabiro.invalid/escape")
	testutil.Must(t, err)
	rEsc.Body.Close()
	recDeny := httptest.NewRecorder()
	pProxy.ServeHTTP(recDeny, httptest.NewRequest("GET", "http://169.254.169.254/", nil))
	revCancel()
	recGone := httptest.NewRecorder()
	pProxy.ServeHTTP(recGone, httptest.NewRequest("GET", "http://web.kabiro.invalid/", nil))
	makeApps := func(n int) []protocol.Channel {
		out := make([]protocol.Channel, n)
		for i := range n {
			out[i] = protocol.Channel{Name: fmt.Sprintf("app-%d", i), Kind: "app", Target: fmt.Sprintf("http://127.0.0.1:%d", 4300+i)}
		}
		return out
	}
	_, e8 := newBrowserAppProxy(context.Background(), makeApps(browserMaxApps), upstream)
	_, e9 := newBrowserAppProxy(context.Background(), makeApps(browserMaxApps+1), upstream)
	_, eNil := newBrowserAppProxy(context.Background(), makeApps(1), nil)
	testutil.Check(t, rEsc.StatusCode == 403 && escaped.Load() == 0 && recDeny.Code == 403 && recGone.Code == 410 && e8 == nil && e9 != nil && eNil != nil, "proxy")
}

func TestAssignableBrowserGatewayLifecycle(t *testing.T) {
	gw := &assignableBrowserGateway{ctx: t.Context()}
	defer gw.close()
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	testutil.Check(t, rec.Code == http.StatusOK, rec.Code)

	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/operation", nil))
	testutil.Check(t, rec.Code == http.StatusPreconditionRequired, rec.Code)

	boot := unitBootstrap()
	boot.AppProxyURL = "https://kabiro.test/internal/browser-app/" + boot.Scope.SessionID
	boot.Token = "tok-a"
	body, err := json.Marshal(boot)
	testutil.Must(t, err)

	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/assign", bytes.NewReader(body)))
	testutil.Check(t, rec.Code == http.StatusOK, rec.Code, rec.Body.String())

	// Same session + token is idempotent.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/assign", bytes.NewReader(body)))
	testutil.Check(t, rec.Code == http.StatusOK, rec.Code)

	// Different token conflicts.
	boot.Token = "tok-b"
	body2, _ := json.Marshal(boot)
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/assign", bytes.NewReader(body2)))
	testutil.Check(t, rec.Code == http.StatusConflict, rec.Code)
}
