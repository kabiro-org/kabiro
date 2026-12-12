package sshgateway

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

const (
	GatewaySecretHeader     = "X-Kabiro-SSH-Gateway-Secret"
	StreamTokenHeader       = "X-Kabiro-SSH-Stream-Token"
	authRequestTimeout      = 120 * time.Second
	streamDialTimeout       = 15 * time.Second
	sshHandshakeTimeout     = 135 * time.Second
	maxAuthBodyBytes        = 32 << 10
	maxConcurrentHandshakes = 64
	maxActiveConnections    = 256
)

type Config struct {
	ListenAddr              string
	AuthorizeURL            string
	StreamURL               string
	Secret                  string
	HostKeySeed             []byte
	HostSigner              ssh.Signer
	HTTPClient              *http.Client
	MaxConcurrentHandshakes int
	MaxActiveConnections    int
	MaxConnectionsPerIP     int
}

type authorizeRequest struct {
	Username    string `json:"username"`
	Fingerprint string `json:"fingerprint"`
	KeyType     string `json:"keyType"`
}

type authorizeResponse struct {
	StreamToken string `json:"streamToken"`
	StreamURL   string `json:"streamURL,omitempty"`
	Error       string `json:"error,omitempty"`
}

type Gateway struct {
	cfg          Config
	hostSigner   ssh.Signer
	httpClient   *http.Client
	listener     net.Listener
	mu           sync.Mutex
	closed       bool
	closedCh     chan struct{}
	conns        map[net.Conn]string
	connsByIP    map[string]int
	maxActive    int
	maxPerIP     int
	handshakeSem chan struct{}
	wg           sync.WaitGroup
}

func HostSignerFromSeed(seed []byte) (ssh.Signer, error) {
	if len(seed) == 0 {
		return nil, errors.New("SSH host key seed must not be empty")
	}
	sum := sha256.Sum256(seed)
	privateKey := ed25519.NewKeyFromSeed(sum[:])
	return ssh.NewSignerFromKey(privateKey)
}

func New(cfg Config) (*Gateway, error) {
	if strings.TrimSpace(cfg.ListenAddr) == "" {
		return nil, errors.New("listen address is required")
	}
	if strings.TrimSpace(cfg.AuthorizeURL) == "" {
		return nil, errors.New("authorize URL is required")
	}
	if strings.TrimSpace(cfg.Secret) == "" {
		return nil, errors.New("gateway secret is required")
	}
	if _, err := url.Parse(cfg.AuthorizeURL); err != nil {
		return nil, fmt.Errorf("invalid authorize URL: %w", err)
	}
	signer := cfg.HostSigner
	if signer == nil {
		var err error
		signer, err = HostSignerFromSeed(cfg.HostKeySeed)
		if err != nil {
			return nil, err
		}
	}
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: authRequestTimeout}
	}
	handshakeLimit := cfg.MaxConcurrentHandshakes
	if handshakeLimit <= 0 {
		handshakeLimit = maxConcurrentHandshakes
	}
	activeLimit := cfg.MaxActiveConnections
	if activeLimit <= 0 {
		activeLimit = maxActiveConnections
	}
	// Per-IP capping is disabled by default (0): behind TCP passthrough proxies
	// such as Traefik without PROXY protocol, RemoteAddr is always the proxy IP.
	perIPLimit := max(cfg.MaxConnectionsPerIP, 0)
	return &Gateway{
		cfg:          cfg,
		hostSigner:   signer,
		httpClient:   httpClient,
		closedCh:     make(chan struct{}),
		conns:        make(map[net.Conn]string),
		connsByIP:    make(map[string]int),
		maxActive:    activeLimit,
		maxPerIP:     perIPLimit,
		handshakeSem: make(chan struct{}, handshakeLimit),
	}, nil
}

func (g *Gateway) Start(ctx context.Context) (net.Addr, error) {
	ln, err := net.Listen("tcp", g.cfg.ListenAddr)
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	g.listener = ln
	g.mu.Unlock()

	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		g.acceptLoop(ctx, ln)
	}()

	go func() {
		select {
		case <-ctx.Done():
			_ = g.Close()
		case <-g.closedCh:
		}
	}()

	return ln.Addr(), nil
}

