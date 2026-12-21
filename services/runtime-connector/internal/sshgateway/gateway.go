package sshgateway

import (
	"bytes"
	"cmp"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

const (
	GatewaySecretHeader  = "X-Kabiro-SSH-Gateway-Secret"
	StreamTokenHeader    = "X-Kabiro-SSH-Stream-Token"
	defaultMaxActive     = 128
	defaultMaxHandshakes = 16
	sshHandshakeTimeout  = 135 * time.Second
	authRequestTimeout   = 60 * time.Second
	streamDialTimeout    = 20 * time.Second
	streamWriteTimeout   = 15 * time.Second
	maxAuthBodyBytes     = 16 << 10
	maxStreamMessage     = 1 << 20
)

type Config struct {
	ListenAddress string `json:"listenAddr"`
	AuthorizeURL  string `json:"authorizeURL"`
	StreamURL     string `json:"streamURL"`
	Secret        string `json:"secret"`
	HostKeySeed   string `json:"hostKeySeed"`
	MaxActive     int    `json:"maxActive,omitempty"`
}

type authorizeRequest struct {
	Username    string `json:"username"`
	Fingerprint string `json:"fingerprint"`
	KeyType     string `json:"keyType"`
}

type authorizeResponse struct {
	WorkspaceID string `json:"workspaceId"`
	StreamToken string `json:"streamToken"`
}

type Gateway struct {
	cfg          Config
	hostSigner   ssh.Signer
	listener     net.Listener
	httpClient   *http.Client
	wsDialer     *websocket.Dialer
	maxActive    int
	handshakeSem chan struct{}
	wg           sync.WaitGroup
	mu           sync.Mutex
	conns        map[net.Conn]struct{}
	closed       bool
}

func DeriveHostSigner(seed string) (ssh.Signer, error) {
	if strings.TrimSpace(seed) == "" {
		return nil, errors.New("SSH host key seed is required")
	}
	sum := sha256.Sum256([]byte(seed))
	return ssh.NewSignerFromKey(ed25519.NewKeyFromSeed(sum[:]))
}

func New(cfg Config) (*Gateway, error) {
	if strings.TrimSpace(cfg.ListenAddress) == "" || strings.TrimSpace(cfg.AuthorizeURL) == "" || strings.TrimSpace(cfg.StreamURL) == "" || strings.TrimSpace(cfg.Secret) == "" {
		return nil, errors.New("SSH gateway configuration is incomplete")
	}
	signer, err := DeriveHostSigner(cfg.HostKeySeed)
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", cfg.ListenAddress)
	if err != nil {
		return nil, err
	}
	return &Gateway{
		cfg:          cfg,
		hostSigner:   signer,
		listener:     listener,
		httpClient:   &http.Client{Timeout: authRequestTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		wsDialer:     &websocket.Dialer{HandshakeTimeout: streamDialTimeout},
		maxActive:    cmp.Or(cfg.MaxActive, defaultMaxActive),
		handshakeSem: make(chan struct{}, defaultMaxHandshakes),
		conns:        map[net.Conn]struct{}{},
	}, nil
}

func (g *Gateway) Addr() net.Addr { return g.listener.Addr() }

func (g *Gateway) Close() error {
	g.mu.Lock()
	g.closed = true
	active := make([]net.Conn, 0, len(g.conns))
	for c := range g.conns {
		active = append(active, c)
	}
	g.mu.Unlock()
	err := g.listener.Close()
	for _, c := range active {
		_ = c.Close()
	}
	g.wg.Wait()
	return err
}

func (g *Gateway) Serve(ctx context.Context) error {
	defer context.AfterFunc(ctx, func() { _ = g.Close() })()
	for {
		conn, err := g.listener.Accept()
		if err != nil {
			g.mu.Lock()
			closed := g.closed
			g.mu.Unlock()
			if closed || ctx.Err() != nil {
				return nil
			}
			return err
		}
		g.mu.Lock()
		if g.closed {
			g.mu.Unlock()
			_ = conn.Close()
			return nil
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

func (g *Gateway) revokeStreamToken(token string) {
	if strings.TrimSpace(token) == "" {
		return
	}
	reqCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodDelete, g.cfg.AuthorizeURL, nil)
	if err != nil {
		return
	}
	req.Header.Set(GatewaySecretHeader, g.cfg.Secret)
	req.Header.Set(StreamTokenHeader, token)
	resp, err := g.httpClient.Do(req)
	if err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	_ = resp.Body.Close()
}

func (g *Gateway) dialChannel(ctx context.Context, token, subPath string, query url.Values) (*websocket.Conn, error) {
	u, err := url.Parse(g.cfg.StreamURL)
	if err != nil {
		return nil, err
	}
	u.Path = strings.TrimSuffix(u.Path, "/stream") + subPath
	if len(query) > 0 {
		u.RawQuery = query.Encode()
	}
	h := http.Header{GatewaySecretHeader: {g.cfg.Secret}, StreamTokenHeader: {token}}
	ws, resp, err := g.wsDialer.DialContext(ctx, u.String(), h)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	return ws, err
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
			return &ssh.Permissions{Extensions: map[string]string{"streamToken": auth.StreamToken}}, nil
		},
	}
	serverConfig.AddHostKey(g.hostSigner)
	serverConn, newChannels, globalReqs, err := ssh.NewServerConn(raw, serverConfig)
	releaseHandshake()
	if err != nil {
		return
	}
	defer func() { _ = serverConn.Close() }()
	_ = raw.SetDeadline(time.Time{})
	token := serverConn.Permissions.Extensions["streamToken"]
	var connWG sync.WaitGroup
	defer func() {
		connWG.Wait()
		g.revokeStreamToken(token)
	}()

	go ssh.DiscardRequests(globalReqs)
	for nc := range newChannels {
		switch nc.ChannelType() {
		case "session":
			connWG.Go(func() { g.serveSession(ctx, token, nc) })
		case "direct-tcpip":
			connWG.Go(func() { g.serveDirectTCPIP(ctx, token, nc) })
		default:
			_ = nc.Reject(ssh.UnknownChannelType, "unsupported channel type")
		}
	}
}

type sshExecOpen struct {
	PTY       bool              `json:"pty"`
	Term      string            `json:"term,omitempty"`
	Cols      uint16            `json:"cols,omitempty"`
	Rows      uint16            `json:"rows,omitempty"`
	Command   string            `json:"command,omitempty"`
	Subsystem string            `json:"subsystem,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
}

type sshExecControl struct {
	Type string `json:"type"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
	Code int    `json:"code,omitempty"`
	Data string `json:"data,omitempty"`
}

func (g *Gateway) serveSession(ctx context.Context, token string, nc ssh.NewChannel) {
	ch, reqs, err := nc.Accept()
	if err != nil {
		return
	}
	defer func() { _ = ch.Close() }()

	open := sshExecOpen{Env: map[string]string{}}
	var ws *websocket.Conn
	var writeMu sync.Mutex
	sendText := func(v sshExecControl) {
		if ws == nil {
			return
		}
		b, _ := json.Marshal(v)
		writeMu.Lock()
		_ = ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
		_ = ws.WriteMessage(websocket.TextMessage, b)
		writeMu.Unlock()
	}

	start := func(command, subsystem string) bool {
		if ws != nil {
			return false
		}
		open.Command, open.Subsystem = command, subsystem
		conn, dErr := g.dialChannel(ctx, token, "/exec", nil)
		if dErr != nil {
			return false
		}
		conn.SetReadLimit(maxStreamMessage)
		ws = conn
		b, _ := json.Marshal(open)
		_ = ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
		if ws.WriteMessage(websocket.TextMessage, b) != nil {
			_ = ws.Close()
			ws = nil
			return false
		}
		go func() {
			defer func() { _ = ch.Close() }()
			for {
				mt, data, rErr := ws.ReadMessage()
				if rErr != nil {
					return
				}
				if mt == websocket.BinaryMessage {
					if _, wErr := ch.Write(data); wErr != nil {
						return
					}
				} else if mt == websocket.TextMessage {
					var ctrl sshExecControl
					if json.Unmarshal(data, &ctrl) != nil {
						continue
					}
					switch ctrl.Type {
					case "stderr":
						if raw, e := base64.StdEncoding.DecodeString(ctrl.Data); e == nil {
							_, _ = ch.Stderr().Write(raw)
						}
					case "exit":
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{Status: uint32(max(0, ctrl.Code))}))
						return
					}
				}
			}
		}()
		go func() {
			buf := make([]byte, 32<<10)
			for {
				n, rErr := ch.Read(buf)
				if n > 0 {
					writeMu.Lock()
					_ = ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
					wErr := ws.WriteMessage(websocket.BinaryMessage, buf[:n])
					writeMu.Unlock()
					if wErr != nil {
						return
					}
				}
				if rErr != nil {
					if !open.PTY {
						sendText(sshExecControl{Type: "eof"})
					}
					return
				}
			}
		}()
		return true
	}
	defer func() {
		if ws != nil {
			_ = ws.Close()
		}
	}()

	for req := range reqs {
		switch req.Type {
		case "pty-req":
			var p struct {
				Term          string
				Cols, Rows    uint32
				Width, Height uint32
				Modes         string
			}
			if ssh.Unmarshal(req.Payload, &p) == nil {
				open.PTY, open.Term, open.Cols, open.Rows = true, p.Term, uint16(min(p.Cols, 65535)), uint16(min(p.Rows, 65535))
				_ = req.Reply(true, nil)
			} else {
				_ = req.Reply(false, nil)
			}
		case "env":
			var e struct{ Name, Value string }
			if ssh.Unmarshal(req.Payload, &e) == nil && len(open.Env) < 32 {
				open.Env[e.Name] = e.Value
				_ = req.Reply(true, nil)
			} else {
				_ = req.Reply(false, nil)
			}
		case "window-change":
			var w struct{ Cols, Rows, Width, Height uint32 }
			if ssh.Unmarshal(req.Payload, &w) == nil {
				open.Cols, open.Rows = uint16(min(w.Cols, 65535)), uint16(min(w.Rows, 65535))
				sendText(sshExecControl{Type: "resize", Cols: open.Cols, Rows: open.Rows})
			}
			_ = req.Reply(true, nil)
		case "shell":
			_ = req.Reply(start("", ""), nil)
		case "exec":
			var e struct{ Command string }
			if ssh.Unmarshal(req.Payload, &e) == nil && strings.TrimSpace(e.Command) != "" {
				_ = req.Reply(start(e.Command, ""), nil)
			} else {
				_ = req.Reply(false, nil)
			}
		case "subsystem":
			var sub struct{ Name string }
			if ssh.Unmarshal(req.Payload, &sub) == nil && sub.Name == "sftp" {
				_ = req.Reply(start("", "sftp"), nil)
			} else {
				_ = req.Reply(false, nil)
			}
		default:
			_ = req.Reply(false, nil)
		}
	}
}

