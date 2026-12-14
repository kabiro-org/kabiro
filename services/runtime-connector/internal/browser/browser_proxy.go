package browser

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"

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

// Cold App pages and their assets may take longer to produce headers. Only
// GET/HEAD use that allowance; writes retain their original header deadline.
type browserHTTPTransport struct {
	ordinary *http.Transport
	read     *http.Transport
}

func newBrowserHTTPTransport(ordinary *http.Transport, readDeadline time.Duration) *browserHTTPTransport {
	read := ordinary.Clone()
	read.ResponseHeaderTimeout = readDeadline
	return &browserHTTPTransport{ordinary: ordinary, read: read}
}

func (transport *browserHTTPTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.Method == http.MethodGet || request.Method == http.MethodHead {
		return transport.read.RoundTrip(request)
	}
	return transport.ordinary.RoundTrip(request)
}

func (transport *browserHTTPTransport) CloseIdleConnections() {
	transport.ordinary.CloseIdleConnections()
	transport.read.CloseIdleConnections()
}

// Chrome's loopback HTTP proxy has one fixed Unix connection to the gateway's
// App proxy. It cannot dial any TCP destination outside the gateway.
func newBrowserLoopbackBridge(socket string) (*httputil.ReverseProxy, *browserHTTPTransport) {
	transport := newBrowserHTTPTransport(&http.Transport{
		Proxy: func(*http.Request) (*url.URL, error) {
			return &url.URL{Scheme: "http", Host: "kabiro-browser-unix.invalid"}, nil
		},
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "unix", socket)
		},
		ResponseHeaderTimeout: 6 * time.Second,
		IdleConnTimeout:       15 * time.Second,
		MaxIdleConns:          8,
	}, 21*time.Second)
	return &httputil.ReverseProxy{
		Transport: transport,
		Rewrite:   func(*httputil.ProxyRequest) {},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "browser App connection unavailable", http.StatusServiceUnavailable)
		},
	}, transport
}

type browserAppRoute struct {
	app    string
	origin string
	target url.URL
	dial   url.URL
}

type browserAppProxy struct {
	authority    context.Context
	routes       map[string]browserAppRoute
	transport    http.RoundTripper
	observations browserHTTPHistory
}

func newBrowserAppProxy(authority context.Context, channels []protocol.Channel, transport http.RoundTripper) (*browserAppProxy, error) {
	if transport == nil {
		transport = newBrowserHTTPTransport(&http.Transport{
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			ResponseHeaderTimeout: 5 * time.Second,
			IdleConnTimeout:       15 * time.Second,
			MaxIdleConns:          8,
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
		port, err := strconv.Atoi(target.Port())
		if err != nil || port < 1 || port > 65535 {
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
	// Buffer only this bounded request; reject oversized bodies before forwarding.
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
		request.Body = io.NopCloser(bytes.NewReader(body))
		request.ContentLength = int64(len(body))
	}
	request = request.WithContext(ctx)
	original := *request.URL
	(&httputil.ReverseProxy{
		Transport: proxy.transport,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(&route.dial)
			r.Out.Host = route.target.Host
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
			appAllowOrigin := response.Header.Get("Access-Control-Allow-Origin")
			appOriginHeaders := len(response.Header.Values("Access-Control-Allow-Origin"))
			if orig := request.Header.Get("Origin"); orig != "" &&
				appAllowOrigin == response.Request.Header.Get("Origin") {
				response.Header.Set("Access-Control-Allow-Origin", orig)
			}
			if loc := response.Header.Get("Location"); loc != "" && response.StatusCode >= 300 && response.StatusCode < 400 {
				redirect, err := url.Parse(loc)
				if err != nil {
					return errBrowserTargetDenied
				}
				redirect = original.ResolveReference(redirect)
				redirectRoute, ok := proxy.route(redirect)
				if !ok {
					return errBrowserTargetDenied
				}
				canonical, _ := url.Parse(redirectRoute.origin)
				redirect.Host = canonical.Host
				response.Header.Set("Location", redirect.String())
			}
			proxy.observeHTTP(route, request, response, appAllowOrigin, appOriginHeaders)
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
	}).ServeHTTP(w, request)
}

func (proxy *browserAppProxy) close() {
	if closer, ok := proxy.transport.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}
