package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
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

const (
	unitUID  = "01994a7d-0000-7000-8000-000000000004"
	otherUID = "01994a7d-0000-7000-8000-000000000099"
)

type unitInput struct{ bytes.Buffer }

func (*unitInput) Close() error { return nil }

func unitBootstrap() nativeBrowserBootstrap {
	return nativeBrowserBootstrap{
		Version: 1, AttemptID: "01994a7d-0000-7000-8000-000000000001", Generation: 7, Token: strings.Repeat("b", 64),
		AppProxyURL: "https://kabiro.internal/internal/browser-app/01994a7d-0000-7000-8000-000000000002",
		Scope:       RuntimeRequest{SessionID: "01994a7d-0000-7000-8000-000000000002", TurnID: "01994a7d-0000-7000-8000-000000000003", OwnerID: strings.Repeat("a", 64), AgentSessionID: "ses_unit"},
		Apps:        []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}},
	}
}

func unitOp(b nativeBrowserBootstrap, scope RuntimeRequest, action string) protocol.Message {
	data, _ := json.Marshal(scope)
	return protocol.Message{Type: "operation-request", OperationID: "01994a7d-0000-7000-8000-000000000005", AttemptID: b.AttemptID, Generation: b.Generation, Action: action, Data: string(data)}
}

func unitWorker(t *testing.T, opened bool) (*nativeBrowserWorker, nativeBrowserBootstrap, *unitInput) {
	t.Helper()
	b := unitBootstrap()
	w := newNativeBrowserWorker(context.Background(), protocol.Assignment{RuntimeAttemptID: b.AttemptID, Generation: b.Generation, Channels: b.Apps}, b.Scope)
	in := &unitInput{}
	if opened {
		w.process, w.input, w.responses, w.pageOpened, w.app = &exec.Cmd{}, in, make(chan browserMCPReply, 4), true, "web"
	}
	t.Cleanup(func() { testutil.Must(t, w.close()) })
	return w, b, in
}

