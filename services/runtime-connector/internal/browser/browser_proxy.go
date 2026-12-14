package browser

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxBrowserRequestBytes      = 1 << 20
	browserMaxApps              = 8
	browserRoutesPerApp         = 2
	browserHTTPHistorySize      = 64
	browserHTTPPageSize         = 8
	maxBrowserObservationCursor = 9_007_199_254_740_991
)

var (
	errBrowserTargetDenied   = errors.New("browser target is not a declared App")
	errBrowserAuthorityEnded = errors.New("browser execution authority ended")
	sameSiteLabels           = map[http.SameSite]string{
		http.SameSiteDefaultMode: "default-or-invalid",
		http.SameSiteLaxMode:     "lax",
		http.SameSiteStrictMode:  "strict",
		http.SameSiteNoneMode:    "none",
	}
)

type browserHTTPTransport struct{ ordinary, read *http.Transport }

func newBrowserHTTPTransport(ordinary *http.Transport, readDeadline time.Duration) *browserHTTPTransport {
	read := ordinary.Clone()
	read.ResponseHeaderTimeout = readDeadline
	return &browserHTTPTransport{ordinary: ordinary, read: read}
}

func (t *browserHTTPTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return t.read.RoundTrip(r)
	}
	return t.ordinary.RoundTrip(r)
}

func (t *browserHTTPTransport) CloseIdleConnections() {
	t.ordinary.CloseIdleConnections()
	t.read.CloseIdleConnections()
}

type browserAppRoute struct {
	app, origin  string
	target, dial url.URL
}

type browserProxyContextKey struct{}
type browserProxyRequestState struct {
	route    browserAppRoute
	original url.URL
	request  *http.Request
}

type browserCookieAttributes struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	Domain      string `json:"domain"`
	HTTPOnly    bool   `json:"httpOnly"`
	Secure      bool   `json:"secure"`
	SameSite    string `json:"sameSite"`
	Partitioned bool   `json:"partitioned"`
	MaxAge      int    `json:"maxAge"`
	ExpiresAt   string `json:"expiresAt,omitempty"`
	Valid       bool   `json:"valid"`
	Unparsed    bool   `json:"unparsedAttributes"`
}

type browserCORSAttributes struct {
	AppAllowOrigin       string `json:"appAllowOrigin"`
	BrowserAllowOrigin   string `json:"browserAllowOrigin"`
	AllowCredentials     string `json:"allowCredentials"`
	VaryOrigin           bool   `json:"varyOrigin"`
	AllowOriginHeaders   int    `json:"allowOriginHeaders"`
	BrowserOriginHeaders int    `json:"browserOriginHeaders"`
	CredentialHeaders    int    `json:"credentialHeaders"`
}

type browserHTTPObservation struct {
	Sequence             uint64                    `json:"sequence"`
	ObservedAt           string                    `json:"observedAt"`
	App                  string                    `json:"app"`
	Method               string                    `json:"method"`
	Path                 string                    `json:"path"`
	RequestOrigin        string                    `json:"requestOrigin"`
	Status               int                       `json:"status"`
	CORS                 browserCORSAttributes     `json:"cors"`
	Cookies              []browserCookieAttributes `json:"cookies"`
	OmittedCookieHeaders int                       `json:"omittedCookieHeaders"`
}

type browserHTTPHistory struct {
	mu       sync.Mutex
	sequence uint64
	records  []browserHTTPObservation
}

type browserHTTPObservationPage struct {
	Observations     []browserHTTPObservation `json:"observations"`
	NextAfter        uint64                   `json:"nextAfter"`
	HistoryTruncated bool                     `json:"historyTruncated"`
	More             bool                     `json:"more"`
	Limits           string                   `json:"limits"`
}

type browserAppProxy struct {
	authority    context.Context
	routes       map[string]browserAppRoute
	transport    http.RoundTripper
	reverseProxy *httputil.ReverseProxy
	observations browserHTTPHistory
}

