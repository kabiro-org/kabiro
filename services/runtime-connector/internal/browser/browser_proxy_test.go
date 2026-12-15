package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func testBrowserProxy(t *testing.T, ctx context.Context, app *httptest.Server) *browserAppProxy {
	t.Helper()
	target, err := url.Parse(app.URL)
	mustOK(t, err)
	proxy, err := newBrowserAppProxy(ctx, []protocol.Channel{
		{Name: "web", Kind: "app", Target: app.URL},
		{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:15100"},
		{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:15101"},
	}, nil)
	mustOK(t, err)
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		check(t, addr == net.JoinHostPort("127.0.0.1", target.Port()), "unassigned dial", addr)
		return (&net.Dialer{}).DialContext(ctx, network, target.Host)
	}
	tr := proxy.transport.(*browserHTTPTransport)
	tr.ordinary.DialContext, tr.read.DialContext = dial, dial
	t.Cleanup(proxy.close)
	return proxy
}

func serveProxy(proxy http.Handler, method, target string, body io.Reader, headers ...[2]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, body)
	for _, h := range headers {
		req.Header.Set(h[0], h[1])
	}
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)
	return rec
}

func TestBrowserProxyRoutingBoundsRedirectsAndRevocation(t *testing.T) {
	var hits, writes, escaped atomic.Int32
	infra := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { escaped.Add(1) }))
	defer infra.Close()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		check(t, r.Header.Get("Proxy-Authorization") == "" && r.Header.Get("X-Forwarded-Host") == "", "leaked header")
		switch r.URL.Path {
		case "/cold":
			if r.Method == http.MethodPost {
				writes.Add(1)
			}
			select {
			case <-time.After(100 * time.Millisecond):
				_, _ = io.WriteString(w, "cold App ready")
			case <-r.Context().Done():
			}
		case "/escape":
			http.Redirect(w, r, infra.URL+"/secret", http.StatusFound)
		case "/relative":
			http.Redirect(w, r, "/allowed?view=1", http.StatusFound)
		case "/ws":
			if c, e := (&websocket.Upgrader{}).Upgrade(w, r, nil); e == nil {
				defer c.Close()
				for k, b, e := c.ReadMessage(); e == nil && c.WriteMessage(k, b) == nil; k, b, e = c.ReadMessage() {
				}
			}
		default:
			_, _ = io.WriteString(w, r.URL.RequestURI())
		}
	}))
	defer app.Close()

	// Pin destination, strip proxy/forwarded headers, reject denied targets/methods/oversize body, cold read vs write timeout.
	proxy := testBrowserProxy(t, context.Background(), app)
	tr := proxy.transport.(*browserHTTPTransport)
	check(t, tr.ordinary.Proxy == nil && tr.read.Proxy == nil && tr.ordinary.ResponseHeaderTimeout == 5*time.Second && tr.read.ResponseHeaderTimeout == 20*time.Second, "transport")
	for _, origin := range []string{"http://web.kabiro.invalid", app.URL} {
		rec := serveProxy(proxy, "GET", origin+"/screen?q=1", nil, [2]string{"Proxy-Authorization", "strip"}, [2]string{"X-Forwarded-Host", "evil.invalid"})
		check(t, rec.Code == 200 && rec.Body.String() == "/screen?q=1", origin)
	}
	check(t, hits.Load() == 2, "hits")

	hits.Store(0)
	for _, target := range []string{
		"http://127.0.0.1:15100/", "http://127.0.0.1:15101/", "http://169.254.169.254/latest/meta-data/",
		"http://metadata.google.internal/", "http://10.0.0.1/", "http://172.18.0.2/", "http://[::1]:15100/",
		"http://2130706433:15100/", "http://web.kabiro.invalid:3000/", "http://web.kabiro.invalid.evil.invalid/",
		"http://other.kabiro.invalid/", "https://web.kabiro.invalid/", "file:///etc/passwd", "http://user:password@web.kabiro.invalid/",
	} {
		rec := serveProxy(proxy, "GET", target, nil)
		check(t, rec.Code == 403 && !strings.Contains(rec.Body.String(), "password"), target)
	}
	for _, m := range []string{http.MethodConnect, http.MethodTrace} {
		check(t, serveProxy(proxy, m, "http://web.kabiro.invalid/", nil).Code == 403, m)
	}
	reqOver := httptest.NewRequest("POST", "http://web.kabiro.invalid/write", strings.NewReader(strings.Repeat("x", maxBrowserRequestBytes+1)))
	reqOver.ContentLength, reqOver.TransferEncoding = -1, []string{"chunked"}
	recOver := httptest.NewRecorder()
	proxy.ServeHTTP(recOver, reqOver)
	check(t, recOver.Code == 413 && hits.Load() == 0, "oversize")

	tr.ordinary.ResponseHeaderTimeout, tr.read.ResponseHeaderTimeout = 20*time.Millisecond, 2*time.Second
	for _, tc := range []struct {
		m    string
		want int
	}{{"GET", 200}, {"HEAD", 200}, {"POST", 503}} {
		check(t, serveProxy(proxy, tc.m, "http://web.kabiro.invalid/cold", nil, [2]string{"Accept", "text/html"}).Code == tc.want, tc.m)
	}
	check(t, writes.Load() == 1, "write replayed")

	// Redirect boundary + revocation closing live WS and incomplete body + 410.
	revCtx, revCancel := context.WithCancel(context.Background())
	revHandler := testBrowserProxy(t, revCtx, app)
	revSrv := httptest.NewServer(revHandler)
	defer revSrv.Close()
	pu, _ := url.Parse(revSrv.URL)
	ctr := &http.Transport{Proxy: http.ProxyURL(pu)}
	defer ctr.CloseIdleConnections()
	client := &http.Client{Transport: ctr, Timeout: time.Second}
	for _, p := range []string{"escape", "relative"} {
		r, err := client.Get("http://web.kabiro.invalid/" + p)
		mustOK(t, err)
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		check(t, (p == "escape" && r.StatusCode == 403) || (p == "relative" && r.StatusCode == 200 && string(b) == "/allowed?view=1"), p)
	}
	check(t, escaped.Load() == 0, "redirect escaped")

	wsReq, _ := http.NewRequest("GET", "http://web.kabiro.invalid/ws", nil)
	wsReq.Header = http.Header{"Connection": {"Upgrade"}, "Upgrade": {"websocket"}, "Sec-WebSocket-Version": {"13"}, "Sec-WebSocket-Key": {"dGhlIHNhbXBsZSBub25jZQ=="}, "Origin": {"http://web.kabiro.invalid"}}
	wsResp, err := ctr.RoundTrip(wsReq)
	mustOK(t, err)
	defer wsResp.Body.Close()
	wsConn := wsResp.Body.(io.ReadWriteCloser)
	msg := []byte("before Stop")
	_, err = wsConn.Write(append([]byte{0x81, 0x80 | byte(len(msg)), 0, 0, 0, 0}, msg...))
	mustOK(t, err)
	echo := make([]byte, len(msg)+2)
	_, err = io.ReadFull(wsConn, echo)
	check(t, wsResp.StatusCode == 101 && err == nil && string(echo[2:]) == string(msg), "ws echo")

	pr, pw := io.Pipe()
	defer pw.Close()
	incReq := httptest.NewRequest("POST", "http://web.kabiro.invalid/write", nil)
	incReq.Body, incReq.ContentLength = pr, -1
	incRec, incDone := httptest.NewRecorder(), make(chan struct{})
	go func() { revHandler.ServeHTTP(incRec, incReq); close(incDone) }()
	_, err = pw.Write([]byte("partial"))
	mustOK(t, err)
	revCancel()
	wsClosed := make(chan error, 1)
	go func() { _, e := wsConn.Read(make([]byte, 1)); wsClosed <- e }()
	awaitSig(t, incDone, time.Second, "body cancel")
	check(t, awaitChan(t, wsClosed, "ws close") != nil && incRec.Code == 410 && serveProxy(revHandler, "GET", "http://web.kabiro.invalid/", nil).Code == 410, "revoked")

	// Channel validation & 8-App cap.
	for _, ch := range [][]protocol.Channel{
		{{Name: "ide", Kind: "ide", Target: "http://localhost:15100"}}, {{Name: "web", Kind: "app", Target: "http://8.8.8.8:4300"}},
		{{Name: "web", Kind: "app", Target: "http://localhost:70000"}}, {{Name: "web", Kind: "app", Target: "http://localhost:4300"}, {Name: "other", Kind: "app", Target: "http://localhost:4300"}},
	} {
		_, err := newBrowserAppProxy(context.Background(), ch, nil)
		check(t, err != nil, ch)
	}
	makeApps := func(n int) []protocol.Channel {
		out := make([]protocol.Channel, n)
		for i := range n {
			out[i] = protocol.Channel{Name: fmt.Sprintf("app-%d", i), Kind: "app", Target: fmt.Sprintf("http://127.0.0.1:%d", 4300+i), HealthPath: "/health"}
		}
		return out
	}
	_, err = newBrowserAppProxy(context.Background(), makeApps(browserMaxApps), nil)
	mustOK(t, err)
	_, err = newBrowserAppProxy(context.Background(), makeApps(browserMaxApps+1), nil)
	check(t, err != nil && err.Error() == "browser requires between one and 8 declared Apps", err)
}

