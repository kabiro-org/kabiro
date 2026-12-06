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
	GatewaySecretHeader = "X-Kabiro-SSH-Gateway-Secret"
	StreamTokenHeader   = "X-Kabiro-SSH-Stream-Token"
	authRequestTimeout  = 15 * time.Second
	streamDialTimeout   = 15 * time.Second
	sshHandshakeTimeout = 20 * time.Second
	maxAuthBodyBytes    = 32 << 10
)

type Config struct {
	ListenAddr   string
	AuthorizeURL string
	StreamURL    string
	Secret       string
	HostKeySeed  []byte
	HostSigner   ssh.Signer
	HTTPClient   *http.Client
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
	cfg        Config
	hostSigner ssh.Signer
	httpClient *http.Client
	listener   net.Listener
	mu         sync.Mutex
	closed     bool
	conns      map[net.Conn]struct{}
	wg         sync.WaitGroup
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
	return &Gateway{
		cfg:        cfg,
		hostSigner: signer,
		httpClient: httpClient,
		conns:      make(map[net.Conn]struct{}),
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
		<-ctx.Done()
		_ = g.Close()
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
		g.conns[conn] = struct{}{}
		g.mu.Unlock()

		g.wg.Add(1)
		go func(raw net.Conn) {
			defer g.wg.Done()
			defer func() {
				g.mu.Lock()
				delete(g.conns, raw)
				g.mu.Unlock()
				_ = raw.Close()
			}()
			g.handleConn(ctx, raw)
		}(conn)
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

func (g *Gateway) handleConn(ctx context.Context, raw net.Conn) {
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
	if err != nil {
		return
	}
	_ = raw.SetDeadline(time.Time{})
	defer clientSSH.Close()

	if clientSSH.Permissions == nil {
		return
	}
	streamToken := clientSSH.Permissions.Extensions["stream-token"]
	streamURL := clientSSH.Permissions.Extensions["stream-url"]
	if streamToken == "" || streamURL == "" {
		return
	}

	wsDialCtx, cancelDial := context.WithTimeout(ctx, streamDialTimeout)
	headers := http.Header{}
	headers.Set(GatewaySecretHeader, g.cfg.Secret)
	headers.Set(StreamTokenHeader, streamToken)
	ws, _, err := websocket.DefaultDialer.DialContext(wsDialCtx, streamURL, headers)
	cancelDial()
	if err != nil {
		return
	}
	defer ws.Close()

	// Connect an internal SSH client over the authenticated RuntimeHub stream
	// to the Workspace Pod's embedded sshserver.
	backendTransport := newWSNetConn(ws)
	backendConfig := &ssh.ClientConfig{
		User:            "kabiro",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         sshHandshakeTimeout,
	}
	backendConn, backendChannels, backendGlobalReqs, err := ssh.NewClientConn(backendTransport, "workspace", backendConfig)
	if err != nil {
		return
	}
	backendClient := ssh.NewClient(backendConn, backendChannels, backendGlobalReqs)
	defer backendClient.Close()

	// Tear down both sides together when either closes or context cancels.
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

func proxyGlobalRequests(requests <-chan *ssh.Request, backend *ssh.Client) {
	for req := range requests {
		switch req.Type {
		case "keepalive@openssh.com", "no-more-sessions@openssh.com":
			ok, payload, err := backend.SendRequest(req.Type, req.WantReply, req.Payload)
			if req.WantReply {
				_ = req.Reply(err == nil && ok, payload)
			}
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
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

	var backendWG sync.WaitGroup
	var allWG sync.WaitGroup
	backendWG.Add(3)
	allWG.Add(5)

	// Forward client -> backend channel requests (pty-req, window-change, env, shell, exec, subsystem, signal).
	go func() {
		defer allWG.Done()
		for req := range clientReqs {
			ok, reqErr := backendChan.SendRequest(req.Type, req.WantReply, req.Payload)
			if req.WantReply {
				_ = req.Reply(reqErr == nil && ok, nil)
			}
		}
		_ = backendChan.Close()
	}()

	// Forward backend -> client channel requests (exit-status, exit-signal).
	go func() {
		defer backendWG.Done()
		defer allWG.Done()
		for req := range backendReqs {
			ok, reqErr := clientChan.SendRequest(req.Type, req.WantReply, req.Payload)
			if req.WantReply {
				_ = req.Reply(reqErr == nil && ok, nil)
			}
		}
	}()

	// Client stdin -> backend stdin.
	go func() {
		defer allWG.Done()
		_, _ = io.Copy(backendChan, clientChan)
		_ = backendChan.CloseWrite()
	}()

	// Backend stdout -> client stdout.
	go func() {
		defer backendWG.Done()
		defer allWG.Done()
		_, _ = io.Copy(clientChan, backendChan)
		_ = clientChan.CloseWrite()
	}()

	// Backend stderr -> client stderr.
	go func() {
		defer backendWG.Done()
		defer allWG.Done()
		_, _ = io.Copy(clientChan.Stderr(), backendChan.Stderr())
	}()

	backendWG.Wait()
	_ = clientChan.Close()
	_ = backendChan.Close()
	allWG.Wait()
}

// wsNetConn adapts a binary Gorilla WebSocket to net.Conn for golang.org/x/crypto/ssh.
type wsNetConn struct {
	ws      *websocket.Conn
	readMu  sync.Mutex
	writeMu sync.Mutex
	reader  io.Reader
}

func newWSNetConn(ws *websocket.Conn) *wsNetConn {
	return &wsNetConn{ws: ws}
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
func (c *wsNetConn) SetDeadline(t time.Time) error      { _ = c.ws.SetReadDeadline(t); return c.ws.SetWriteDeadline(t) }
func (c *wsNetConn) SetReadDeadline(t time.Time) error  { return c.ws.SetReadDeadline(t) }
func (c *wsNetConn) SetWriteDeadline(t time.Time) error { return c.ws.SetWriteDeadline(t) }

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