func (g *Gateway) serveDirectTCPIP(ctx context.Context, token string, nc ssh.NewChannel) {
	var p struct {
		Host       string
		Port       uint32
		OriginAddr string
		OriginPort uint32
	}
	if ssh.Unmarshal(nc.ExtraData(), &p) != nil || (p.Host != "127.0.0.1" && p.Host != "localhost" && p.Host != "::1") || p.Port < 1 || p.Port > 65535 {
		_ = nc.Reject(ssh.Prohibited, "only loopback forwarding is allowed")
		return
	}
	ws, err := g.dialChannel(ctx, token, "/tcp", url.Values{"host": {p.Host}, "port": {strconv.FormatUint(uint64(p.Port), 10)}})
	if err != nil {
		_ = nc.Reject(ssh.ConnectionFailed, "loopback target unavailable")
		return
	}
	ws.SetReadLimit(maxStreamMessage)
	ch, reqs, err := nc.Accept()
	if err != nil {
		_ = ws.Close()
		return
	}
	defer func() { _ = ch.Close() }()
	defer ws.Close()
	go ssh.DiscardRequests(reqs)
	var writeMu sync.Mutex
	var wg sync.WaitGroup
	wg.Go(func() {
		for {
			mt, data, rErr := ws.ReadMessage()
			if rErr != nil {
				break
			}
			if mt == websocket.TextMessage {
				var ctrl sshExecControl
				if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "eof" {
					_ = ch.CloseWrite()
					return
				}
				continue
			}
			if mt == websocket.BinaryMessage && len(data) > 0 {
				if _, wErr := ch.Write(data); wErr != nil {
					break
				}
			}
		}
		_ = ch.CloseWrite()
	})
	buf := make([]byte, 32<<10)
	for {
		n, rErr := ch.Read(buf)
		if n > 0 {
			writeMu.Lock()
			_ = ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
			wErr := ws.WriteMessage(websocket.BinaryMessage, buf[:n])
			writeMu.Unlock()
			if wErr != nil {
				break
			}
		}
		if rErr != nil {
			writeMu.Lock()
			_ = ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
			_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"type":"eof"}`))
			writeMu.Unlock()
			break
		}
	}
	wg.Wait()
}

func Run(ctx context.Context, stdin io.Reader, stdout io.Writer) error {
	var cfg Config
	if err := json.NewDecoder(io.LimitReader(stdin, 64<<10)).Decode(&cfg); err != nil {
		return fmt.Errorf("decode SSH gateway config: %w", err)
	}
	gw, err := New(cfg)
	if err != nil {
		return err
	}
	defer func() { _ = gw.Close() }()
	_ = json.NewEncoder(stdout).Encode(map[string]string{
		"listenAddr":         gw.Addr().String(),
		"hostKeyFingerprint": ssh.FingerprintSHA256(gw.hostSigner.PublicKey()),
	})
	return gw.Serve(ctx)
}