func (g *Gateway) HostKeyFingerprint() string {
	return ssh.FingerprintSHA256(g.hostSigner.PublicKey())
}

func (g *Gateway) Close() error {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return nil
	}
	g.closed = true
	close(g.closedCh)
	ln := g.listener
	conns := make([]net.Conn, 0, len(g.conns))
	for c := range g.conns {
		conns = append(conns, c)
	}
	g.mu.Unlock()

	var err error
	if ln != nil {
		err = ln.Close()
	}
	for _, c := range conns {
		_ = c.Close()
	}
	g.wg.Wait()
	return err
}

func remoteIP(conn net.Conn) string {
	addr := conn.RemoteAddr()
	if addr == nil {
		return ""
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

func (g *Gateway) acceptLoop(ctx context.Context, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		ip := remoteIP(conn)
		g.mu.Lock()
		if g.closed {
			g.mu.Unlock()
			_ = conn.Close()
			return
		}
		if len(g.conns) >= g.maxActive || (g.maxPerIP > 0 && ip != "" && g.connsByIP[ip] >= g.maxPerIP) {
			g.mu.Unlock()
			_ = conn.Close()
			continue
		}
		select {
		case g.handshakeSem <- struct{}{}:
		default:
			g.mu.Unlock()
			_ = conn.Close()
			continue
		}
		g.conns[conn] = ip
		if g.maxPerIP > 0 && ip != "" {
			g.connsByIP[ip]++
		}
		g.mu.Unlock()

		g.wg.Add(1)
		go func(raw net.Conn, connIP string) {
			defer g.wg.Done()
			handshakeReleased := false
			releaseHandshake := func() {
				if !handshakeReleased {
					handshakeReleased = true
					<-g.handshakeSem
				}
			}
			defer releaseHandshake()
			defer func() {
				g.mu.Lock()
				delete(g.conns, raw)
				if g.maxPerIP > 0 && connIP != "" {
					if n := g.connsByIP[connIP] - 1; n <= 0 {
						delete(g.connsByIP, connIP)
					} else {
						g.connsByIP[connIP] = n
					}
				}
				g.mu.Unlock()
				_ = raw.Close()
			}()
			g.handleConn(ctx, raw, releaseHandshake)
		}(conn, ip)
	}
}

func (g *Gateway) authorizePublicKey(ctx context.Context, username string, key ssh.PublicKey) (*authorizeResponse, error) {
	payload, err := json.Marshal(authorizeRequest{
		Username:    username,
		Fingerprint: ssh.FingerprintSHA256(key),
		KeyType:     key.Type(),
	})
	if err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, authRequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, g.cfg.AuthorizeURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(GatewaySecretHeader, g.cfg.Secret)

	resp, err := g.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAuthBodyBytes))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errors.New("public key authorization rejected")
	}
	var parsed authorizeResponse
	if err := json.Unmarshal(body, &parsed); err != nil || strings.TrimSpace(parsed.StreamToken) == "" {
		return nil, errors.New("invalid authorization response")
	}
	return &parsed, nil
}

func (g *Gateway) dialBackendSSH(ctx context.Context, streamURL, streamToken string) (*ssh.Client, *websocket.Conn, error) {
	wsDialCtx, cancelDial := context.WithTimeout(ctx, streamDialTimeout)
	defer cancelDial()
	headers := http.Header{}
	headers.Set(GatewaySecretHeader, g.cfg.Secret)
	headers.Set(StreamTokenHeader, streamToken)
	ws, resp, err := websocket.DefaultDialer.DialContext(wsDialCtx, streamURL, headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, nil, err
	}
	backendTransport := newWSNetConn(ws)
	backendConfig := &ssh.ClientConfig{
		User:            "kabiro",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         sshHandshakeTimeout,
	}
	backendConn, backendChannels, backendGlobalReqs, err := ssh.NewClientConn(backendTransport, "workspace", backendConfig)
	if err != nil {
		_ = ws.Close()
		return nil, nil, err
	}
	return ssh.NewClient(backendConn, backendChannels, backendGlobalReqs), ws, nil
}

