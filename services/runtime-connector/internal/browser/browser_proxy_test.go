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
	"os"
	"path/filepath"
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
		if addr != net.JoinHostPort("127.0.0.1", target.Port()) {
			t.Errorf("proxy dialled unassigned destination %q", addr)
		}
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

func TestBrowserLoopbackProxyReachesAnAppBoundOnlyToLocalhost(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "loopback-only App") }))
	defer app.Close()
	proxy, err := newBrowserAppProxy(context.Background(), []protocol.Channel{{Name: "web", Kind: "app", Target: app.URL}}, nil)
	mustOK(t, err)
	defer proxy.close()
	rec := serveProxy(proxy, "GET", "http://web.kabiro.invalid/", nil)
	checkf(t, rec.Code == 200 && rec.Body.String() == "loopback-only App", "loopback-only App unavailable: %d %s", rec.Code, rec.Body.String())
}

func TestBrowserColdReadHeaderAllowanceDoesNotExtendOrReplayWrites(t *testing.T) {
	var writes atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			writes.Add(1)
		}
		select {
		case <-time.After(100 * time.Millisecond):
			io.WriteString(w, "cold App ready")
		case <-r.Context().Done():
		}
	}))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	tr := proxy.transport.(*browserHTTPTransport)
	check(t, tr.ordinary.ResponseHeaderTimeout == 5*time.Second && tr.read.ResponseHeaderTimeout == 20*time.Second, "read/write deadlines not bounded")
	_, bridge := newBrowserLoopbackBridge(filepath.Join(t.TempDir(), "app.sock"))
	defer bridge.CloseIdleConnections()
	check(t, bridge.ordinary.ResponseHeaderTimeout == 6*time.Second && bridge.read.ResponseHeaderTimeout == 21*time.Second, "Unix bridge deadline mismatch")
	tr.ordinary.ResponseHeaderTimeout, tr.read.ResponseHeaderTimeout = 20*time.Millisecond, 2*time.Second
	for _, tc := range []struct {
		method string
		want   int
	}{{http.MethodGet, 200}, {http.MethodHead, 200}, {http.MethodPost, http.StatusServiceUnavailable}} {
		rec := serveProxy(proxy, tc.method, "http://web.kabiro.invalid/", nil, [2]string{"Accept", "text/html"})
		checkf(t, rec.Code == tc.want, "%s got %d want %d", tc.method, rec.Code, tc.want)
	}
	check(t, writes.Load() == 1, "timed-out write was replayed")
}

func TestBrowserProxyPinsAppDestinationAndDoesNotUseEnvironmentProxy(t *testing.T) {
	var hits atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Proxy-Authorization") != "" || r.Header.Get("X-Forwarded-Host") != "" {
			t.Error("proxy credentials or spoofed routing headers reached App")
		}
		io.WriteString(w, r.URL.RequestURI())
	}))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	tr := proxy.transport.(*browserHTTPTransport)
	check(t, tr.ordinary.Proxy == nil && tr.read.Proxy == nil, "env proxy controls routing")
	for _, origin := range []string{"http://web.kabiro.invalid", app.URL} {
		rec := serveProxy(proxy, http.MethodGet, origin+"/screen?q=1", nil, [2]string{"Proxy-Authorization", "must-not-leave-browser"}, [2]string{"X-Forwarded-Host", "another-project.invalid"})
		checkf(t, rec.Code == 200 && rec.Body.String() == "/screen?q=1", "declared App failed: %d %q", rec.Code, rec.Body.String())
	}
	check(t, hits.Load() == 2, "requests did not reach exact App")
}

func TestBrowserProxyDeniesInfrastructureFilesOtherOriginsAndTunnelsBeforeDial(t *testing.T) {
	var hits atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	for _, target := range []string{
		"http://127.0.0.1:15100/", "http://127.0.0.1:15101/", "http://169.254.169.254/latest/meta-data/",
		"http://metadata.google.internal/", "http://10.0.0.1/", "http://172.18.0.2/", "http://[::1]:15100/",
		"http://2130706433:15100/", "http://web.kabiro.invalid:3000/", "http://web.kabiro.invalid.evil.invalid/",
		"http://other.kabiro.invalid/", "https://web.kabiro.invalid/", "file:///etc/passwd", "http://user:password@web.kabiro.invalid/",
	} {
		t.Run(target, func(t *testing.T) {
			rec := serveProxy(proxy, http.MethodGet, target, nil)
			checkf(t, rec.Code == 403 && !strings.Contains(rec.Body.String(), "password"), "denial failed: %d %q", rec.Code, rec.Body.String())
		})
	}
	for _, method := range []string{http.MethodConnect, http.MethodTrace} {
		check(t, serveProxy(proxy, method, "http://web.kabiro.invalid/", nil).Code == 403, "tunnel or TRACE accepted")
	}
	check(t, hits.Load() == 0, "denied request reached App")
}

