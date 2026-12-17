package sshgateway

import (
	"bytes"
	"cmp"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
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
	stopCancel   func() bool
	mu           sync.Mutex
	closed       bool
	conns        map[net.Conn]struct{}
	maxActive    int
	handshakeSem chan struct{}
	wg           sync.WaitGroup
}

func HostSignerFromSeed(seed []byte) (ssh.Signer, error) {
	if len(seed) == 0 {
		return nil, errors.New("SSH host key seed must not be empty")
	}
	sum := sha256.Sum256(seed)
	return ssh.NewSignerFromKey(ed25519.NewKeyFromSeed(sum[:]))
}

func New(cfg Config) (*Gateway, error) {
	for _, req := range []struct{ val, msg string }{
		{cfg.ListenAddr, "listen address is required"},
		{cfg.AuthorizeURL, "authorize URL is required"},
		{cfg.Secret, "gateway secret is required"},
	} {
		if strings.TrimSpace(req.val) == "" {
			return nil, errors.New(req.msg)
		}
	}
	if _, err := url.Parse(cfg.AuthorizeURL); err != nil {
		return nil, fmt.Errorf("invalid authorize URL: %w", err)
	}
	signer := cfg.HostSigner
	if signer == nil {
		var err error
		if signer, err = HostSignerFromSeed(cfg.HostKeySeed); err != nil {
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
	return &Gateway{
		cfg:          cfg,
		hostSigner:   signer,
		httpClient:   httpClient,
		conns:        make(map[net.Conn]struct{}),
		maxActive:    activeLimit,
		handshakeSem: make(chan struct{}, handshakeLimit),
	}, nil
}

func (g *Gateway) Start(ctx context.Context) (net.Addr, error) {
	ln, err := net.Listen("tcp", g.cfg.ListenAddr)
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		_ = ln.Close()
		return nil, net.ErrClosed
	}
	g.listener = ln
	g.stopCancel = context.AfterFunc(ctx, func() { _ = g.Close() })
	g.mu.Unlock()

	g.wg.Go(func() { g.acceptLoop(ctx, ln) })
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
	ln, stopCancel := g.listener, g.stopCancel
	conns := slices.Collect(maps.Keys(g.conns))
	g.mu.Unlock()

	if stopCancel != nil {
		stopCancel()
	}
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

func (g *Gateway) acceptLoop(ctx context.Context, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		g.mu.Lock()
		if g.closed {
			g.mu.Unlock()
			_ = conn.Close()
			return
		}
		admitted := len(g.conns) < g.maxActive
		if admitted {
			select {
			case g.handshakeSem <- struct{}{}:
				g.conns[conn] = struct{}{}
			default:
				admitted = false
			}
		}
		g.mu.Unlock()
		if !admitted {
			_ = conn.Close()
			continue
		}

		g.wg.Go(func() {
			releaseHandshake := sync.OnceFunc(func() { <-g.handshakeSem })
			defer releaseHandshake()
			defer func() {
				g.mu.Lock()
				delete(g.conns, conn)
				g.mu.Unlock()
				_ = conn.Close()
			}()
			g.handleConn(ctx, conn, releaseHandshake)
		})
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
	defer resp.Body.Close()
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
	conn, chans, reqs, err := ssh.NewClientConn(&wsNetConn{ws: ws}, streamURL, &ssh.ClientConfig{
		User:            "kabiro",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         streamDialTimeout,
	})
	if err != nil {
		_ = ws.Close()
		return nil, nil, err
	}
	return ssh.NewClient(conn, chans, reqs), ws, nil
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
			return &ssh.Permissions{
				Extensions: map[string]string{
					"stream-token": auth.StreamToken,
					"stream-url":   cmp.Or(auth.StreamURL, g.cfg.StreamURL),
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
	defer ws.Close()
	defer func() { _ = backendClient.Close() }()

	teardown := sync.OnceFunc(func() {
		_ = clientSSH.Close()
		_ = backendClient.Close()
	})
	defer teardown()
	stopCancel := context.AfterFunc(ctx, teardown)
	defer stopCancel()

	go func() {
		_ = backendClient.Wait()
		teardown()
	}()
	go proxyGlobalRequests(clientGlobalReqs, backendClient)

	var chanWG sync.WaitGroup
	for newChan := range clientChannels {
		chanWG.Go(func() { proxyChannel(newChan, backendClient) })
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
	if err := json.NewDecoder(io.LimitReader(stdin, 64<<10)).Decode(&raw); err != nil {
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
	_ = json.NewEncoder(stdout).Encode(struct {
		ListenAddr         string `json:"listenAddr"`
		HostKeyFingerprint string `json:"hostKeyFingerprint"`
	}{
		ListenAddr:         addr.String(),
		HostKeyFingerprint: gw.HostKeyFingerprint(),
	})
	<-ctx.Done()
	return gw.Close()
}