func newBrowserAppProxy(authority context.Context, channels []protocol.Channel, transport http.RoundTripper) (*browserAppProxy, error) {
	if transport == nil {
		transport = newBrowserHTTPTransport(&http.Transport{
			DialContext: (&net.Dialer{Timeout: 3 * time.Second}).DialContext, ResponseHeaderTimeout: 5 * time.Second,
			IdleConnTimeout: 15 * time.Second, MaxIdleConns: 128, MaxIdleConnsPerHost: 64,
		}, 20*time.Second)
	}
	proxy := &browserAppProxy{authority: authority, routes: make(map[string]browserAppRoute), transport: transport}
	for _, ch := range channels {
		if ch.Kind != "app" {
			continue
		}
		if !protocol.ChannelPattern.MatchString(ch.Name) || protocol.ValidateTarget(ch.Target) != nil {
			return nil, errors.New("browser channel must be a declared local App")
		}
		target, err := url.Parse(ch.Target)
		if err != nil {
			return nil, errors.New("invalid declared App destination")
		}
		if port, err := strconv.Atoi(target.Port()); err != nil || port < 1 || port > 65535 {
			return nil, errors.New("invalid declared App port")
		}
		origin := "http://" + ch.Name + ".kabiro.invalid"
		route := browserAppRoute{app: ch.Name, origin: origin, target: *target, dial: *target}
		route.dial.Host = net.JoinHostPort("127.0.0.1", target.Port())
		for _, key := range []string{origin, browserOrigin(target)} {
			if _, exists := proxy.routes[key]; exists {
				return nil, errors.New("browser App origins must be unique")
			}
			proxy.routes[key] = route
		}
	}
	if len(proxy.routes) == 0 || len(proxy.routes) > browserMaxApps*browserRoutesPerApp {
		return nil, fmt.Errorf("browser requires between one and %d declared Apps", browserMaxApps)
	}
	proxy.reverseProxy = &httputil.ReverseProxy{
		Transport: proxy.transport,
		Rewrite: func(r *httputil.ProxyRequest) {
			state := r.In.Context().Value(browserProxyContextKey{}).(browserProxyRequestState)
			r.SetURL(&state.route.dial)
			r.Out.Host = state.route.target.Host
			r.Out.Header.Del("Proxy-Authorization")
			r.Out.Header.Del("Proxy-Connection")
			if origin, err := url.Parse(r.In.Header.Get("Origin")); err == nil {
				if originRoute, ok := proxy.route(origin); ok {
					r.Out.Header.Set("Origin", browserOrigin(&originRoute.target))
				}
			}
		},
		ModifyResponse: func(response *http.Response) error {
			if proxy.authority.Err() != nil {
				return errBrowserAuthorityEnded
			}
			state := response.Request.Context().Value(browserProxyContextKey{}).(browserProxyRequestState)
			appAllowOrigin := response.Header.Get("Access-Control-Allow-Origin")
			appOriginHeaders := len(response.Header.Values("Access-Control-Allow-Origin"))
			if orig := state.request.Header.Get("Origin"); orig != "" && appAllowOrigin == response.Request.Header.Get("Origin") {
				response.Header.Set("Access-Control-Allow-Origin", orig)
			}
			if loc := response.Header.Get("Location"); loc != "" && response.StatusCode >= 300 && response.StatusCode < 400 {
				redirect, err := url.Parse(loc)
				if err != nil {
					return errBrowserTargetDenied
				}
				redirect = state.original.ResolveReference(redirect)
				redirectRoute, ok := proxy.route(redirect)
				if !ok {
					return errBrowserTargetDenied
				}
				canonical, _ := url.Parse(redirectRoute.origin)
				redirect.Host = canonical.Host
				response.Header.Set("Location", redirect.String())
			}
			proxy.observeHTTP(state.route, state.request, response, appAllowOrigin, appOriginHeaders)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			switch {
			case proxy.authority.Err() != nil || errors.Is(err, errBrowserAuthorityEnded):
				http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
			case errors.Is(err, errBrowserTargetDenied):
				http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
			default:
				http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
			}
		},
	}
	return proxy, nil
}

func browserOrigin(value *url.URL) string {
	host := strings.ToLower(value.Host)
	if value.Port() == "80" {
		host = strings.TrimSuffix(host, ":80")
	}
	return value.Scheme + "://" + host
}

func (proxy *browserAppProxy) route(value *url.URL) (browserAppRoute, bool) {
	if value.Scheme != "http" || value.User != nil || value.Opaque != "" || value.Host == "" {
		return browserAppRoute{}, false
	}
	route, ok := proxy.routes[browserOrigin(value)]
	return route, ok
}

