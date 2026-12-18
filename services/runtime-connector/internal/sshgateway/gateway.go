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
		cfg: cfg, hostSigner: signer, httpClient: httpClient,
		conns: make(map[net.Conn]struct{}), maxActive: activeLimit,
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
		Username: username, Fingerprint: ssh.FingerprintSHA256(key), KeyType: key.Type(),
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
	headers := http.Header{GatewaySecretHeader: {g.cfg.Secret}, StreamTokenHeader: {streamToken}}
	ws, resp, err := websocket.DefaultDialer.DialContext(wsDialCtx, streamURL, headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, nil, err
	}
	conn, chans, reqs, err := ssh.NewClientConn(&wsNetConn{ws: ws}, streamURL, &ssh.ClientConfig{
		User: "kabiro", HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: streamDialTimeout,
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
			return &ssh.Permissions{Extensions: map[string]string{
				"stream-token": auth.StreamToken,
				"stream-url":   cmp.Or(auth.StreamURL, g.cfg.StreamURL),
			}}, nil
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
	streamToken, streamURL := clientSSH.Permissions.Extensions["stream-token"], clientSSH.Permissions.Extensions["stream-url"]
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

func proxyGlobalRequests(requests <-chan *ssh.Request, backend *ssh.Client) {
	for req := range requests {
		var ok bool
		var payload []byte
		if req.Type == "keepalive@openssh.com" || req.Type == "no-more-sessions@openssh.com" {
			var err error
			ok, payload, err = backend.SendRequest(req.Type, req.WantReply, req.Payload)
			ok = err == nil && ok
		}
		if req.WantReply {
			_ = req.Reply(ok, payload)
		}
	}
}

func forwardChannelRequests(requests <-chan *ssh.Request, dst ssh.Channel) {
	for req := range requests {
		ok, err := dst.SendRequest(req.Type, req.WantReply, req.Payload)
		if req.WantReply {
			_ = req.Reply(err == nil && ok, nil)
		}
	}
}

func proxyChannel(clientNewChannel ssh.NewChannel, backend *ssh.Client) {
	backendChan, backendReqs, err := backend.OpenChannel(clientNewChannel.ChannelType(), clientNewChannel.ExtraData())
	if err != nil {
		var openErr *ssh.OpenChannelError
		if errors.As(err, &openErr) {
			_ = clientNewChannel.Reject(openErr.Reason, openErr.Message)
		} else {
			_ = clientNewChannel.Reject(ssh.ConnectionFailed, "workspace channel open failed")
		}
		return
	}
	clientChan, clientReqs, err := clientNewChannel.Accept()
	if err != nil {
		_ = backendChan.Close()
		return
	}
	var backendWG, allWG sync.WaitGroup
	runBackend := func(fn func()) {
		backendWG.Add(1)
		allWG.Go(func() { defer backendWG.Done(); fn() })
	}
	allWG.Go(func() { forwardChannelRequests(clientReqs, backendChan); _ = backendChan.Close() })
	allWG.Go(func() { _, _ = io.Copy(backendChan, clientChan); _ = backendChan.CloseWrite() })
	runBackend(func() { forwardChannelRequests(backendReqs, clientChan) })
	runBackend(func() { _, _ = io.Copy(clientChan, backendChan) })
	runBackend(func() { _, _ = io.Copy(clientChan.Stderr(), backendChan.Stderr()) })
	backendWG.Wait()
	_ = clientChan.CloseWrite()
	_ = clientChan.Close()
	_ = backendChan.Close()
	allWG.Wait()
}

type wsNetConn struct {
	ws      *websocket.Conn
	readMu  sync.Mutex
	writeMu sync.Mutex
	reader  io.Reader
}

func (c *wsNetConn) Read(p []byte) (int, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	for {
		if c.reader == nil {
			msgType, r, err := c.ws.NextReader()
			if err != nil {
				return 0, err
			}
			if msgType != websocket.BinaryMessage {
				continue
			}
			c.reader = r
		}
		n, err := c.reader.Read(p)
		if errors.Is(err, io.EOF) {
			c.reader = nil
			if n > 0 {
				return n, nil
			}
			continue
		}
		return n, err
	}
}

func (c *wsNetConn) Write(p []byte) (int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if err := c.ws.WriteMessage(websocket.BinaryMessage, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (c *wsNetConn) Close() error                       { return c.ws.Close() }
func (c *wsNetConn) LocalAddr() net.Addr                { return c.ws.LocalAddr() }
func (c *wsNetConn) RemoteAddr() net.Addr               { return c.ws.RemoteAddr() }
func (c *wsNetConn) SetReadDeadline(t time.Time) error  { return c.ws.SetReadDeadline(t) }
func (c *wsNetConn) SetWriteDeadline(t time.Time) error { return c.ws.SetWriteDeadline(t) }
func (c *wsNetConn) SetDeadline(t time.Time) error {
	_ = c.ws.SetReadDeadline(t)
	return c.ws.SetWriteDeadline(t)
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
		ListenAddr: raw.ListenAddr, AuthorizeURL: raw.AuthorizeURL,
		StreamURL: raw.StreamURL, Secret: raw.Secret, HostKeySeed: []byte(raw.HostKeySeed),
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
	}{ListenAddr: addr.String(), HostKeyFingerprint: gw.HostKeyFingerprint()})
	<-ctx.Done()
	return gw.Close()
}
