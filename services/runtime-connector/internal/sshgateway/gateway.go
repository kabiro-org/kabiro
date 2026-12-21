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
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	GatewaySecretHeader     = "X-Kabiro-SSH-Gateway-Secret"
	StreamTokenHeader       = "X-Kabiro-SSH-Stream-Token"
	authRequestTimeout      = 120 * time.Second
	streamDialTimeout       = 15 * time.Second
	streamWriteTimeout      = 15 * time.Second
	sshHandshakeTimeout     = 135 * time.Second
	maxAuthBodyBytes        = 32 << 10
	maxConcurrentHandshakes = 64
	maxActiveConnections    = 256
)

type Config struct {
	ListenAddr, AuthorizeURL, StreamURL, Secret string
	HostKeySeed                                 []byte
	HostSigner                                  ssh.Signer
	HTTPClient                                  *http.Client
	MaxConcurrentHandshakes                     int
	MaxActiveConnections                        int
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
	if strings.TrimSpace(cfg.ListenAddr) == "" || strings.TrimSpace(cfg.AuthorizeURL) == "" || strings.TrimSpace(cfg.Secret) == "" {
		return nil, errors.New("listen address, authorize URL, and gateway secret are required")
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
	return &Gateway{
		cfg: cfg, hostSigner: signer, httpClient: httpClient, conns: map[net.Conn]struct{}{},
		maxActive:    cmp.Or(cfg.MaxActiveConnections, maxActiveConnections),
		handshakeSem: make(chan struct{}, cmp.Or(cfg.MaxConcurrentHandshakes, maxConcurrentHandshakes)),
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
	g.listener, g.stopCancel = ln, context.AfterFunc(ctx, func() { _ = g.Close() })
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
	ln, stopCancel, conns := g.listener, g.stopCancel, slices.Collect(maps.Keys(g.conns))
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
			defer func() { g.mu.Lock(); delete(g.conns, conn); g.mu.Unlock(); _ = conn.Close() }()
			g.handleConn(ctx, conn, releaseHandshake)
		})
	}
}

func (g *Gateway) authorizePublicKey(ctx context.Context, username string, key ssh.PublicKey) (*authorizeResponse, error) {
	payload, err := json.Marshal(authorizeRequest{Username: username, Fingerprint: ssh.FingerprintSHA256(key), KeyType: key.Type()})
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
	if err != nil || resp.StatusCode != http.StatusOK {
		return nil, errors.New("public key authorization rejected")
	}
	var parsed authorizeResponse
	if json.Unmarshal(body, &parsed) != nil || strings.TrimSpace(parsed.StreamToken) == "" {
		return nil, errors.New("invalid authorization response")
	}
	return &parsed, nil
}

type wsNetConn struct {
	ws      *websocket.Conn
	rem     []byte
	writeMu sync.Mutex
}

func (c *wsNetConn) Read(p []byte) (int, error) {
	for len(c.rem) == 0 {
		mt, data, err := c.ws.ReadMessage()
		if err != nil {
			return 0, err
		}
		if mt == websocket.BinaryMessage {
			c.rem = data
		}
	}
	n := copy(p, c.rem)
	c.rem = c.rem[n:]
	return n, nil
}

