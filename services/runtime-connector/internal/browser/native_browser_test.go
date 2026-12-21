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
	"sync"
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
		Scope: RuntimeRequest{SessionID: "01994a7d-0000-7000-8000-000000000002", TurnID: "01994a7d-0000-7000-8000-000000000003", OwnerID: strings.Repeat("a", 64), AgentSessionID: "ses_unit"},
		Apps:  []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}},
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
	gw := &nativeBrowserGateway{ctx: ctx, bootstrap: b, uid: unitUID}
	srv := httptest.NewServer(gw)
	t.Cleanup(func() { gw.mu.Lock(); gw.closing = true; gw.mu.Unlock(); cancel(); srv.Close(); gw.handlers.Wait() })
	hdr := http.Header{"Authorization": {"Bearer " + b.Token}, "X-Kabiro-Actor-Uid": {unitUID}, "X-Kabiro-Browser-Session": {b.Scope.SessionID}}

	for _, tc := range []struct {
		p, sub string
		mut    func(http.Header)
	}{
		{nativeBrowserPath, nativeBrowserProtocol, func(h http.Header) { h.Set("X-Kabiro-Actor-Uid", otherUID) }},
		{nativeBrowserPath, nativeBrowserProtocol, func(h http.Header) { h.Set("Origin", "https://evil.test") }},
		{nativeBrowserPath + "?q=1", nativeBrowserProtocol, nil},
		{nativeBrowserPath, "wrong", nil},
	} {
		h := hdr.Clone()
		if tc.mut != nil {
			tc.mut(h)
		}
		c, resp, err := (&websocket.Dialer{Subprotocols: []string{tc.sub}}).Dial(testutil.WSURL(srv)+tc.p, h)
		if resp != nil {
			resp.Body.Close()
		}
		if c != nil {
			c.Close()
		}
		testutil.Check(t, err != nil && resp != nil && resp.StatusCode == 403 && !gw.connected.Load(), tc)
	}
	conn, resp, err := (&websocket.Dialer{Subprotocols: []string{nativeBrowserProtocol}}).Dial(testutil.WSURL(srv)+nativeBrowserPath, hdr)
	if resp != nil {
		resp.Body.Close()
	}
	testutil.Must(t, err)
	var hello struct{ Type, SessionID string }
	testutil.Must(t, conn.ReadJSON(&hello))
	testutil.Check(t, hello.Type == "browser-connected" && hello.SessionID == b.Scope.SessionID, hello)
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
	conn.Close()
	gw.handlers.Wait()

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

	// Start recording: click captures box before clicking; fill captures box after fill scrolls into view.
	bw.recordingStarted = time.Now().Add(-time.Second)
	bw.responses <- browserMCPReply{ID: 2, Result: json.RawMessage(`{"content":[{"type":"text","text":"box"}],"structuredContent":{"response":{"success":true,"data":{"x":640,"y":360,"width":128,"height":72}}}}`)}
	bw.responses <- browserMCPReply{ID: 3, Result: json.RawMessage(`{"content":[{"type":"text","text":"Clicked"}]}`)}
	bsc.Call = ToolCall{Name: "browser_click", Arguments: json.RawMessage(`{"uid":"@e4"}`)}
	clickResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	var clickRes browserMCPContent
	testutil.Check(t, clickResp.Error == "" && json.Unmarshal([]byte(clickResp.Data), &clickRes) == nil &&
		clickRes.Region != nil && *clickRes.Region == (browserRegion{X: 0.5, Y: 0.5, Width: 0.1, Height: 0.1}) &&
		strings.Contains(bin.String(), "agent_browser_get_box"), clickRes)

	// Resize viewport and fill an element partially outside the viewport; fill runs before get_box and clips to [0..1].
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

	// If get_box returns an error, click still succeeds with nil Region.
	bw.responses <- browserMCPReply{ID: 7, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"no box"}]}`)}
	bw.responses <- browserMCPReply{ID: 8, Result: json.RawMessage(`{"content":[{"type":"text","text":"Clicked"}]}`)}
	bsc.Call = ToolCall{Name: "browser_click", Arguments: json.RawMessage(`{"uid":"@e9"}`)}
	fallbackResp := bw.handle(context.Background(), unitOp(bwb, bsc, "browser-call"))
	var fallbackRes browserMCPContent
	testutil.Check(t, fallbackResp.Error == "" && json.Unmarshal([]byte(fallbackResp.Data), &fallbackRes) == nil && fallbackRes.Region == nil, fallbackRes)
}

func TestNativeBrowserPeerRelayProxyAndBinary(t *testing.T) {
	b := unitBootstrap()
	newPeer := func() (*nativeBrowserPeer, *websocket.Conn, func()) {
		ctx, cancel := context.WithCancel(context.Background())
		conns, rel := make(chan *websocket.Conn, 1), make(chan struct{})
		up := websocket.Upgrader{Subprotocols: []string{nativeBrowserProtocol}}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if c, e := up.Upgrade(w, r, nil); e == nil {
				defer c.Close()
				conns <- c
				<-rel
			}
		}))
		conn, resp, err := (&websocket.Dialer{Subprotocols: []string{nativeBrowserProtocol}}).Dial(testutil.WSURL(srv), nil)
		if resp != nil {
			resp.Body.Close()
		}
		testutil.Must(t, err)
		peer, err := newNativeBrowserPeer(ctx, conn, b.Scope, b.Apps)
		testutil.Must(t, err)
		remote := <-conns
		return peer, remote, func() { cancel(); peer.close(); remote.Close(); close(rel); srv.Close() }
	}

	// WS relay over browserAppProxy.
	peer, remote, cleanup := newPeer()
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cleanup()
	wg.Go(func() {
		for fr, e := readNativeBrowserFrame(peer.connection); e == nil && peer.receive(fr) == nil; fr, e = readNativeBrowserFrame(peer.connection) {
		}
		peer.close()
	})
	wg.Go(func() {
		for fr, e := readNativeBrowserFrame(remote); e == nil && fr.Type != "relay-cancel"; fr, e = readNativeBrowserFrame(remote) {
			if fr.Type == "app-socket-open" {
				_ = remote.WriteJSON(nativeBrowserFrame{Type: "app-socket-ready", ID: fr.ID, Protocol: "owned-app"})
			} else if fr.Type == "app-socket-message" {
				fl := protocol.BinaryFlagWSText
				if fr.MessageType == websocket.BinaryMessage {
					fl = protocol.BinaryFlagWSBinary
				}
				w, _ := protocol.EncodeBinarySocketFrame(protocol.BinaryOpBrowserAppSocket, fl, fr.ID, fr.RawData)
				_ = remote.WriteMessage(websocket.BinaryMessage, w)
			}
		}
	})
	proxy, err := newBrowserAppProxy(peer.ctx, b.Apps, peer)
	testutil.Must(t, err)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.URL.Scheme, r.URL.Host = "http", "web.kabiro.invalid"
		proxy.ServeHTTP(w, r)
	}))
	defer srv.Close()
	c, resp, err := (&websocket.Dialer{Subprotocols: []string{"owned-app"}}).Dial(testutil.WSURL(srv)+"/hmr", nil)
	if resp != nil {
		resp.Body.Close()
	}
	testutil.Must(t, err)
	testutil.Must(t, c.WriteMessage(websocket.TextMessage, []byte("hello")))
	k, d, err := c.ReadMessage()
	c.Close()
	testutil.Check(t, err == nil && k == websocket.TextMessage && string(d) == "hello", string(d))

	// HTTP demux & binary codec.
	p2, rem2, clean2 := newPeer()
	defer clean2()
	resCh := make(chan *http.Response, 1)
	go func() {
		req, _ := http.NewRequest("POST", "http://127.0.0.1:3000/submit", strings.NewReader("body"))
		r, _ := p2.RoundTrip(req)
		resCh <- r
	}()
	var fr nativeBrowserFrame
	testutil.Must(t, rem2.ReadJSON(&fr))
	cookies := []string{"s=1; HttpOnly"}
	testutil.Must(t, p2.receive(nativeBrowserFrame{Type: "app-head", ID: fr.ID, Status: 201, Headers: http.Header{"set-cookie": cookies}}))
	r2 := <-resCh
	testutil.Must(t, p2.receive(nativeBrowserFrame{Type: "app-data", ID: fr.ID, RawData: []byte("ok")}))
	testutil.Must(t, p2.receive(nativeBrowserFrame{Type: "app-end", ID: fr.ID}))
	gotBody, _ := io.ReadAll(r2.Body)
	r2.Body.Close()
	testutil.Check(t, r2.StatusCode == 201 && reflect.DeepEqual(r2.Header.Values("Set-Cookie"), cookies) && string(gotBody) == "ok", string(gotBody))

	w1, _ := protocol.EncodeBinaryStreamFrame(protocol.BinaryOpBrowserAppData, "r1", []byte{1, 2})
	d1, e1 := decodeNativeBrowserBinary(w1)
	_, eBad := decodeNativeBrowserBinary([]byte{0x99, 1, 'a'})
	testutil.Check(t, e1 == nil && d1.Type == "app-data" && eBad != nil, "bin")

	// Proxy confinement, redirect escape, revocation & 8-App cap.
	var escaped atomic.Int32
	infra := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { escaped.Add(1) }))
	defer infra.Close()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/escape" {
			http.Redirect(w, r, infra.URL+"/secret", http.StatusFound)
		} else {
			_, _ = io.WriteString(w, r.URL.RequestURI())
		}
	}))
	defer app.Close()
	revCtx, revCancel := context.WithCancel(context.Background())
	pProxy, err := newBrowserAppProxy(revCtx, []protocol.Channel{{Name: "web", Kind: "app", Target: app.URL}}, nil)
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
	_, e8 := newBrowserAppProxy(context.Background(), makeApps(browserMaxApps), nil)
	_, e9 := newBrowserAppProxy(context.Background(), makeApps(browserMaxApps+1), nil)
	testutil.Check(t, rEsc.StatusCode == 403 && escaped.Load() == 0 && recDeny.Code == 403 && recGone.Code == 410 && e8 == nil && e9 != nil, "proxy")
}
