package browser

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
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
	app, origin string
	target      url.URL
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
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ResponseHeaderTimeout: 20 * time.Second, MaxIdleConns: 16, IdleConnTimeout: 30 * time.Second, TLSClientConfig: tlsCfg,
	}
	return &browserAppUpstream{baseURL: u, token: token, transport: tr, wsDialer: &websocket.Dialer{HandshakeTimeout: 10 * time.Second, TLSClientConfig: tlsCfg}}, nil
}

type browserAppProxy struct {
	authority context.Context
	routes    map[string]browserAppRoute
	upstream  *browserAppUpstream
}

func newBrowserAppProxy(authority context.Context, channels []protocol.Channel, upstream *browserAppUpstream) (*browserAppProxy, error) {
	if upstream == nil {
		return nil, errors.New("browser App upstream proxy is required")
	}
	proxy := &browserAppProxy{authority: authority, routes: map[string]browserAppRoute{}, upstream: upstream}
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
		route := browserAppRoute{app: ch.Name, origin: origin, target: *target}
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
	return v.Scheme + "://" + strings.TrimSuffix(strings.ToLower(v.Host), ":80")
}

func (proxy *browserAppProxy) route(v *url.URL) (browserAppRoute, bool) {
	if v.Scheme != "http" || v.User != nil || v.Opaque != "" || v.Host == "" {
		return browserAppRoute{}, false
	}
	r, ok := proxy.routes[browserOrigin(v)]
	return r, ok
}

func (proxy *browserAppProxy) upstreamURL(r *http.Request, app string, ws bool) *url.URL {
	if unsafeBrowserPath(r.URL.Path) || unsafeBrowserPath(r.URL.RawPath) {
		return nil
	}
	u := *proxy.upstream.baseURL
	if ws {
		u.Scheme = strings.Replace(u.Scheme, "http", "ws", 1)
	}
	u.Path, u.RawPath, u.RawQuery = u.Path+"/"+app+"/"+strings.TrimPrefix(r.URL.Path, "/"), "", r.URL.RawQuery
	prefix := strings.TrimRight(proxy.upstream.baseURL.Path, "/") + "/" + app
	u.Path = path.Clean(u.Path)
	if u.Path != prefix && !strings.HasPrefix(u.Path, prefix+"/") {
		return nil
	}
	return &u
}

func unsafeBrowserPath(value string) bool {
	if strings.ContainsAny(value, "\\\r\n\x00") {
		return true
	}
	for segment := range strings.SplitSeq(value, "/") {
		if segment == ".." {
			return true
		}
	}
	return false
}

func (proxy *browserAppProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if proxy.authority.Err() != nil {
		http.Error(w, errBrowserAuthorityEnded.Error(), http.StatusGone)
		return
	}
	route, allowed := proxy.route(r.URL)
	if !allowed || r.Method == http.MethodConnect || r.Method == http.MethodTrace || proxy.upstreamURL(r, route.app, false) == nil {
		http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
		return
	}
	if websocket.IsWebSocketUpgrade(r) {
		proxy.serveAppSocket(w, r, route.app)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer context.AfterFunc(proxy.authority, cancel)()
	defer cancel()
	r = r.WithContext(ctx)
	r.Body = http.MaxBytesReader(w, r.Body, maxBrowserRequestBytes)
	origOrigin, sentOrigin := r.Header.Get("Origin"), ""
	(&httputil.ReverseProxy{
		Transport: proxy.upstream.transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			u := proxy.upstreamURL(r, route.app, false)
			pr.Out.URL, pr.Out.Host = u, u.Host
			pr.Out.Header.Del("Proxy-Authorization")
			pr.Out.Header.Del("Proxy-Connection")
			for name := range pr.Out.Header {
				lower := strings.ToLower(name)
				if lower == "authorization" || strings.HasPrefix(lower, "ate-") || strings.HasPrefix(lower, "x-kabiro-") {
					delete(pr.Out.Header, name)
				}
			}
			pr.Out.Header.Set("X-Kabiro-Browser-Token", proxy.upstream.token)
			if origin, err := url.Parse(origOrigin); err == nil {
				if originRoute, ok := proxy.route(origin); ok {
					sentOrigin = browserOrigin(&originRoute.target)
					pr.Out.Header.Set("Origin", sentOrigin)
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			if origOrigin != "" && sentOrigin != "" && resp.Header.Get("Access-Control-Allow-Origin") == sentOrigin {
				resp.Header.Set("Access-Control-Allow-Origin", origOrigin)
			}
			if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
				redirect, err := url.Parse(loc)
				if err != nil {
					return errBrowserTargetDenied
				}
				redirect = r.URL.ResolveReference(redirect)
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
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, err error) {
			var maxErr *http.MaxBytesError
			switch {
			case errors.Is(err, errBrowserTargetDenied):
				http.Error(rw, errBrowserTargetDenied.Error(), http.StatusForbidden)
			case proxy.authority.Err() != nil:
				http.Error(rw, errBrowserAuthorityEnded.Error(), http.StatusGone)
			case errors.As(err, &maxErr):
				http.Error(rw, "browser request exceeds 1 MiB", http.StatusRequestEntityTooLarge)
			default:
				http.Error(rw, "declared App unavailable", http.StatusServiceUnavailable)
			}
		},
	}).ServeHTTP(w, r)
}

func (proxy *browserAppProxy) serveAppSocket(w http.ResponseWriter, r *http.Request, app string) {
	u := proxy.upstreamURL(r, app, true)
	if u == nil {
		http.Error(w, errBrowserTargetDenied.Error(), http.StatusForbidden)
		return
	}
	headers := http.Header{"X-Kabiro-Browser-Token": {proxy.upstream.token}}
	if protos := websocket.Subprotocols(r); len(protos) > 0 {
		headers.Set("Sec-WebSocket-Protocol", strings.Join(protos, ", "))
	}
	if cookie := r.Header.Get("Cookie"); cookie != "" {
		headers.Set("Cookie", cookie)
	}
	upConn, resp, err := proxy.upstream.wsDialer.DialContext(r.Context(), u.String(), headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		http.Error(w, "declared App unavailable", http.StatusServiceUnavailable)
		return
	}
	defer upConn.Close()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	if sp := upConn.Subprotocol(); sp != "" {
		up.Subprotocols = []string{sp}
	}
	clientConn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer clientConn.Close()
	defer context.AfterFunc(proxy.authority, func() { _ = clientConn.Close(); _ = upConn.Close() })()
	clientConn.SetReadLimit(64 << 10)
	upConn.SetReadLimit(64 << 10)
	protocol.PipeWS(clientConn, upConn, 15*time.Second)
}

func (proxy *browserAppProxy) close() { proxy.upstream.transport.CloseIdleConnections() }
