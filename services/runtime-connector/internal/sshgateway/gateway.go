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

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	GatewaySecretHeader  = "X-Kabiro-SSH-Gateway-Secret"
	StreamTokenHeader    = "X-Kabiro-SSH-Stream-Token"
	defaultMaxActive     = 128
	defaultMaxHandshakes = 32
	maxHandshakesPerIP   = 4
	maxChannelsPerConn   = 64
	sshHandshakeTimeout  = 30 * time.Second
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
	VerifyOnly  bool   `json:"verifyOnly,omitempty"`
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
	handshakeIPs map[string]int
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
		cfg: cfg, hostSigner: signer, listener: listener,
		httpClient:   &http.Client{Timeout: authRequestTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		wsDialer:     &websocket.Dialer{HandshakeTimeout: streamDialTimeout},
		maxActive:    cmp.Or(cfg.MaxActive, defaultMaxActive),
		handshakeSem: make(chan struct{}, defaultMaxHandshakes),
		conns:        map[net.Conn]struct{}{},
		handshakeIPs: map[string]int{},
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
		ip, _, splitErr := net.SplitHostPort(conn.RemoteAddr().String())
		admitted := splitErr == nil && !g.closed && len(g.conns) < g.maxActive && g.handshakeIPs[ip] < maxHandshakesPerIP
		if admitted {
			select {
			case g.handshakeSem <- struct{}{}:
				g.conns[conn] = struct{}{}
				g.handshakeIPs[ip]++
			default:
				admitted = false
			}
		}
		closed := g.closed
		if admitted {
			g.wg.Add(1)
		}
		g.mu.Unlock()
		if !admitted {
			_ = conn.Close()
			if closed {
				return nil
			}
			continue
		}
		go func() {
			defer g.wg.Done()
			release := sync.OnceFunc(func() {
				<-g.handshakeSem
				g.mu.Lock()
				g.handshakeIPs[ip]--
				if g.handshakeIPs[ip] == 0 {
					delete(g.handshakeIPs, ip)
				}
				g.mu.Unlock()
			})
			defer release()
			defer func() { g.mu.Lock(); delete(g.conns, conn); g.mu.Unlock(); _ = conn.Close() }()
			g.handleConn(ctx, conn, release)
		}()
	}
}