func (proxy *browserAppProxy) ServeHTTP(w http.ResponseWriter, request *http.Request) {
	if proxy.authority.Err() != nil {
		http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
		return
	}
	route, allowed := proxy.route(request.URL)
	if !allowed || request.Method == http.MethodConnect || request.Method == http.MethodTrace {
		http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithCancel(request.Context())
	originalBody := request.Body
	stop := context.AfterFunc(proxy.authority, func() {
		cancel()
		if originalBody != nil {
			originalBody.Close()
		}
	})
	defer func() { stop(); cancel() }()
	if request.Body != nil {
		body, err := io.ReadAll(io.LimitReader(request.Body, maxBrowserRequestBytes+1))
		request.Body.Close()
		if len(body) > maxBrowserRequestBytes {
			http.Error(w, "browser request exceeds 1 MiB", http.StatusRequestEntityTooLarge)
			return
		}
		if err != nil {
			if proxy.authority.Err() != nil {
				http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
			} else {
				http.Error(w, "browser request body unavailable", http.StatusBadRequest)
			}
			return
		}
		request.Body, request.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	}
	state := browserProxyRequestState{route: route, original: *request.URL, request: request}
	proxy.reverseProxy.ServeHTTP(w, request.WithContext(context.WithValue(ctx, browserProxyContextKey{}, state)))
}

func (proxy *browserAppProxy) close() {
	if closer, ok := proxy.transport.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

func boundedBrowserHTTPPath(value string) string {
	if value == "" {
		return "/"
	}
	if len(value) > 512 || !strings.HasPrefix(value, "/") || strings.ContainsAny(value, "?#\r\n\x00") {
		return "[omitted invalid or oversized path]"
	}
	return value
}

func (proxy *browserAppProxy) safeObservationOrigin(value string) string {
	if value == "" {
		return "absent"
	}
	if value == "*" || value == "null" {
		return value
	}
	origin, err := url.Parse(value)
	if err != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" {
		return "redacted-or-invalid"
	}
	if _, ok := proxy.route(origin); !ok {
		return "redacted-or-invalid"
	}
	return browserOrigin(origin)
}

func (proxy *browserAppProxy) observeHTTP(route browserAppRoute, request *http.Request, response *http.Response, appAllowOrigin string, appOriginHeaders int) {
	cors := browserCORSAttributes{
		AppAllowOrigin: proxy.safeObservationOrigin(appAllowOrigin), BrowserAllowOrigin: proxy.safeObservationOrigin(response.Header.Get("Access-Control-Allow-Origin")),
		AllowCredentials: "absent", AllowOriginHeaders: appOriginHeaders,
		BrowserOriginHeaders: len(response.Header.Values("Access-Control-Allow-Origin")),
		CredentialHeaders:    len(response.Header.Values("Access-Control-Allow-Credentials")),
	}
	if creds := response.Header.Get("Access-Control-Allow-Credentials"); creds == "true" {
		cors.AllowCredentials = "true"
	} else if creds != "" {
		cors.AllowCredentials = "invalid"
	}
	if cors.AllowOriginHeaders > 1 {
		cors.AppAllowOrigin = "multiple-or-invalid"
	}
	if cors.BrowserOriginHeaders > 1 {
		cors.BrowserAllowOrigin = "multiple-or-invalid"
	}
	if cors.CredentialHeaders > 1 {
		cors.AllowCredentials = "multiple-or-invalid"
	}
	for _, line := range response.Header.Values("Vary") {
		for _, name := range strings.Split(line, ",") {
			cors.VaryOrigin = cors.VaryOrigin || strings.EqualFold(strings.TrimSpace(name), "Origin")
		}
	}
	method := request.Method
	switch method {
	case "GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE":
	default:
		method = "OTHER"
	}
	record := browserHTTPObservation{
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano), App: route.app, Method: method,
		Path: boundedBrowserHTTPPath(request.URL.EscapedPath()), RequestOrigin: proxy.safeObservationOrigin(request.Header.Get("Origin")),
		Status: response.StatusCode, CORS: cors, Cookies: []browserCookieAttributes{},
	}
	headers := response.Header.Values("Set-Cookie")
	record.OmittedCookieHeaders = len(headers)
	for i, raw := range headers {
		if i >= 4 {
			break
		}
		if len(raw) > 4096 {
			continue
		}
		cookie, err := http.ParseSetCookie(raw)
		if err != nil || len(cookie.Name) > 128 {
			continue
		}
		attrs := browserCookieAttributes{
			Name: cookie.Name, Path: cookie.Path, Domain: "host-only", HTTPOnly: cookie.HttpOnly, Secure: cookie.Secure,
			Partitioned: cookie.Partitioned, MaxAge: cookie.MaxAge, SameSite: "unspecified", Valid: cookie.Valid() == nil, Unparsed: len(cookie.Unparsed) > 0,
		}
		if label, ok := sameSiteLabels[cookie.SameSite]; ok {
			attrs.SameSite = label
		}
		if cookie.Path != "" {
			attrs.Path = boundedBrowserHTTPPath(cookie.Path)
		}
		if cookie.Domain != "" {
			attrs.Domain = "redacted-or-invalid"
			trimmed := strings.TrimPrefix(cookie.Domain, ".")
			for _, declared := range proxy.routes {
				if strings.EqualFold(trimmed, declared.target.Hostname()) || strings.EqualFold(trimmed, strings.TrimPrefix(declared.origin, "http://")) {
					attrs.Domain = cookie.Domain
				}
			}
		}
		if !cookie.Expires.IsZero() {
			attrs.ExpiresAt = cookie.Expires.UTC().Format(time.RFC3339)
		}
		record.Cookies = append(record.Cookies, attrs)
		record.OmittedCookieHeaders--
	}
	proxy.observations.mu.Lock()
	defer proxy.observations.mu.Unlock()
	proxy.observations.sequence++
	record.Sequence = proxy.observations.sequence
	if len(proxy.observations.records) == browserHTTPHistorySize {
		copy(proxy.observations.records, proxy.observations.records[1:])
		proxy.observations.records[browserHTTPHistorySize-1] = record
	} else {
		proxy.observations.records = append(proxy.observations.records, record)
	}
}