func TestBrowserProxyRejectsRedirectBeforeFollowingAndRetainsDeclaredRelativeRedirect(t *testing.T) {
	var escaped atomic.Int32
	infra := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { escaped.Add(1) }))
	defer infra.Close()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/escape":
			http.Redirect(w, r, infra.URL+"/secret", http.StatusFound)
		case "/relative":
			http.Redirect(w, r, "/allowed?view=1", http.StatusFound)
		default:
			io.WriteString(w, "declared App")
		}
	}))
	defer app.Close()
	proxy := httptest.NewServer(testBrowserProxy(t, context.Background(), app))
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL)
	tr := &http.Transport{Proxy: http.ProxyURL(proxyURL)}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: time.Second}
	for _, path := range []string{"escape", "relative"} {
		resp, err := client.Get("http://web.kabiro.invalid/" + path)
		mustOK(t, err)
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		check(t, path != "escape" || resp.StatusCode == 403, "undeclared redirect followed")
		check(t, path != "relative" || (resp.StatusCode == 200 && string(body) == "declared App"), "declared redirect failed")
	}
	check(t, escaped.Load() == 0, "redirect reached infrastructure")
}

func TestBrowserProxyRejectsChunkedOversizeBeforeAnyAppWrite(t *testing.T) {
	var hits atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	req := httptest.NewRequest(http.MethodPost, "http://web.kabiro.invalid/write", strings.NewReader(strings.Repeat("x", maxBrowserRequestBytes+1)))
	req.ContentLength, req.TransferEncoding = -1, []string{"chunked"}
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)
	check(t, rec.Code == 413 && hits.Load() == 0, "oversized body reached App")
}

func TestBrowserProxyRevocationClosesWebSocketAndRejectsFurtherRequests(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil); err == nil {
			defer conn.Close()
			for {
				k, b, err := conn.ReadMessage()
				if err != nil || conn.WriteMessage(k, b) != nil {
					return
				}
			}
		}
	}))
	defer app.Close()
	handler := testBrowserProxy(t, ctx, app)
	proxy := httptest.NewServer(handler)
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL)
	tr := &http.Transport{Proxy: http.ProxyURL(proxyURL)}
	defer tr.CloseIdleConnections()
	reqCtx, cancelReq := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelReq()
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, "http://web.kabiro.invalid/live", nil)
	req.Header = http.Header{"Connection": {"Upgrade"}, "Upgrade": {"websocket"}, "Sec-WebSocket-Version": {"13"}, "Sec-WebSocket-Key": {"dGhlIHNhbXBsZSBub25jZQ=="}, "Origin": {"http://web.kabiro.invalid"}}
	resp, err := tr.RoundTrip(req)
	mustOK(t, err)
	defer resp.Body.Close()
	checkf(t, resp.StatusCode == 101, "upgrade failed: %d", resp.StatusCode)
	conn, ok := resp.Body.(io.ReadWriteCloser)
	check(t, ok, "upgrade did not return ReadWriteCloser")
	body := []byte("before Stop")
	_, err = conn.Write(append([]byte{0x81, 0x80 | byte(len(body)), 0, 0, 0, 0}, body...))
	mustOK(t, err)
	echo := make([]byte, len(body)+2)
	_, err = io.ReadFull(conn, echo)
	check(t, err == nil && string(echo[2:]) == string(body), err)
	cancel()
	closed := make(chan error, 1)
	go func() { _, err := conn.Read(make([]byte, 1)); closed <- err }()
	select {
	case err := <-closed:
		check(t, err != nil, "WebSocket retained authority after Stop")
	case <-time.After(time.Second):
		t.Fatal("revocation did not close connection")
	}
	check(t, serveProxy(handler, http.MethodGet, "http://web.kabiro.invalid/", nil).Code == 410, "new request accepted after authority ended")
}

