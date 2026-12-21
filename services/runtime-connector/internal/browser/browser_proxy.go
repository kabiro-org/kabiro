package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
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
)

var (
	errBrowserTargetDenied   = errors.New("browser target is not a declared App")
	errBrowserAuthorityEnded = errors.New("browser execution authority ended")
)

type browserAppRoute struct {
	app, origin  string
	target, dial url.URL
}

type browserAppProxy struct {
	authority context.Context
	routes    map[string]browserAppRoute
	transport http.RoundTripper
}

func newBrowserAppProxy(authority context.Context, channels []protocol.Channel, transport http.RoundTripper) (*browserAppProxy, error) {
	if transport == nil {
		transport = &http.Transport{
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			ResponseHeaderTimeout: 20 * time.Second,
			MaxIdleConns:          16,
			IdleConnTimeout:       30 * time.Second,
		}
	}
	proxy := &browserAppProxy{authority: authority, routes: map[string]browserAppRoute{}, transport: transport}
	apps := 0
	for _, ch := range channels {
		if ch.Kind != "app" {
			continue
		}
		target, err := parseBrowserAppTarget(ch)
		if err != nil {
			return nil, err
		}
		apps++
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
	if apps == 0 || apps > browserMaxApps {
		return nil, fmt.Errorf("browser requires between one and %d declared Apps", browserMaxApps)
	}
	return proxy, nil
}

func parseBrowserAppTarget(ch protocol.Channel) (*url.URL, error) {
	if ch.Kind != "app" || !protocol.ChannelPattern.MatchString(ch.Name) || protocol.ValidateTarget(ch.Target) != nil {
		return nil, errors.New("browser channel must be a declared local App")
	}
	target, err := url.Parse(ch.Target)
	if err != nil {
		return nil, errors.New("invalid declared App destination")
	}
	if port, err := strconv.Atoi(target.Port()); err != nil || port < 1 || port > 65535 {
		return nil, errors.New("invalid declared App port")
	}
	return target, nil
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
	if peer, ok := proxy.transport.(*nativeBrowserPeer); ok && websocket.IsWebSocketUpgrade(r) {
		peer.serveAppSocket(w, r, route.app)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(proxy.authority, func() {
		cancel()
		if r.Body != nil {
			r.Body.Close()
		}
	})
	defer func() { stop(); cancel() }()
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(io.LimitReader(r.Body, maxBrowserRequestBytes+1))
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
	}
	outURL := *r.URL
	outURL.Scheme, outURL.Host = route.dial.Scheme, route.dial.Host
	outReq, err := http.NewRequestWithContext(ctx, r.Method, outURL.String(), bytes.NewReader(body))
	if err != nil {
		http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		return
	}
	outReq.Host, outReq.ContentLength = route.target.Host, int64(len(body))
	outReq.Header = r.Header.Clone()
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("Proxy-Connection")
	if origin, err := url.Parse(r.Header.Get("Origin")); err == nil {
		if originRoute, ok := proxy.route(origin); ok {
			outReq.Header.Set("Origin", browserOrigin(&originRoute.target))
		}
	}
	resp, err := proxy.transport.RoundTrip(outReq)
	if err != nil {
		if proxy.authority.Err() != nil {
			http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
		} else {
			http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	defer resp.Body.Close()
	if proxy.authority.Err() != nil {
		http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
		return
	}
	if orig := r.Header.Get("Origin"); orig != "" && resp.Header.Get("Access-Control-Allow-Origin") == outReq.Header.Get("Origin") {
		resp.Header.Set("Access-Control-Allow-Origin", orig)
	}
	if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
		redirect, rErr := url.Parse(loc)
		if rErr != nil {
			http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
			return
		}
		redirect = r.URL.ResolveReference(redirect)
		redirectRoute, ok := proxy.route(redirect)
		if !ok {
			http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
			return
		}
		canonical, _ := url.Parse(redirectRoute.origin)
		redirect.Host = canonical.Host
		resp.Header.Set("Location", redirect.String())
	}
	maps.Copy(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (proxy *browserAppProxy) close() {
	if closer, ok := proxy.transport.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

func (peer *nativeBrowserPeer) RoundTrip(r *http.Request) (*http.Response, error) {
	app := peer.routes[browserOrigin(r.URL)]
	if app == "" || r.URL.Scheme != "http" || r.URL.User != nil ||
		r.Method == http.MethodConnect || r.Header.Get("Upgrade") != "" {
		return nil, errors.New("native Browser request is not a supported declared App request")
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
	first, ok, _ := pending.next(r.Context(), peer.ctx)
	if !ok || first.Type != "app-head" || first.Status < 200 || first.Status > 599 {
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

func (peer *nativeBrowserPeer) serveAppSocket(w http.ResponseWriter, r *http.Request, app string) {
	protocols := websocket.Subprotocols(r)
	key, err := base64.StdEncoding.DecodeString(r.Header.Get("Sec-WebSocket-Key"))
	if r.Method != http.MethodGet || r.Header.Get("Sec-WebSocket-Version") != "13" ||
		err != nil || len(key) != 16 || r.ContentLength > 0 || len(protocols) > 16 {
		http.Error(w, "native Browser App WebSocket handshake is invalid", http.StatusBadRequest)
		return
	}
	headers := r.Header.Clone()
	headers.Del("Proxy-Authorization")
	headers.Del("Proxy-Connection")
	pending, release, err := peer.request(r.Context(), nativeBrowserFrame{
		Type: "app-socket-open", App: app, Path: r.URL.RequestURI(), Headers: headers,
	})
	if err != nil {
		http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		return
	}
	defer release()
	first, ok, _ := pending.next(r.Context(), peer.ctx)
	if !ok || first.Type != "app-socket-ready" ||
		(first.Protocol != "" && !slices.Contains(protocols, first.Protocol)) {
		http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		return
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	if first.Protocol != "" {
		upgrader.Subprotocols = []string{first.Protocol}
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	defer context.AfterFunc(peer.ctx, func() { _ = conn.Close() })()
	conn.SetReadLimit(64 << 10)
	done := make(chan struct{})
	go func() {
		defer func() { conn.Close(); close(done) }()
		for {
			frame, ok, _ := pending.next(r.Context(), peer.ctx)
			if !ok || pending.lastErr() != nil {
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
			peer.sendContext(r.Context(), nativeBrowserFrame{Type: "app-socket-message", ID: first.ID, MessageType: kind, RawData: data}) != nil {
			break
		}
	}
	pending.end(context.Canceled)
	conn.Close()
	<-done
}