func (proxy *browserAppProxy) observationPage(app string, after uint64) browserHTTPObservationPage {
	page := browserHTTPObservationPage{
		Observations: []browserHTTPObservation{}, NextAfter: after,
		Limits: "Ephemeral proxied HTTP responses only. Attributes do not prove browser cookie acceptance, an exhaustive write audit or traffic outside this browser. Omitted cookies and truncated history are unknown.",
	}
	proxy.observations.mu.Lock()
	defer proxy.observations.mu.Unlock()
	if records := proxy.observations.records; len(records) > 0 {
		page.HistoryTruncated = records[0].Sequence > after+1
	}
	total := 0
	for _, record := range proxy.observations.records {
		if record.Sequence <= after || record.App != app {
			continue
		}
		encoded, _ := json.Marshal(record)
		if len(page.Observations) == browserHTTPPageSize || total+len(encoded) > 24<<10 {
			page.More = true
			break
		}
		page.Observations = append(page.Observations, record)
		total += len(encoded)
		page.NextAfter = record.Sequence
	}
	if !page.More && proxy.observations.sequence > page.NextAfter {
		page.NextAfter = proxy.observations.sequence
	}
	return page
}

type nativeBrowserUpgradeWriter struct {
	connection net.Conn
	header     http.Header
}

func (w *nativeBrowserUpgradeWriter) Header() http.Header       { return w.header }
func (w *nativeBrowserUpgradeWriter) WriteHeader(int)           {}
func (w *nativeBrowserUpgradeWriter) Write([]byte) (int, error) { return 0, errors.New("upgrade failed") }
func (w *nativeBrowserUpgradeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.connection, bufio.NewReadWriter(bufio.NewReader(w.connection), bufio.NewWriter(w.connection)), nil
}