func TestBrowserProxyRevocationInterruptsAnIncompleteRequestBody(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var hits atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer app.Close()
	proxy := testBrowserProxy(t, ctx, app)
	body, writer := io.Pipe()
	defer writer.Close()
	req := httptest.NewRequest(http.MethodPost, "http://web.kabiro.invalid/write", nil)
	req.Body, req.ContentLength = body, -1
	rec, done := httptest.NewRecorder(), make(chan struct{})
	go func() { proxy.ServeHTTP(rec, req); close(done) }()
	_, err := writer.Write([]byte("partial"))
	mustOK(t, err)
	cancel()
	awaitSig(t, done, time.Second, "revocation did not interrupt body read")
	check(t, rec.Code == 410 && hits.Load() == 0, "incomplete request retained authority")
}

func TestBrowserProxyRefusesInvalidOrAmbiguousChannels(t *testing.T) {
	for _, ch := range [][]protocol.Channel{
		{{Name: "ide", Kind: "ide", Target: "http://localhost:15100"}},
		{{Name: "web", Kind: "app", Target: "http://8.8.8.8:4300"}},
		{{Name: "web", Kind: "app", Target: "http://localhost:70000"}},
		{{Name: "web", Kind: "app", Target: "http://localhost:4300"}, {Name: "other", Kind: "app", Target: "http://localhost:4300"}},
	} {
		_, err := newBrowserAppProxy(context.Background(), ch, nil)
		check(t, err != nil, "accepted invalid or ambiguous App channels")
	}
}

func TestBrowserLoopbackBridgeRetainsOriginAndUsesOnlyAssignedUnixSocket(t *testing.T) {
	var hits atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		io.WriteString(w, "declared App through Unix")
	}))
	defer app.Close()
	dir, err := os.MkdirTemp("", "fbp-")
	mustOK(t, err)
	socket := filepath.Join(dir, "proxy.sock")
	t.Cleanup(func() { os.Remove(socket); os.Remove(dir) })
	ln, err := net.Listen("unix", socket)
	mustOK(t, err)
	outer := &http.Server{Handler: testBrowserProxy(t, context.Background(), app), ReadHeaderTimeout: time.Second}
	go outer.Serve(ln)
	defer outer.Close()
	handler, tr := newBrowserLoopbackBridge(socket)
	defer tr.CloseIdleConnections()
	bridge := httptest.NewServer(handler)
	defer bridge.Close()
	bridgeURL, _ := url.Parse(bridge.URL)
	browserTr := &http.Transport{Proxy: http.ProxyURL(bridgeURL)}
	defer browserTr.CloseIdleConnections()
	client := &http.Client{Transport: browserTr, Timeout: time.Second}
	for target, status := range map[string]int{"http://web.kabiro.invalid/": 200, "http://127.0.0.1:15100/": 403, "http://169.254.169.254/metadata/": 403, "http://other.kabiro.invalid/": 403} {
		resp, err := client.Get(target)
		mustOK(t, err)
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		checkf(t, resp.StatusCode == status, "Unix bridge %s got %d want %d", target, resp.StatusCode, status)
	}
	check(t, hits.Load() == 1, "Unix bridge dialled undeclared App")
}

func TestBrowserProxyAllowsEightAppsAndNamesTheLimitInApps(t *testing.T) {
	channels := func(n int) []protocol.Channel {
		out := make([]protocol.Channel, n)
		for i := range n {
			out[i] = protocol.Channel{Name: fmt.Sprintf("app-%d", i), Kind: "app", Target: fmt.Sprintf("http://127.0.0.1:%d", 4300+i), HealthPath: "/health"}
		}
		return out
	}
	_, err := newBrowserAppProxy(context.Background(), channels(browserMaxApps), nil)
	mustOK(t, err)
	_, err = newBrowserAppProxy(context.Background(), channels(browserMaxApps+1), nil)
	checkf(t, err != nil && err.Error() == "browser requires between one and 8 declared Apps", "nine Apps produced %v", err)
}