func TestNativeBrowserGatewayWorkerRecordingAndTools(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	b := unitBootstrap()
	testutil.Must(t, b.validate())
	gw, err := newNativeBrowserGateway(ctx, b, unitUID)
	testutil.Must(t, err)
	srv := httptest.NewServer(gw)
	t.Cleanup(func() { gw.mu.Lock(); gw.closing = true; gw.mu.Unlock(); cancel(); srv.Close(); gw.handlers.Wait(); gw.close() })
	hdr := http.Header{"Authorization": {"Bearer " + b.Token}, "X-Kabiro-Actor-Uid": {unitUID}, "X-Kabiro-Browser-Session": {b.Scope.SessionID}}

	// /readyz succeeds without auth; invalid headers/queries on /operation are rejected with 403.
	rz, err := http.Get(srv.URL + "/readyz")
	testutil.Must(t, err)
	rz.Body.Close()
	testutil.Check(t, rz.StatusCode == 200, rz.StatusCode)

	for _, mut := range []func(http.Header){
		func(h http.Header) { h.Set("X-Kabiro-Actor-Uid", otherUID) },
		func(h http.Header) { h.Set("Origin", "https://evil.test") },
		func(h http.Header) { h.Set("Authorization", "Bearer wrong") },
	} {
		h := hdr.Clone()
		mut(h)
		req, _ := http.NewRequest("POST", srv.URL+nativeBrowserOperationPath, strings.NewReader("{}"))
		req.Header = h
		resp, err := http.DefaultClient.Do(req)
		testutil.Must(t, err)
		resp.Body.Close()
		testutil.Check(t, resp.StatusCode == 403, resp.StatusCode)
	}

	s := b.Scope
	s.ExpiresAt = time.Now().Add(20 * time.Second)
	opBody, _ := json.Marshal(unitOp(b, s, "browser-recording-start"))
	req, _ := http.NewRequest("POST", srv.URL+nativeBrowserOperationPath, bytes.NewReader(opBody))
	req.Header = hdr.Clone()
	opResp, err := http.DefaultClient.Do(req)
	testutil.Must(t, err)
	var opReply protocol.Message
	testutil.Must(t, json.NewDecoder(opResp.Body).Decode(&opReply))
	opResp.Body.Close()
	testutil.Check(t, opResp.StatusCode == 200 && opReply.Error != "", opReply)

	// Worker page tracking, failed nav, recording & JPEG bounds.
	snapCall := ToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	w, wb, in := unitWorker(t, true)
	w.recordingDir = t.TempDir()
	w.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"content":[{"type":"text","text":"Snap"}],"structuredContent":{"url":"http://web.kabiro.invalid/form?q=1#f"}}`)}
	sc := wb.Scope
	sc.ExpiresAt, sc.Call = time.Now().Add(20*time.Second), snapCall
	r1 := w.handle(context.Background(), unitOp(wb, sc, "browser-call"))
	var res browserMCPContent
	testutil.Check(t, r1.Error == "" && json.Unmarshal([]byte(r1.Data), &res) == nil && res.Page == "/form" && strings.Contains(in.String(), "agent_browser_snapshot"), res)

	w.responses <- browserMCPReply{ID: 2, Result: json.RawMessage(`{"content":[{"type":"text","text":"Started"}]}`)}
	_, err = w.runRecordingOperation("browser-recording-start")
	testutil.Must(t, err)
	w.recordingStarted = time.Now().Add(-time.Second)
	payload := append([]byte{0x1a, 0x45, 0xdf, 0xa3}, bytes.Repeat([]byte("A"), 4<<10)...)
	testutil.Must(t, os.WriteFile(filepath.Join(w.recordingDir, browserRecordingFile), payload, 0600))
	w.responses <- browserMCPReply{ID: 3, Result: json.RawMessage(`{"content":[{"type":"text","text":"Stopped"}]}`)}
	fResp := w.handle(context.Background(), unitOp(wb, sc, "browser-recording-finish"))
	rec := httptest.NewRecorder()
	w.serveRecording(rec, httptest.NewRequest("GET", nativeBrowserRecordingPath, nil))
	testutil.Must(t, w.close())
	postRec := httptest.NewRecorder()
	w.serveRecording(postRec, httptest.NewRequest("GET", nativeBrowserRecordingPath, nil))
	testutil.Check(t, fResp.Error == "" && rec.Code == 200 && bytes.Equal(rec.Body.Bytes(), payload) && postRec.Code == 404, "rec")

	jpg, err := os.ReadFile("testdata/browser-fast-jpeg.jpg")
	testutil.Must(t, err)
	imgMsg := func(raw []byte) []byte {
		b, _ := json.Marshal(map[string]any{"content": []map[string]string{{"type": "image", "mimeType": "image/jpeg", "data": base64.StdEncoding.EncodeToString(raw)}}})
		return b
	}
	_, eOK := boundBrowserResult("browser_screenshot", imgMsg(jpg))
	var ov bytes.Buffer
	_ = jpeg.Encode(&ov, image.NewRGBA(image.Rect(0, 0, 1281, 1)), nil)
	_, eBad := boundBrowserResult("browser_screenshot", imgMsg(ov.Bytes()))
	env, eEnv := browserWorkerEnv(b.Apps)
	testutil.Check(t, eOK == nil && eBad != nil && eEnv == nil && strings.Contains(strings.Join(env, "\n"), "web.kabiro.invalid"), "jpeg/env")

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

	// Element bounding box capture: skipped when not recording, active during recording.
	bw, bwb, bin := unitWorker(t, true)
	bsc := bwb.Scope
	bsc.ExpiresAt = time.Now().Add(20 * time.Second)
	bw.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"content":[{"type":"text","text":"Clicked"}]}`)}
	bsc.Call = ToolCall{Name: "browser_click", Arguments: json.RawMessage(`{"uid":"@e4"}`)}
	noRecResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	var noRecRes browserMCPContent
	testutil.Check(t, noRecResp.Error == "" && json.Unmarshal([]byte(noRecResp.Data), &noRecRes) == nil &&
		noRecRes.Region == nil && !strings.Contains(bin.String(), "agent_browser_get_box"), noRecRes)

	bw.recordingStarted = time.Now().Add(-time.Second)
	bw.responses <- browserMCPReply{ID: 2, Result: json.RawMessage(`{"content":[{"type":"text","text":"box"}],"structuredContent":{"response":{"success":true,"data":{"x":640,"y":360,"width":128,"height":72}}}}`)}
	bw.responses <- browserMCPReply{ID: 3, Result: json.RawMessage(`{"content":[{"type":"text","text":"Clicked"}]}`)}
	bsc.Call = ToolCall{Name: "browser_click", Arguments: json.RawMessage(`{"uid":"@e4"}`)}
	clickResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	var clickRes browserMCPContent
	testutil.Check(t, clickResp.Error == "" && json.Unmarshal([]byte(clickResp.Data), &clickRes) == nil &&
		clickRes.Region != nil && *clickRes.Region == (browserRegion{X: 0.5, Y: 0.5, Width: 0.1, Height: 0.1}) &&
		strings.Contains(bin.String(), "agent_browser_get_box"), clickRes)

	bw.responses <- browserMCPReply{ID: 4, Result: json.RawMessage(`{"content":[{"type":"text","text":"Resized"}]}`)}
	bsc.Call = ToolCall{Name: "browser_resize", Arguments: json.RawMessage(`{"width":400,"height":500}`)}
	resizeResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	testutil.Check(t, resizeResp.Error == "", resizeResp)

	bin.Reset()
	bw.responses <- browserMCPReply{ID: 5, Result: json.RawMessage(`{"content":[{"type":"text","text":"Filled"}]}`)}
	bw.responses <- browserMCPReply{ID: 6, Result: json.RawMessage(`{"content":[{"type":"text","text":"box"}],"structuredContent":{"response":{"success":true,"data":{"x":-20,"y":400,"width":120,"height":150}}}}`)}
	bsc.Call = ToolCall{Name: "browser_fill", Arguments: json.RawMessage(`{"uid":"e7","value":"hello"}`)}
	fillResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	var fillRes browserMCPContent
	fillSent := bin.String()
	testutil.Check(t, fillResp.Error == "" && json.Unmarshal([]byte(fillResp.Data), &fillRes) == nil &&
		fillRes.Region != nil && *fillRes.Region == (browserRegion{X: 0, Y: 0.8, Width: 0.25, Height: 0.2}) &&
		strings.Index(fillSent, "agent_browser_fill") < strings.Index(fillSent, "agent_browser_get_box"), fillRes)

	bw.responses <- browserMCPReply{ID: 7, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"no box"}]}`)}
	bw.responses <- browserMCPReply{ID: 8, Result: json.RawMessage(`{"content":[{"type":"text","text":"Clicked"}]}`)}
	bsc.Call = ToolCall{Name: "browser_click", Arguments: json.RawMessage(`{"uid":"@e9"}`)}
	fallbackResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	var fallbackRes browserMCPContent
	testutil.Check(t, fallbackResp.Error == "" && json.Unmarshal([]byte(fallbackResp.Data), &fallbackRes) == nil && fallbackRes.Region == nil, fallbackRes)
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

	// HTTP proxy forwards through upstream with Bearer token & preserves Set-Cookie.
	hResp, err := http.Post(proxySrv.URL+"/submit?k=1", "text/plain", strings.NewReader("body"))
	testutil.Must(t, err)
	gotBody, _ := io.ReadAll(hResp.Body)
	hResp.Body.Close()
	testutil.Check(t, hResp.StatusCode == 201 && reflect.DeepEqual(hResp.Header.Values("Set-Cookie"), cookies) &&
		string(gotBody) == "/internal/browser-app/s1/web/submit?k=1", string(gotBody))

	// WS proxy forwards through upstream with subprotocol & Bearer token.
	c, resp, err := (&websocket.Dialer{Subprotocols: []string{"owned-app"}}).Dial(testutil.WSURL(proxySrv)+"/hmr", nil)
	if resp != nil {
		resp.Body.Close()
	}
	testutil.Must(t, err)
	testutil.Must(t, c.WriteMessage(websocket.TextMessage, []byte("hello")))
	k, d, err := c.ReadMessage()
	c.Close()
	testutil.Check(t, err == nil && k == websocket.TextMessage && string(d) == "hello", string(d))

	// Proxy confinement, redirect escape, revocation & 8-App cap.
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