func (peer *nativeBrowserPeer) RoundTrip(request *http.Request) (*http.Response, error) {
	app := peer.routes[browserOrigin(request.URL)]
	if app == "" || request.URL.Scheme != "http" || request.URL.User != nil ||
		request.Method == http.MethodConnect || (request.Header.Get("Upgrade") != "" && !websocket.IsWebSocketUpgrade(request)) {
		return nil, errors.New("native Browser request is not a supported declared App request")
	}
	if websocket.IsWebSocketUpgrade(request) {
		return peer.openAppSocket(request, app)
	}
	var body []byte
	if request.Body != nil {
		var err error
		body, err = io.ReadAll(io.LimitReader(request.Body, maxBrowserRequestBytes+1))
		request.Body.Close()
		if err != nil || len(body) > maxBrowserRequestBytes {
			return nil, errors.New("native Browser App request exceeds its bound")
		}
	}
	pending, release, err := peer.request(request.Context(), nativeBrowserFrame{
		Type: "app-request", App: app, Method: request.Method, Path: request.URL.RequestURI(),
		Headers: request.Header.Clone(), Data: base64.StdEncoding.EncodeToString(body),
	})
	if err != nil {
		return nil, err
	}
	first := pending.waitFirst(request.Context(), peer.ctx)
	if request.Context().Err() != nil || peer.ctx.Err() != nil || first.Type != "app-head" || first.Status < 200 || first.Status > 599 {
		release()
		return nil, errors.New("native Browser App response is invalid")
	}
	headers := make(http.Header, len(first.Headers))
	for name, values := range first.Headers {
		for _, v := range values {
			headers.Add(name, v)
		}
	}
	return &http.Response{
		StatusCode: first.Status, Header: headers, ContentLength: -1, Request: request,
		Body: &nativeBrowserResponseBody{pending: pending, release: release, ctx: request.Context(), peer: peer.ctx},
	}, nil
}

func (peer *nativeBrowserPeer) openAppSocket(request *http.Request, app string) (*http.Response, error) {
	protocols := websocket.Subprotocols(request)
	key, err := base64.StdEncoding.DecodeString(request.Header.Get("Sec-WebSocket-Key"))
	if request.Method != http.MethodGet || request.Header.Get("Sec-WebSocket-Version") != "13" ||
		err != nil || len(key) != 16 || request.ContentLength > 0 || len(protocols) > 16 {
		return nil, errors.New("native Browser App WebSocket handshake is invalid")
	}
	pending, release, err := peer.request(request.Context(), nativeBrowserFrame{
		Type: "app-socket-open", App: app, Path: request.URL.RequestURI(), Headers: request.Header.Clone(),
	})
	if err != nil {
		return nil, err
	}
	first := pending.waitFirst(request.Context(), peer.ctx)
	if request.Context().Err() != nil || peer.ctx.Err() != nil || first.Type != "app-socket-ready" ||
		(first.Protocol != "" && !slices.Contains(protocols, first.Protocol)) {
		release()
		return nil, errors.New("native Browser App WebSocket was not confirmed")
	}
	client, server := net.Pipe()
	closePipe := func() { client.Close(); server.Close() }
	stopReq, stopPeer := context.AfterFunc(request.Context(), closePipe), context.AfterFunc(peer.ctx, closePipe)
	go func() {
		defer func() { release(); closePipe(); stopReq(); stopPeer() }()
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		if first.Protocol != "" {
			upgrader.Subprotocols = []string{first.Protocol}
		}
		conn, err := upgrader.Upgrade(&nativeBrowserUpgradeWriter{server, make(http.Header)}, request, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		conn.SetReadLimit(64 << 10)
		done := make(chan struct{})
		go func() {
			defer func() { conn.Close(); close(done) }()
			for {
				var frame nativeBrowserFrame
				select {
				case frame = <-pending.socket:
				case <-pending.done:
					if pending.lastErr() != nil {
						return
					}
					select {
					case frame = <-pending.socket:
					default:
						return
					}
				case <-request.Context().Done():
					return
				case <-peer.ctx.Done():
					return
				}
				if request.Context().Err() != nil || peer.ctx.Err() != nil || pending.lastErr() != nil {
					return
				}
				data, _ := base64.StdEncoding.DecodeString(frame.Data)
				_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if conn.WriteMessage(frame.MessageType, data) != nil {
					return
				}
			}
		}()
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil || request.Context().Err() != nil || peer.ctx.Err() != nil {
				break
			}
			if peer.sendContext(request.Context(), nativeBrowserFrame{
				Type: "app-socket-message", ID: first.ID, Scope: &peer.scope,
				MessageType: kind, Data: base64.StdEncoding.EncodeToString(data),
			}) != nil {
				break
			}
		}
		pending.end(context.Canceled)
		conn.Close()
		<-done
	}()
	response, err := http.ReadResponse(bufio.NewReader(client), request)
	if err != nil {
		client.Close()
		return nil, errors.New("native Browser App WebSocket handshake failed")
	}
	response.Body, response.ContentLength = client, 0
	return response, nil
}
