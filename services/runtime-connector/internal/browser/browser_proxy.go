package browser

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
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
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxBrowserRequestBytes = 1 << 20
	browserMaxApps         = 8
	browserRoutesPerApp    = 2
)

var (
	errBrowserTargetDenied   = errors.New("browser target is not a declared App")
	errBrowserAuthorityEnded = errors.New("browser execution authority ended")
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

type browserAppProxy struct {
	authority    context.Context
	routes       map[string]browserAppRoute
	transport    http.RoundTripper
	reverseProxy *httputil.ReverseProxy
}

func newBrowserAppProxy(authority context.Context, channels []protocol.Channel, transport http.RoundTripper) (*browserAppProxy, error) {
	if transport == nil {
		transport = newBrowserHTTPTransport(&http.Transport{
			DialContext: (&net.Dialer{Timeout: 3 * time.Second}).DialContext, ResponseHeaderTimeout: 5 * time.Second,
			IdleConnTimeout: 15 * time.Second, MaxIdleConns: 128, MaxIdleConnsPerHost: 64,
		}, 20*time.Second)
	}
	proxy := &browserAppProxy{authority: authority, routes: map[string]browserAppRoute{}, transport: transport}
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
		ModifyResponse: func(resp *http.Response) error {
			if proxy.authority.Err() != nil {
				return errBrowserAuthorityEnded
			}
			state := resp.Request.Context().Value(browserProxyContextKey{}).(browserProxyRequestState)
			if orig := state.request.Header.Get("Origin"); orig != "" && resp.Header.Get("Access-Control-Allow-Origin") == resp.Request.Header.Get("Origin") {
				resp.Header.Set("Access-Control-Allow-Origin", orig)
			}
			if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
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
				resp.Header.Set("Location", redirect.String())
			}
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

func browserOrigin(v *url.URL) string {
	host := strings.ToLower(v.Host)
	if v.Port() == "80" {
		host = strings.TrimSuffix(host, ":80")
	}
	return v.Scheme + "://" + host
}

func (proxy *browserAppProxy) route(v *url.URL) (browserAppRoute, bool) {
	if v.Scheme != "http" || v.User != nil || v.Opaque != "" || v.Host == "" {
		return browserAppRoute{}, false
	}
	route, ok := proxy.routes[browserOrigin(v)]
	return route, ok
}

func (proxy *browserAppProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if proxy.authority.Err() != nil {
		http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
		return
	}
	route, allowed := proxy.route(r.URL)
	if !allowed || r.Method == http.MethodConnect || r.Method == http.MethodTrace {
		http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	originalBody := r.Body
	stop := context.AfterFunc(proxy.authority, func() {
		cancel()
		if originalBody != nil {
			originalBody.Close()
		}
	})
	defer func() { stop(); cancel() }()
	if r.Body != nil {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxBrowserRequestBytes+1))
		r.Body.Close()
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
		r.Body, r.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	}
	state := browserProxyRequestState{route: route, original: *r.URL, request: r}
	proxy.reverseProxy.ServeHTTP(w, r.WithContext(context.WithValue(ctx, browserProxyContextKey{}, state)))
}

func (proxy *browserAppProxy) close() {
	if closer, ok := proxy.transport.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

type nativeBrowserUpgradeWriter struct {
	connection net.Conn
	header     http.Header
}

func (w *nativeBrowserUpgradeWriter) Header() http.Header { return w.header }
func (w *nativeBrowserUpgradeWriter) WriteHeader(int)     {}
func (w *nativeBrowserUpgradeWriter) Write([]byte) (int, error) {
	return 0, errors.New("upgrade failed")
}
func (w *nativeBrowserUpgradeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.connection, bufio.NewReadWriter(bufio.NewReader(w.connection), bufio.NewWriter(w.connection)), nil
}

func (peer *nativeBrowserPeer) RoundTrip(r *http.Request) (*http.Response, error) {
	app := peer.routes[browserOrigin(r.URL)]
	if app == "" || r.URL.Scheme != "http" || r.URL.User != nil ||
		r.Method == http.MethodConnect || (r.Header.Get("Upgrade") != "" && !websocket.IsWebSocketUpgrade(r)) {
		return nil, errors.New("native Browser request is not a supported declared App request")
	}
	if websocket.IsWebSocketUpgrade(r) {
		return peer.openAppSocket(r, app)
	}
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(io.LimitReader(r.Body, maxBrowserRequestBytes+1))
		r.Body.Close()
		if err != nil || len(body) > maxBrowserRequestBytes {
			return nil, errors.New("native Browser App request exceeds its bound")
		}
	}
	pending, release, err := peer.request(r.Context(), nativeBrowserFrame{
		Type: "app-request", App: app, Method: r.Method, Path: r.URL.RequestURI(),
		Headers: r.Header.Clone(), Data: base64.StdEncoding.EncodeToString(body),
	})
	if err != nil {
		return nil, err
	}
	first := pending.waitFirst(r.Context(), peer.ctx)
	if r.Context().Err() != nil || peer.ctx.Err() != nil || first.Type != "app-head" || first.Status < 200 || first.Status > 599 {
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
		StatusCode: first.Status, Header: headers, ContentLength: -1, Request: r,
		Body: &nativeBrowserResponseBody{pending: pending, release: release, ctx: r.Context(), peer: peer.ctx},
	}, nil
}

func (peer *nativeBrowserPeer) openAppSocket(r *http.Request, app string) (*http.Response, error) {
	protocols := websocket.Subprotocols(r)
	key, err := base64.StdEncoding.DecodeString(r.Header.Get("Sec-WebSocket-Key"))
	if r.Method != http.MethodGet || r.Header.Get("Sec-WebSocket-Version") != "13" ||
		err != nil || len(key) != 16 || r.ContentLength > 0 || len(protocols) > 16 {
		return nil, errors.New("native Browser App WebSocket handshake is invalid")
	}
	pending, release, err := peer.request(r.Context(), nativeBrowserFrame{
		Type: "app-socket-open", App: app, Path: r.URL.RequestURI(), Headers: r.Header.Clone(),
	})
	if err != nil {
		return nil, err
	}
	first := pending.waitFirst(r.Context(), peer.ctx)
	if r.Context().Err() != nil || peer.ctx.Err() != nil || first.Type != "app-socket-ready" ||
		(first.Protocol != "" && !slices.Contains(protocols, first.Protocol)) {
		release()
		return nil, errors.New("native Browser App WebSocket was not confirmed")
	}
	client, server := net.Pipe()
	closePipe := func() { client.Close(); server.Close() }
	stopReq, stopPeer := context.AfterFunc(r.Context(), closePipe), context.AfterFunc(peer.ctx, closePipe)
	go func() {
		defer func() { release(); closePipe(); stopReq(); stopPeer() }()
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		if first.Protocol != "" {
			upgrader.Subprotocols = []string{first.Protocol}
		}
		conn, err := upgrader.Upgrade(&nativeBrowserUpgradeWriter{server, http.Header{}}, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		conn.SetReadLimit(64 << 10)
		done := make(chan struct{})
		go func() {
			defer func() { conn.Close(); close(done) }()
			for {
				frame, ok, _ := popPending(r.Context(), peer.ctx, pending, pending.socket)
				if !ok || r.Context().Err() != nil || peer.ctx.Err() != nil || pending.lastErr() != nil {
					return
				}
				_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if conn.WriteMessage(frame.MessageType, frame.RawData) != nil {
					return
				}
			}
		}()
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil || r.Context().Err() != nil || peer.ctx.Err() != nil ||
				peer.sendContext(r.Context(), nativeBrowserFrame{Type: "app-socket-message", ID: first.ID, Scope: &peer.scope, MessageType: kind, RawData: data}) != nil {
				break
			}
		}
		pending.end(context.Canceled)
		conn.Close()
		<-done
	}()
	resp, err := http.ReadResponse(bufio.NewReader(client), r)
	if err != nil {
		client.Close()
		return nil, errors.New("native Browser App WebSocket handshake failed")
	}
	resp.Body, resp.ContentLength = client, 0
	return resp, nil
}