func TestBrowserHTTPObservationsRetainAttributesWithoutCredentials(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer private-request-secret" {
			t.Error("App did not receive authorized request")
		}
		w.Header().Add("Set-Cookie", "session=private-cookie-secret; Path=/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=3600")
		w.Header().Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Set("X-Private", "private-response-secret")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	rec := serveProxy(proxy, http.MethodPost, "http://web.kabiro.invalid/admin/login?secret=private-query-secret", strings.NewReader("private-body-secret"),
		[2]string{"Authorization", "Bearer private-request-secret"}, [2]string{"Origin", "http://web.kabiro.invalid"})
	check(t, rec.Code == http.StatusNoContent, "App request failed", rec.Code)
	page := proxy.observationPage("web", 0)
	wire, err := json.Marshal(page)
	check(t, err == nil && len(page.Observations) == 1, "missing response metadata", string(wire), err)
	got, c := page.Observations[0], page.Observations[0].Cookies[0]
	check(t, got.Method == "POST" && got.Path == "/admin/login" && got.Status == 204 && got.CORS.AppAllowOrigin == app.URL && got.CORS.BrowserAllowOrigin == "http://web.kabiro.invalid" && got.CORS.AllowCredentials == "true" && len(got.Cookies) == 1 && c.Name == "session" && c.Path == "/admin" && c.HTTPOnly && c.Secure && c.SameSite == "lax" && c.MaxAge == 3600, "metadata/cookie mismatch", string(wire))
	for _, secret := range []string{"private-request-secret", "private-cookie-secret", "private-query-secret", "private-body-secret", "private-response-secret", "Authorization", "X-Private"} {
		checkf(t, !strings.Contains(string(wire), secret), "observation exposed %q", secret)
	}
}

func TestBrowserHTTPObservationsBoundHistoryPageCookiesAndUntrustedFields(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "https://private-origin-secret.invalid")
		w.Header().Set("Access-Control-Allow-Credentials", "private-credentials-secret")
		w.Header().Set("Vary", "Accept-Encoding, Origin")
		for i := range 9 {
			w.Header().Add("Set-Cookie", "session"+strconv.Itoa(i)+"=private-cookie-secret; Domain=private-domain-secret.invalid; Path=/admin; SameSite=None; Secure; Partitioned")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	for range browserHTTPHistorySize + 3 {
		check(t, serveProxy(proxy, "PRIVATE-METHOD-SECRET", "http://web.kabiro.invalid/"+strings.Repeat("x", 513)+"?private-query-secret=1", nil, [2]string{"Origin", "https://private-request-origin-secret.invalid"}).Code == http.StatusNoContent, "App request failed")
	}
	page := proxy.observationPage("web", 0)
	check(t, len(proxy.observations.records) == browserHTTPHistorySize && len(page.Observations) == browserHTTPPageSize && page.HistoryTruncated && page.More && page.Observations[0].Sequence == 4, "history eviction mismatch", page)
	for _, obs := range page.Observations {
		check(t, obs.OmittedCookieHeaders == 5 && len(obs.Cookies) == 4 && obs.RequestOrigin == "redacted-or-invalid" && obs.CORS.AppAllowOrigin == "redacted-or-invalid" && obs.CORS.AllowCredentials == "invalid" && obs.CORS.VaryOrigin && obs.Method == "OTHER" && strings.Contains(obs.Path, "omitted") && obs.Cookies[0].Partitioned && obs.Cookies[0].Domain == "redacted-or-invalid", "limits mismatch", obs)
	}
	wire, _ := json.Marshal(page)
	check(t, len(wire) <= 32<<10 && !strings.Contains(string(wire), "private-"), "response oversized or leaked secret")
	seen := len(page.Observations)
	for page.More {
		prev := page.NextAfter
		page = proxy.observationPage("web", prev)
		check(t, !page.HistoryTruncated && page.NextAfter > prev, "cursor did not advance")
		seen += len(page.Observations)
	}
	check(t, seen == browserHTTPHistorySize, "pagination lost responses", seen)
	empty := proxy.observationPage("web", page.NextAfter)
	check(t, len(empty.Observations) == 0 && !empty.More && len(testBrowserProxy(t, context.Background(), app).observationPage("web", 0).Observations) == 0, "replay or cross-session leak")
}

func TestBrowserHTTPObservationControlCannotBeReachedThroughAppProxy(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	for _, target := range []string{"/observations?app=web&after=0", "http://kabiro-browser-observations.invalid/observations?app=web&after=0", "http://127.0.0.1/observations?app=web&after=0"} {
		check(t, serveProxy(proxy, http.MethodGet, target, nil).Code == http.StatusForbidden, "reached observation control", target)
	}
	check(t, serveProxy(proxy, http.MethodGet, "http://web.kabiro.invalid/observations?app=web&after=0", nil).Code == http.StatusNoContent, "App route replaced")
	check(t, len(proxy.observationPage("other", 0).Observations) == 0 && len(proxy.observationPage("web", 0).Observations) == 1, "observation scope mismatch")
}

