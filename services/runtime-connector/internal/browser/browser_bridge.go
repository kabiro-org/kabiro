package browser

import (
	"context"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"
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
// App proxy. It cannot create a TCP connection to an App, the workspace daemon,
// Kabiro, or the public network.
func newBrowserLoopbackBridge(socket string) (*httputil.ReverseProxy, *browserHTTPTransport) {
	transport := newBrowserHTTPTransport(&http.Transport{
		// Proxy mode retains the absolute request URL across the Unix connection.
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
		Rewrite: func(*httputil.ProxyRequest) {
			// The outer proxy validates the origin, then replaces its destination.
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "browser App connection unavailable", http.StatusServiceUnavailable)
		},
	}, transport
}
