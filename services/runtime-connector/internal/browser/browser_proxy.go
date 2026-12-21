package browser

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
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

type browserAppUpstream struct {
	baseURL   *url.URL
	token     string
	transport *http.Transport
	wsDialer  *websocket.Dialer
}

func newBrowserAppUpstream(rawBaseURL, token, caPEM string) (*browserAppUpstream, error) {
	u, err := url.Parse(strings.TrimRight(rawBaseURL, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("invalid native Browser App proxy URL")
	}
	var tlsCfg *tls.Config
	if caPEM != "" {
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM([]byte(caPEM)) {
			return nil, errors.New("invalid native Browser Kabiro CA")
		}
		tlsCfg = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	tr := &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ResponseHeaderTimeout: 20 * time.Second,
		MaxIdleConns:          16,
		IdleConnTimeout:       30 * time.Second,
		TLSClientConfig:       tlsCfg,
	}
	dialer := &websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		TLSClientConfig:  tlsCfg,
	}
	return &browserAppUpstream{baseURL: u, token: token, transport: tr, wsDialer: dialer}, nil
}

type browserAppProxy struct {
	authority context.Context
	routes    map[string]browserAppRoute
	transport http.RoundTripper
	upstream  *browserAppUpstream
}

func newBrowserAppProxy(authority context.Context, channels []protocol.Channel, upstream *browserAppUpstream) (*browserAppProxy, error) {
	var transport http.RoundTripper
	if upstream != nil {
		transport = upstream.transport
	} else {
		transport = &http.Transport{
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			ResponseHeaderTimeout: 20 * time.Second,
			MaxIdleConns:          16,
			IdleConnTimeout:       30 * time.Second,
		}
	}
	proxy := &browserAppProxy{authority: authority, routes: map[string]browserAppRoute{}, transport: transport, upstream: upstream}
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
	if proxy.upstream != nil && websocket.IsWebSocketUpgrade(r) {
		proxy.serveAppSocket(w, r, route.app)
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
	if proxy.upstream != nil {
		outURL.Scheme = proxy.upstream.baseURL.Scheme
		outURL.Host = proxy.upstream.baseURL.Host
		suffix := r.URL.Path
		if !strings.HasPrefix(suffix, "/") {
			suffix = "/" + suffix
		}
		outURL.Path = proxy.upstream.baseURL.Path + "/" + route.app + suffix
		outURL.RawPath = ""
	} else {
		outURL.Scheme, outURL.Host = route.dial.Scheme, route.dial.Host
	}
	outReq, err := http.NewRequestWithContext(ctx, r.Method, outURL.String(), bytes.NewReader(body))
	if err != nil {
		http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		return
	}
	outReq.ContentLength = int64(len(body))
	outReq.Header = r.Header.Clone()
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("Proxy-Connection")
	if proxy.upstream != nil {
		outReq.Header.Set("X-Kabiro-Browser-Token", proxy.upstream.token)
	} else {
		outReq.Host = route.target.Host
	}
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

func (proxy *browserAppProxy) serveAppSocket(w http.ResponseWriter, r *http.Request, app string) {
	u := *proxy.upstream.baseURL
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	suffix := r.URL.Path
	if !strings.HasPrefix(suffix, "/") {
		suffix = "/" + suffix
	}
	u.Path = u.Path + "/" + app + suffix
	u.RawQuery = r.URL.RawQuery
	headers := http.Header{"X-Kabiro-Browser-Token": {proxy.upstream.token}}
	if protos := websocket.Subprotocols(r); len(protos) > 0 {
		headers.Set("Sec-WebSocket-Protocol", strings.Join(protos, ", "))
	}
	if cookie := r.Header.Get("Cookie"); cookie != "" {
		headers.Set("Cookie", cookie)
	}
	upstreamConn, resp, err := proxy.upstream.wsDialer.DialContext(r.Context(), u.String(), headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		return
	}
	defer upstreamConn.Close()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	if sp := upstreamConn.Subprotocol(); sp != "" {
		upgrader.Subprotocols = []string{sp}
	}
	clientConn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer clientConn.Close()
	defer context.AfterFunc(proxy.authority, func() { _ = clientConn.Close(); _ = upstreamConn.Close() })()
	clientConn.SetReadLimit(64 << 10)
	upstreamConn.SetReadLimit(64 << 10)
	pipe := func(dst, src *websocket.Conn) {
		for {
			mt, data, err := src.ReadMessage()
			if err != nil || dst.WriteMessage(mt, data) != nil {
				_ = dst.Close()
				return
			}
		}
	}
	var wg sync.WaitGroup
	wg.Go(func() { pipe(clientConn, upstreamConn) })
	pipe(upstreamConn, clientConn)
	wg.Wait()
}

func (proxy *browserAppProxy) close() {
	if closer, ok := proxy.transport.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}