func TestBrowserHTTPObservationsDoNotHideDuplicateCORSHeaders(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for range 2 {
			w.Header().Add("Access-Control-Allow-Origin", r.Header.Get("Origin"))
			w.Header().Add("Access-Control-Allow-Credentials", "true")
		}
	}))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	serveProxy(proxy, http.MethodGet, "http://web.kabiro.invalid/", nil, [2]string{"Origin", "http://web.kabiro.invalid"})
	page := proxy.observationPage("web", 0)
	check(t, len(page.Observations) == 1, "duplicate-header response not observed")
	cors := page.Observations[0].CORS
	check(t, cors.AllowOriginHeaders == 2 && cors.CredentialHeaders == 2 && cors.BrowserOriginHeaders == 1 && cors.AppAllowOrigin == "multiple-or-invalid" && cors.BrowserAllowOrigin == "http://web.kabiro.invalid" && cors.AllowCredentials == "multiple-or-invalid", "duplicate CORS hidden", cors)
}

func TestBrowserHTTPObservationsPaginateByBytesWithoutLosingLargeCookieMetadata(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for i := range 4 {
			w.Header().Add("Set-Cookie", strings.Repeat("c", 127)+strconv.Itoa(i)+"=secret; Path=/"+strings.Repeat("p", 511)+"; Domain=web.kabiro.invalid; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=9223372036854775807; Expires=Fri, 31 Dec 9999 23:59:59 GMT")
		}
	}))
	defer app.Close()
	proxy := testBrowserProxy(t, context.Background(), app)
	for range browserHTTPPageSize + 1 {
		serveProxy(proxy, http.MethodGet, "http://web.kabiro.invalid/"+strings.Repeat("p", 511), nil)
	}
	var cursor uint64
	total := 0
	for {
		page := proxy.observationPage("web", cursor)
		enc, err := json.Marshal(page)
		check(t, err == nil && len(enc) <= 30<<10 && page.NextAfter > cursor && len(page.Observations) > 0, "pagination bound/stalled", len(enc), err)
		total += len(page.Observations)
		cursor = page.NextAfter
		if !page.More {
			break
		}
	}
	check(t, total == browserHTTPPageSize+1, "pagination omitted metadata", total)
}

func TestBrowserToolAllowlistAndFixedBounds(t *testing.T) {
	channels := []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}}
	for _, tc := range []struct {
		name, args, upstream string
		verify               func(browserToolDispatch) bool
	}{
		{"browser_open", `{"app":"web","path":"/settings?panel=general"}`, "navigate_page", func(c browserToolDispatch) bool {
			return c.Arguments["url"] == "http://web.kabiro.invalid/settings?panel=general"
		}},
		{"browser_snapshot", `{}`, "take_snapshot", nil},
		{"browser_console", `{}`, "list_console_messages", nil},
		{"browser_screenshot", `{}`, "take_screenshot", func(c browserToolDispatch) bool {
			return c.Arguments["fullPage"] == false && c.Arguments["format"] == "jpeg" && c.Arguments["quality"] == 75
		}},
		{"browser_http_observations", `{"after":12}`, "kabiro_http_observations", func(c browserToolDispatch) bool { return c.After == 12 }},
		{"browser_click", `{"uid":"1_12"}`, "click", nil},
		{"browser_fill", `{"uid":"1_12","value":"New title"}`, "fill", nil},
		{"browser_wait", `{"text":"Saved"}`, "wait_for", nil},
		{"browser_resize", `{"width":390,"height":720}`, "resize_page", func(c browserToolDispatch) bool { return c.Arguments["width"] == 390 && c.Arguments["height"] == 720 }},
		{"browser_press_key", `{"key":"Tab"}`, "press_key", func(c browserToolDispatch) bool { return c.Arguments["key"] == "Tab" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			call, err := resolveBrowserTool(channels, 2, ToolCall{Name: tc.name, Arguments: json.RawMessage(tc.args)})
			checkf(t, err == nil && call.Name == tc.upstream && call.Arguments["pageId"] == 2 && (tc.verify == nil || tc.verify(call)), "unexpected dispatch: %+v %v", call, err)
		})
	}
}