func (g *Gateway) authorizePublicKey(ctx context.Context, username string, key ssh.PublicKey, verifyOnly bool) (*authorizeResponse, error) {
	payload, err := json.Marshal(authorizeRequest{
		Username:    username,
		Fingerprint: ssh.FingerprintSHA256(key),
		KeyType:     key.Type(),
		VerifyOnly:  verifyOnly,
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
	var parsed authorizeResponse
	if err != nil || resp.StatusCode != http.StatusOK || json.Unmarshal(body, &parsed) != nil || (!verifyOnly && strings.TrimSpace(parsed.StreamToken) == "") {
		return nil, errors.New("public key authorization rejected")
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
	if resp, err := g.httpClient.Do(req); err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		_ = resp.Body.Close()
	}
}

func (g *Gateway) dialChannel(ctx context.Context, token, subPath string, query url.Values) (*websocket.Conn, error) {
	u, err := url.Parse(g.cfg.StreamURL)
	if err != nil {
		return nil, err
	}
	u.Path, u.RawQuery = strings.TrimRight(u.Path, "/")+subPath, query.Encode()
	ws, resp, err := g.wsDialer.DialContext(ctx, u.String(), http.Header{GatewaySecretHeader: {g.cfg.Secret}, StreamTokenHeader: {token}})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	return ws, err
}

func (g *Gateway) handleConn(ctx context.Context, raw net.Conn, releaseHandshake func()) {
	_ = raw.SetDeadline(time.Now().Add(sshHandshakeTimeout))
	handshakeCtx, cancelHandshake := context.WithTimeout(ctx, sshHandshakeTimeout)
	defer cancelHandshake()
	var activeToken string
	serverConfig := &ssh.ServerConfig{
		ServerVersion: "SSH-2.0-KabiroGateway",
		PublicKeyCallback: func(meta ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if _, err := g.authorizePublicKey(handshakeCtx, meta.User(), key, true); err != nil {
				return nil, err
			}
			return &ssh.Permissions{}, nil
		},
		VerifiedPublicKeyCallback: func(meta ssh.ConnMetadata, key ssh.PublicKey, _ *ssh.Permissions, _ string) (*ssh.Permissions, error) {
			auth, err := g.authorizePublicKey(handshakeCtx, meta.User(), key, false)
			if err != nil {
				return nil, err
			}
			if activeToken != "" {
				g.revokeStreamToken(activeToken)
			}
			activeToken = auth.StreamToken
			return &ssh.Permissions{Extensions: map[string]string{"streamToken": auth.StreamToken}}, nil
		},
	}
	serverConfig.AddHostKey(g.hostSigner)
	serverConn, newChannels, globalReqs, err := ssh.NewServerConn(raw, serverConfig)
	releaseHandshake()
	if err != nil {
		g.revokeStreamToken(activeToken)
		return
	}
	defer func() { _ = serverConn.Close() }()
	_ = raw.SetDeadline(time.Time{})
	token := serverConn.Permissions.Extensions["streamToken"]
	var connWG sync.WaitGroup
	defer func() { connWG.Wait(); g.revokeStreamToken(token) }()

	go ssh.DiscardRequests(globalReqs)
	channels := make(chan struct{}, maxChannelsPerConn)
	for nc := range newChannels {
		select {
		case channels <- struct{}{}:
		default:
			_ = nc.Reject(ssh.ResourceShortage, "too many active channels")
			continue
		}
		switch nc.ChannelType() {
		case "session":
			connWG.Go(func() { defer func() { <-channels }(); g.serveSession(ctx, token, nc) })
		case "direct-tcpip":
			connWG.Go(func() { defer func() { <-channels }(); g.serveDirectTCPIP(ctx, token, nc) })
		default:
			<-channels
			_ = nc.Reject(ssh.UnknownChannelType, "unsupported channel type")
		}
	}
}

func (g *Gateway) serveSession(ctx context.Context, token string, nc ssh.NewChannel) {
	ch, reqs, err := nc.Accept()
	if err != nil {
		return
	}
	open := protocol.SSHExecOpen{Env: map[string]string{}}
	var ws *protocol.SafeWS
	var connWG sync.WaitGroup
	defer func() {
		_ = ch.Close()
		if ws != nil {
			_ = ws.Conn.Close()
		}
		connWG.Wait()
	}()

	start := func(command, subsystem string) bool {
		if ws != nil {
			return false
		}
		open.Command, open.Subsystem = command, subsystem
		if subsystem == "sftp" {
			open.Env = map[string]string{}
		}
		conn, dErr := g.dialChannel(ctx, token, "/exec", nil)
		if dErr != nil {
			return false
		}
		conn.SetReadLimit(maxStreamMessage)
		ws = &protocol.SafeWS{Conn: conn, Timeout: streamWriteTimeout}
		if ws.WriteJSON(open) != nil {
			_ = conn.Close()
			ws = nil
			return false
		}
		connWG.Go(func() {
			defer func() { _ = ch.Close() }()
			for {
				mt, data, rErr := conn.ReadMessage()
				if rErr != nil {
					return
				}
				if mt == websocket.BinaryMessage {
					if _, wErr := ch.Write(data); wErr != nil {
						return
					}
				} else if mt == websocket.TextMessage {
					var ctrl protocol.SSHExecControl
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
		})
		pty := open.PTY
		connWG.Go(func() {
			protocol.CopyStreamToWS(ch, ws, func() {
				if !pty {
					_ = ws.WriteJSON(protocol.SSHExecControl{Type: "eof"})
				}
			})
		})
		return true
	}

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
			if ssh.Unmarshal(req.Payload, &e) == nil && ws == nil && len(open.Env) < 32 && procutil.AllowedClientEnv(e.Name, e.Value) {
				open.Env[e.Name] = e.Value
				_ = req.Reply(true, nil)
			} else {
				_ = req.Reply(false, nil)
			}
		case "window-change":
			var w struct{ Cols, Rows, Width, Height uint32 }
			if ssh.Unmarshal(req.Payload, &w) == nil {
				open.Cols, open.Rows = uint16(min(w.Cols, 65535)), uint16(min(w.Rows, 65535))
				if ws != nil {
					_ = ws.WriteJSON(protocol.SSHExecControl{Type: "resize", Cols: open.Cols, Rows: open.Rows})
				}
			}
			_ = req.Reply(true, nil)
		case "shell":
			_ = req.Reply(start("", ""), nil)
		case "exec":
			var e struct{ Command string }
			_ = req.Reply(ssh.Unmarshal(req.Payload, &e) == nil && strings.TrimSpace(e.Command) != "" && start(e.Command, ""), nil)
		case "subsystem":
			var sub struct{ Name string }
			_ = req.Reply(ssh.Unmarshal(req.Payload, &sub) == nil && sub.Name == "sftp" && start("", "sftp"), nil)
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
	if ssh.Unmarshal(nc.ExtraData(), &p) != nil || !protocol.IsLoopbackHost(p.Host) || p.Port < 1 || p.Port > 65535 {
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
	protocol.BridgeStreamWS(ch, func() { _ = ch.CloseWrite() }, &protocol.SafeWS{Conn: ws, Timeout: streamWriteTimeout})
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