func (g *Gateway) handleConn(ctx context.Context, raw net.Conn, releaseHandshake func()) {
	_ = raw.SetDeadline(time.Now().Add(sshHandshakeTimeout))

	serverConfig := &ssh.ServerConfig{
		ServerVersion: "SSH-2.0-KabiroGateway",
		PublicKeyCallback: func(meta ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			auth, err := g.authorizePublicKey(ctx, meta.User(), key)
			if err != nil {
				return nil, err
			}
			streamURL := auth.StreamURL
			if streamURL == "" {
				streamURL = g.cfg.StreamURL
			}
			return &ssh.Permissions{
				Extensions: map[string]string{
					"stream-token": auth.StreamToken,
					"stream-url":   streamURL,
				},
			}, nil
		},
	}
	serverConfig.AddHostKey(g.hostSigner)

	clientSSH, clientChannels, clientGlobalReqs, err := ssh.NewServerConn(raw, serverConfig)
	releaseHandshake()
	if err != nil {
		return
	}
	_ = raw.SetDeadline(time.Time{})
	defer func() { _ = clientSSH.Close() }()

	if clientSSH.Permissions == nil {
		return
	}
	streamToken := clientSSH.Permissions.Extensions["stream-token"]
	streamURL := clientSSH.Permissions.Extensions["stream-url"]
	if streamToken == "" || streamURL == "" {
		return
	}

	backendClient, ws, err := g.dialBackendSSH(ctx, streamURL, streamToken)
	if err != nil {
		return
	}
	defer func() { _ = ws.Close() }()
	defer func() { _ = backendClient.Close() }()

	done := make(chan struct{})
	var closeOnce sync.Once
	teardown := func() {
		closeOnce.Do(func() {
			close(done)
			_ = clientSSH.Close()
			_ = backendClient.Close()
		})
	}
	defer teardown()

	go func() {
		select {
		case <-ctx.Done():
			teardown()
		case <-done:
		}
	}()
	go func() {
		_ = backendClient.Wait()
		teardown()
	}()

	go proxyGlobalRequests(clientGlobalReqs, backendClient)

	var chanWG sync.WaitGroup
	for newChan := range clientChannels {
		chanWG.Add(1)
		go func(nc ssh.NewChannel) {
			defer chanWG.Done()
			proxyChannel(nc, backendClient)
		}(newChan)
	}
	chanWG.Wait()
}

// Run starts the SSH gateway using configuration read from stdin JSON so secrets
// are never exposed in process command-line arguments.
func Run(ctx context.Context, stdin io.Reader, stdout io.Writer) error {
	var raw struct {
		ListenAddr   string `json:"listenAddr"`
		AuthorizeURL string `json:"authorizeURL"`
		StreamURL    string `json:"streamURL"`
		Secret       string `json:"secret"`
		HostKeySeed  string `json:"hostKeySeed"`
	}
	data, err := io.ReadAll(io.LimitReader(stdin, 64<<10))
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("decode ssh-gateway config: %w", err)
	}
	gw, err := New(Config{
		ListenAddr:   raw.ListenAddr,
		AuthorizeURL: raw.AuthorizeURL,
		StreamURL:    raw.StreamURL,
		Secret:       raw.Secret,
		HostKeySeed:  []byte(raw.HostKeySeed),
	})
	if err != nil {
		return err
	}
	addr, err := gw.Start(ctx)
	if err != nil {
		return err
	}
	ready, _ := json.Marshal(struct {
		ListenAddr         string `json:"listenAddr"`
		HostKeyFingerprint string `json:"hostKeyFingerprint"`
	}{
		ListenAddr:         addr.String(),
		HostKeyFingerprint: gw.HostKeyFingerprint(),
	})
	_, _ = stdout.Write(append(ready, '\n'))
	<-ctx.Done()
	return gw.Close()
}