func TestBrowserToolsRejectURLsFilesScriptsUnknownArgumentsAndPages(t *testing.T) {
	channels := []protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "ide", Kind: "ide", Target: "http://127.0.0.1:4400"}}
	for _, tc := range []struct{ name, args string }{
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
		t.Run(tc.name+tc.args, func(t *testing.T) {
			call, err := resolveBrowserTool(channels, 2, ToolCall{Name: tc.name, Arguments: json.RawMessage(tc.args)})
			checkf(t, err != nil, "unsupported authority reached upstream: %+v", call)
		})
	}
	for _, call := range []ToolCall{
		{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}, {Name: "browser_resize", Arguments: json.RawMessage(`{"width":390,"height":720}`)},
		{Name: "browser_press_key", Arguments: json.RawMessage(`{"key":"Enter"}`)}, {Name: "browser_http_observations", Arguments: json.RawMessage(`{}`)},
	} {
		_, err := resolveBrowserTool(channels, 0, call)
		checkf(t, err != nil, "%s without opened App allowed", call.Name)
	}
}

func TestBrowserObservationsBoundTextAcrossContentAndDenyFiles(t *testing.T) {
	encoded, _ := json.Marshal(map[string]any{"content": []any{map[string]string{"type": "text", "text": strings.Repeat("ä", 20000)}, map[string]string{"type": "text", "text": strings.Repeat("x", 20000)}}})
	for _, tc := range []struct {
		name string
		max  int
	}{{"browser_snapshot", 32 << 10}, {"browser_console", 8 << 10}} {
		bounded, err := boundBrowserResult(tc.name, encoded)
		mustOK(t, err)
		total, notice := 0, false
		for _, item := range bounded.Content {
			total += len(item.Text)
			notice = notice || strings.Contains(item.Text, "Kabiro truncated")
			check(t, utf8.ValidString(item.Text), "truncation broke UTF-8")
		}
		checkf(t, total > 0 && total <= tc.max && notice, "incorrect text bound %d", total)
		wire, err := json.Marshal(bounded)
		mustOK(t, err)
		var decoded struct{ Content []map[string]any }
		mustOK(t, json.Unmarshal(wire, &decoded))
		for _, item := range decoded.Content {
			_, ok := item["text"]
			check(t, ok, "truncated text disappeared from wire schema")
		}
	}
	for _, invalid := range []string{`{"content":[{"type":"resource_link","uri":"file:///tmp/leak"}]}`, `{"content":[{"type":"image","mimeType":"image/jpeg","data":"invalid"}]}`, `{"content":[{"type":"text","text":"a","data":"leak"}]}`} {
		_, err := boundBrowserResult("browser_snapshot", []byte(invalid))
		check(t, err != nil, "unsupported browser content exposed")
	}
}

func TestObservedPageUsesOnlyAssignedStructuredIdentity(t *testing.T) {
	raw := json.RawMessage(`{"content":[{"type":"text","text":"App text says https://secret.invalid"}],"structuredContent":{"snapshot":{"role":"RootWebArea","url":"http://web.kabiro.invalid/form?token=not-retained#fragment"}}}`)
	check(t, browserObservedPage(raw, "web", 1) == "/form", "wrong observed page")
	for _, addr := range []string{"https://secret.invalid/", "http://other.kabiro.invalid/", "http://user:password@web.kabiro.invalid/"} {
		v, _ := json.Marshal(map[string]any{"structuredContent": map[string]any{"snapshot": map[string]any{"role": "RootWebArea", "url": addr}}})
		check(t, browserObservedPage(v, "web", 1) == "", "foreign page identity accepted")
	}
	check(t, browserObservedPage(json.RawMessage(`{"content":[{"type":"text","text":"url=http://web.kabiro.invalid/forged"}]}`), "web", 1) == "", "App text became page authority")
}

func TestBrowserNativeToolObservationIsBounded(t *testing.T) {
	out := NewBoundedOutput()
	_, err := io.Copy(out, strings.NewReader(strings.Repeat("x", 128<<10)))
	mustOK(t, err)
	_, err = out.Write([]byte("x"))
	check(t, err != nil && out.Len() == 128<<10, "native tool observation grew beyond bound")
}