func TestBrowserHTTPObservationsAndToolAllowlist(t *testing.T) {
	var mode string
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "auth":
			check(t, r.Header.Get("Authorization") == "Bearer private-request-secret", "auth")
			w.Header().Add("Set-Cookie", "session=private-cookie-secret; Path=/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=3600")
			w.Header().Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("X-Private", "private-response-secret")
		case "dup":
			for range 2 {
				w.Header().Add("Access-Control-Allow-Origin", r.Header.Get("Origin"))
				w.Header().Add("Access-Control-Allow-Credentials", "true")
			}
		case "over":
			w.Header().Set("Access-Control-Allow-Origin", "https://private-origin-secret.invalid")
			w.Header().Set("Access-Control-Allow-Credentials", "private-credentials-secret")
			w.Header().Set("Vary", "Accept-Encoding, Origin")
			for i := range 9 {
				w.Header().Add("Set-Cookie", "session"+strconv.Itoa(i)+"=private-cookie-secret; Domain=private-domain-secret.invalid; Path=/admin; SameSite=None; Secure; Partitioned")
			}
		case "large":
			for i := range 4 {
				w.Header().Add("Set-Cookie", strings.Repeat("c", 127)+strconv.Itoa(i)+"=secret; Path=/"+strings.Repeat("p", 511)+"; Domain=web.kabiro.invalid; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=9223372036854775807; Expires=Fri, 31 Dec 9999 23:59:59 GMT")
			}
		}
		w.WriteHeader(204)
	}))
	defer app.Close()

	mode = "auth"
	proxy := testBrowserProxy(t, context.Background(), app)
	check(t, serveProxy(proxy, "POST", "http://web.kabiro.invalid/admin/login?secret=private-query-secret", strings.NewReader("private-body-secret"),
		[2]string{"Authorization", "Bearer private-request-secret"}, [2]string{"Origin", "http://web.kabiro.invalid"}).Code == 204, "auth")
	page := proxy.observationPage("web", 0)
	wire, _ := json.Marshal(page)
	got, c := page.Observations[0], page.Observations[0].Cookies[0]
	check(t, len(page.Observations) == 1 && got.Method == "POST" && got.Path == "/admin/login" && got.Status == 204 && got.CORS.AppAllowOrigin == app.URL && got.CORS.BrowserAllowOrigin == "http://web.kabiro.invalid" && got.CORS.AllowCredentials == "true" && c.Name == "session" && c.Path == "/admin" && c.HTTPOnly && c.Secure && c.SameSite == "lax" && c.MaxAge == 3600, string(wire))
	for _, s := range []string{"private-request-secret", "private-cookie-secret", "private-query-secret", "private-body-secret", "private-response-secret", "Authorization", "X-Private"} {
		check(t, !strings.Contains(string(wire), s), s)
	}
	for _, tgt := range []string{"/observations?app=web&after=0", "http://kabiro-browser-observations.invalid/observations?app=web&after=0", "http://127.0.0.1/observations?app=web&after=0"} {
		check(t, serveProxy(proxy, "GET", tgt, nil).Code == 403, tgt)
	}
	check(t, len(proxy.observationPage("other", 0).Observations) == 0, "cross-app")

	mode = "dup"
	pDup := testBrowserProxy(t, context.Background(), app)
	serveProxy(pDup, "GET", "http://web.kabiro.invalid/", nil, [2]string{"Origin", "http://web.kabiro.invalid"})
	cors := pDup.observationPage("web", 0).Observations[0].CORS
	check(t, cors.AllowOriginHeaders == 2 && cors.CredentialHeaders == 2 && cors.BrowserOriginHeaders == 1 && cors.AppAllowOrigin == "multiple-or-invalid" && cors.AllowCredentials == "multiple-or-invalid", cors)

	mode = "over"
	pOver := testBrowserProxy(t, context.Background(), app)
	for range browserHTTPHistorySize + 3 {
		serveProxy(pOver, "PRIVATE-METHOD-SECRET", "http://web.kabiro.invalid/"+strings.Repeat("x", 513)+"?private-query-secret=1", nil, [2]string{"Origin", "https://private-request-origin-secret.invalid"})
	}
	pg := pOver.observationPage("web", 0)
	obs, ow := pg.Observations[0], func() []byte { b, _ := json.Marshal(pg); return b }()
	check(t, len(pOver.observations.records) == browserHTTPHistorySize && len(pg.Observations) == browserHTTPPageSize && pg.HistoryTruncated && pg.More && obs.Sequence == 4 && obs.OmittedCookieHeaders == 5 && len(obs.Cookies) == 4 && obs.RequestOrigin == "redacted-or-invalid" && obs.CORS.AppAllowOrigin == "redacted-or-invalid" && obs.CORS.AllowCredentials == "invalid" && obs.CORS.VaryOrigin && obs.Method == "OTHER" && strings.Contains(obs.Path, "omitted") && obs.Cookies[0].Partitioned && obs.Cookies[0].Domain == "redacted-or-invalid" && len(ow) <= 32<<10 && !strings.Contains(string(ow), "private-"), "over")
	seen := len(pg.Observations)
	for pg.More {
		prev := pg.NextAfter
		pg = pOver.observationPage("web", prev)
		check(t, !pg.HistoryTruncated && pg.NextAfter > prev, "cursor")
		seen += len(pg.Observations)
	}
	check(t, seen == browserHTTPHistorySize && len(pOver.observationPage("web", pg.NextAfter).Observations) == 0, seen)

	mode = "large"
	pLarge := testBrowserProxy(t, context.Background(), app)
	for range browserHTTPPageSize + 1 {
		serveProxy(pLarge, "GET", "http://web.kabiro.invalid/"+strings.Repeat("p", 511), nil)
	}
	var cursor uint64
	total := 0
	for {
		lp := pLarge.observationPage("web", cursor)
		enc, _ := json.Marshal(lp)
		check(t, len(enc) <= 30<<10 && lp.NextAfter > cursor && len(lp.Observations) > 0, "byte page")
		total += len(lp.Observations)
		cursor = lp.NextAfter
		if !lp.More {
			break
		}
	}
	check(t, total == browserHTTPPageSize+1, total)

	// Tool allowlist, rejections, text bounds, observed page & NewBoundedOutput.
	channels := []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "ide", Kind: "ide", Target: "http://127.0.0.1:4400"}}
	for _, tc := range []struct {
		name, args, up string
		ok             func(browserToolDispatch) bool
	}{
		{"browser_open", `{"app":"web","path":"/settings?panel=general"}`, "navigate_page", func(c browserToolDispatch) bool {
			return c.Arguments["url"] == "http://web.kabiro.invalid/settings?panel=general"
		}},
		{"browser_snapshot", `{}`, "take_snapshot", nil}, {"browser_console", `{}`, "list_console_messages", nil},
		{"browser_screenshot", `{}`, "take_screenshot", func(c browserToolDispatch) bool {
			return c.Arguments["fullPage"] == false && c.Arguments["format"] == "jpeg" && c.Arguments["quality"] == 75
		}},
		{"browser_http_observations", `{"after":12}`, "kabiro_http_observations", func(c browserToolDispatch) bool { return c.After == 12 }},
		{"browser_click", `{"uid":"1_12"}`, "click", nil}, {"browser_fill", `{"uid":"1_12","value":"New title"}`, "fill", nil},
		{"browser_wait", `{"text":"Saved"}`, "wait_for", nil},
		{"browser_resize", `{"width":390,"height":720}`, "resize_page", func(c browserToolDispatch) bool { return c.Arguments["width"] == 390 && c.Arguments["height"] == 720 }},
		{"browser_press_key", `{"key":"Tab"}`, "press_key", func(c browserToolDispatch) bool { return c.Arguments["key"] == "Tab" }},
	} {
		call, err := resolveBrowserTool(channels, 2, ToolCall{Name: tc.name, Arguments: json.RawMessage(tc.args)})
		check(t, err == nil && call.Name == tc.up && call.Arguments["pageId"] == 2 && (tc.ok == nil || tc.ok(call)), tc.name)
	}
	for _, tc := range [][2]string{
		{"evaluate_script", `{"function":"() => fetch('http://metadata/')"}`}, {"new_page", `{"url":"http://web.kabiro.invalid/"}`},
		{"upload_file", `{"filePath":"/etc/passwd"}`}, {"browser_open", `{"app":"ide"}`}, {"browser_open", `{"app":"other"}`},
		{"browser_open", `{"app":"web","path":"//metadata/"}`}, {"browser_open", `{"app":"web","path":"/\\metadata/"}`},
		{"browser_open", `{"app":"web","path":"http://metadata/"}`}, {"browser_open", `{"app":"web","url":"http://metadata/"}`},
		{"browser_snapshot", `{"filePath":"/tmp/leak"}`}, {"browser_screenshot", `{"fullPage":true}`}, {"browser_console", `{"pageSize":10000}`},
		{"browser_http_observations", `{"url":"http://metadata/"}`}, {"browser_http_observations", `{"app":"other"}`},
		{"browser_http_observations", `{"after":null}`}, {"browser_http_observations", `{"after":-1}`}, {"browser_http_observations", `{"after":1.5}`},
		{"browser_http_observations", `{"after":9007199254740992}`}, {"browser_click", `{"uid":"1_2","pageId":999}`},
		{"browser_fill", `{"uid":"../file","value":"new"}`}, {"browser_resize", `{"width":319,"height":720}`},
		{"browser_resize", `{"width":1281,"height":720}`}, {"browser_resize", `{"width":390,"height":721}`},
		{"browser_resize", `{"width":390,"height":0}`}, {"browser_resize", `{"width":390.5,"height":720}`},
		{"browser_resize", `{"width":390,"height":720,"pageId":999}`}, {"browser_press_key", `{"key":"Control+L"}`},
		{"browser_press_key", `{"key":"Enter","text":"script"}`}, {"browser_snapshot", `null`}, {"browser_snapshot", `{} {}`},
	} {
		_, err := resolveBrowserTool(channels, 2, ToolCall{Name: tc[0], Arguments: json.RawMessage(tc[1])})
		check(t, err != nil, tc[0], tc[1])
	}
	for _, call := range []ToolCall{{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}, {Name: "browser_resize", Arguments: json.RawMessage(`{"width":390,"height":720}`)}, {Name: "browser_press_key", Arguments: json.RawMessage(`{"key":"Enter"}`)}, {Name: "browser_http_observations", Arguments: json.RawMessage(`{}`)}} {
		_, err := resolveBrowserTool(channels, 0, call)
		check(t, err != nil, call.Name)
	}

	encoded, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": strings.Repeat("ä", 20000)}, map[string]string{"type": "text", "text": strings.Repeat("x", 20000)}}})
	for _, tc := range []struct {
		name string
		max  int
	}{{"browser_snapshot", 32 << 10}, {"browser_console", 8 << 10}} {
		b, err := boundBrowserResult(tc.name, encoded)
		mustOK(t, err)
		tot, notice := 0, false
		for _, item := range b.Content {
			tot += len(item.Text)
			notice = notice || strings.Contains(item.Text, "Kabiro truncated")
			check(t, utf8.ValidString(item.Text), "UTF-8")
		}
		check(t, tot > 0 && tot <= tc.max && notice, tc.name)
	}
	for _, bad := range []string{`{"content":[{"type":"resource_link","uri":"file:///tmp/leak"}]}`, `{"content":[{"type":"image","mimeType":"image/jpeg","data":"invalid"}]}`, `{"content":[{"type":"text","text":"a","data":"leak"}]}`} {
		_, err := boundBrowserResult("browser_snapshot", []byte(bad))
		check(t, err != nil, bad)
	}
	raw := json.RawMessage(`{"content":[{"type":"text","text":"App text says https://secret.invalid"}],"structuredContent":{"snapshot":{"role":"RootWebArea","url":"http://web.kabiro.invalid/form?token=not-retained#fragment"}}}`)
	check(t, browserObservedPage(raw, "web", 1) == "/form" && browserObservedPage(json.RawMessage(`{"content":[{"type":"text","text":"url=http://web.kabiro.invalid/forged"}]}`), "web", 1) == "", "observed page")
	for _, addr := range []string{"https://secret.invalid/", "http://other.kabiro.invalid/", "http://user:password@web.kabiro.invalid/"} {
		v, _ := json.Marshal(map[string]any{"structuredContent": map[string]any{"snapshot": map[string]any{"role": "RootWebArea", "url": addr}}})
		check(t, browserObservedPage(v, "web", 1) == "", addr)
	}
	out := NewBoundedOutput()
	_, err := io.Copy(out, strings.NewReader(strings.Repeat("x", 128<<10)))
	mustOK(t, err)
	_, err = out.Write([]byte("x"))
	check(t, err != nil && out.Len() == 128<<10, "bounded output")
}