func (c *wsNetConn) Write(p []byte) (int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	for off := 0; off < len(p); off += 64 << 10 {
		_ = c.ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
		if err := c.ws.WriteMessage(websocket.BinaryMessage, p[off:min(len(p), off+(64<<10))]); err != nil {
			return off, err
		}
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

func (g *Gateway) handleConn(ctx context.Context, raw net.Conn, releaseHandshake func()) {
	_ = raw.SetDeadline(time.Now().Add(sshHandshakeTimeout))
	serverConfig := &ssh.ServerConfig{
		ServerVersion: "SSH-2.0-KabiroGateway",
		PublicKeyCallback: func(meta ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			auth, err := g.authorizePublicKey(ctx, meta.User(), key)
			if err != nil {
				return nil, err
			}
			return &ssh.Permissions{Extensions: map[string]string{"stream-token": auth.StreamToken, "stream-url": cmp.Or(auth.StreamURL, g.cfg.StreamURL)}}, nil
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
	wsDialCtx, cancelDial := context.WithTimeout(ctx, streamDialTimeout)
	dialer := *websocket.DefaultDialer
	dialer.EnableCompression = true
	ws, resp, err := dialer.DialContext(wsDialCtx, streamURL, http.Header{GatewaySecretHeader: {g.cfg.Secret}, StreamTokenHeader: {streamToken}})
	cancelDial()
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return
	}
	ws.SetReadLimit(protocol.MaxMessageBytes)
	_ = ws.SetReadDeadline(time.Now().Add(streamDialTimeout))
	// Transport is already authenticated by Kabiro's HMAC gateway secret, single-use stream token, and mTLS child channel.
	innerSSH, innerChans, innerReqs, err := ssh.NewClientConn(&wsNetConn{ws: ws}, "kabiro-workspace", &ssh.ClientConfig{
		User:            "kabiro",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	if err != nil {
		_ = ws.Close()
		return
	}
	_ = ws.SetReadDeadline(time.Time{})
	teardown := sync.OnceFunc(func() { _ = innerSSH.Close(); _ = ws.Close(); _ = clientSSH.Close() })
	defer teardown()
	defer context.AfterFunc(ctx, teardown)()

	var noMoreSessions atomic.Bool
	go func() { _ = innerSSH.Wait(); teardown() }()
	go ssh.DiscardRequests(innerReqs)
	go func() {
		for nc := range innerChans {
			_ = nc.Reject(ssh.Prohibited, "server-initiated channels are not supported")
		}
	}()
	go func() {
		for req := range clientGlobalReqs {
			ok := req.Type == "keepalive@openssh.com" || req.Type == "no-more-sessions@openssh.com"
			if req.Type == "no-more-sessions@openssh.com" {
				noMoreSessions.Store(true)
			}
			if req.WantReply {
				_ = req.Reply(ok, nil)
			}
		}
	}()
	var chanWG sync.WaitGroup
	for newChan := range clientChannels {
		chanWG.Go(func() { bridgeChannel(newChan, innerSSH, &noMoreSessions) })
	}
	chanWG.Wait()
}

func bridgeChannel(newChan ssh.NewChannel, inner ssh.Conn, noMoreSessions *atomic.Bool) {
	if newChan.ChannelType() == "session" && noMoreSessions.Load() {
		_ = newChan.Reject(ssh.Prohibited, "no more sessions")
		return
	}
	innerCh, innerReqs, err := inner.OpenChannel(newChan.ChannelType(), newChan.ExtraData())
	if err != nil {
		var openErr *ssh.OpenChannelError
		if errors.As(err, &openErr) {
			_ = newChan.Reject(openErr.Reason, openErr.Message)
		} else {
			_ = newChan.Reject(ssh.ConnectionFailed, "workspace channel open failed")
		}
		return
	}
	outerCh, outerReqs, err := newChan.Accept()
	if err != nil {
		_ = innerCh.Close()
		return
	}
	var ioOutWG, outWG, inWG sync.WaitGroup
	ioOutWG.Go(func() { _, _ = io.Copy(outerCh, innerCh) })
	ioOutWG.Go(func() { _, _ = io.Copy(outerCh.Stderr(), innerCh.Stderr()) })
	outWG.Go(func() { ioOutWG.Wait(); _ = outerCh.CloseWrite() })
	outWG.Go(func() { forwardRequests(innerReqs, outerCh) })
	inWG.Go(func() { _, _ = io.Copy(innerCh, outerCh); _ = innerCh.CloseWrite() })
	inWG.Go(func() { forwardRequests(outerReqs, innerCh); _ = innerCh.Close() })
	outWG.Wait()
	_ = outerCh.Close()
	_ = innerCh.Close()
	inWG.Wait()
}

func forwardRequests(reqs <-chan *ssh.Request, dst ssh.Channel) {
	for req := range reqs {
		ok, err := dst.SendRequest(req.Type, req.WantReply, req.Payload)
		if req.WantReply {
			_ = req.Reply(err == nil && ok, nil)
		}
	}
}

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
	gw, err := New(Config{ListenAddr: raw.ListenAddr, AuthorizeURL: raw.AuthorizeURL, StreamURL: raw.StreamURL, Secret: raw.Secret, HostKeySeed: []byte(raw.HostKeySeed)})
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
	}{addr.String(), gw.HostKeyFingerprint()})
	<-ctx.Done()
	return gw.Close()
}
