package browser

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	nativeBrowserPath          = "/internal/kabiro-browser"
	nativeBrowserOperationPath = "/operation"
	nativeBrowserRecordingPath = "/recording"
	nativeBrowserProtocol      = "kabiro-native-browser-v1"
	nativeBrowserMaxFrame      = 4 << 20
	nativeBrowserMaxOpBody     = 32 << 10
)

func decodeNativeBrowserBinary(raw []byte) (nativeBrowserFrame, error) {
	if len(raw) < 2 {
		return nativeBrowserFrame{}, errors.New("native Browser binary frame too short")
	}
	switch raw[0] {
	case protocol.BinaryOpBrowserAppData:
		id, payload, err := protocol.DecodeBinaryStreamFrame(raw)
		if err != nil {
			return nativeBrowserFrame{}, err
		}
		return nativeBrowserFrame{Type: "app-data", ID: id, RawData: payload}, nil
	case protocol.BinaryOpBrowserAppSocket:
		flags, id, payload, err := protocol.DecodeBinarySocketFrame(raw)
		if err != nil {
			return nativeBrowserFrame{}, err
		}
		mt := websocket.TextMessage
		if flags == protocol.BinaryFlagWSBinary {
			mt = websocket.BinaryMessage
		}
		return nativeBrowserFrame{Type: "app-socket-message", ID: id, MessageType: mt, RawData: payload}, nil
	default:
		return nativeBrowserFrame{}, errors.New("unknown native Browser binary frame opcode")
	}
}

func readNativeBrowserFrame(conn *websocket.Conn) (nativeBrowserFrame, error) {
	kind, data, err := conn.ReadMessage()
	if err != nil {
		return nativeBrowserFrame{}, err
	}
	switch kind {
	case websocket.TextMessage:
		frame, err := protocol.DecodeStrictJSON[nativeBrowserFrame](bytes.NewReader(data))
		if err != nil || frame.Type == "app-data" || frame.Type == "app-socket-message" {
			return nativeBrowserFrame{}, errors.New("invalid native Browser text frame")
		}
		return frame, nil
	case websocket.BinaryMessage:
		return decodeNativeBrowserBinary(data)
	default:
		return nativeBrowserFrame{}, errors.New("unsupported native Browser frame kind")
	}
}

type nativeBrowserBootstrap struct {
	Version    int                `json:"version"`
	AttemptID  string             `json:"runtimeAttemptId"`
	Generation uint64             `json:"generation"`
	Scope      RuntimeRequest     `json:"scope"`
	Apps       []protocol.Channel `json:"apps"`
	Token      string             `json:"token"`
}

func (b nativeBrowserBootstrap) validate() error {
	if b.Version != 1 || !protocol.UUIDPattern.MatchString(b.AttemptID) || b.Generation == 0 ||
		!protocol.UUIDPattern.MatchString(b.Scope.SessionID) || !protocol.UUIDPattern.MatchString(b.Scope.TurnID) ||
		!browserOwnerPattern.MatchString(b.Scope.OwnerID) || !strings.HasPrefix(b.Scope.AgentSessionID, "ses") ||
		len(b.Scope.AgentSessionID) > 200 || !b.Scope.ExpiresAt.IsZero() || b.Scope.Call.Name != "" ||
		!browserOwnerPattern.MatchString(b.Token) {
		return errors.New("invalid native Browser bootstrap scope")
	}
	_, err := validateBrowserChannels(b.Apps)
	return err
}

type nativeBrowserFrame struct {
	Type        string          `json:"type"`
	ActorUID    string          `json:"actorUID,omitempty"`
	SessionID   string          `json:"sessionID,omitempty"`
	ID          string          `json:"id,omitempty"`
	Scope       *RuntimeRequest `json:"scope,omitempty"`
	App         string          `json:"app,omitempty"`
	Method      string          `json:"method,omitempty"`
	Path        string          `json:"path,omitempty"`
	Headers     http.Header     `json:"headers,omitempty"`
	Status      int             `json:"status,omitempty"`
	Data        string          `json:"data,omitempty"`
	RawData     []byte          `json:"-"`
	MessageType int             `json:"messageType,omitempty"`
	Protocol    string          `json:"protocol,omitempty"`
	Error       string          `json:"error,omitempty"`
}

type nativeBrowserPending struct {
	first, socket chan nativeBrowserFrame
	data          chan []byte
	done          chan struct{}
	once          sync.Once
	mu            sync.Mutex
	err           error
	bytes         int
	head          bool
	kind          string
}

func (p *nativeBrowserPending) end(err error) {
	p.once.Do(func() { p.mu.Lock(); p.err = err; p.mu.Unlock(); close(p.done) })
}
func (p *nativeBrowserPending) lastErr() error { p.mu.Lock(); defer p.mu.Unlock(); return p.err }

func (p *nativeBrowserPending) waitFirst(ctx, peerCtx context.Context) (first nativeBrowserFrame) {
	select {
	case first = <-p.first:
	case <-ctx.Done():
	case <-peerCtx.Done():
	case <-p.done:
		select {
		case first = <-p.first:
		default:
		}
	}
	return first
}

func popPending[T any](ctx, peerCtx context.Context, p *nativeBrowserPending, ch <-chan T) (T, bool, error) {
	var zero T
	if ctx.Err() != nil {
		return zero, false, ctx.Err()
	}
	if peerCtx.Err() != nil {
		return zero, false, errors.New("native Browser App stream ended")
	}
	select {
	case next := <-ch:
		return next, true, nil
	default:
	}
	select {
	case next := <-ch:
		return next, true, nil
	case <-p.done:
		if err := p.lastErr(); err != nil {
			return zero, false, err
		}
		select {
		case next := <-ch:
			return next, true, nil
		default:
			return zero, false, io.EOF
		}
	case <-ctx.Done():
		return zero, false, ctx.Err()
	case <-peerCtx.Done():
		return zero, false, errors.New("native Browser App stream ended")
	}
}

type nativeBrowserPeer struct {
	connection *websocket.Conn
	ctx        context.Context
	cancel     context.CancelFunc
	write, mu  sync.Mutex
	pending    map[string]*nativeBrowserPending
	scope      RuntimeRequest
	routes     map[string]string
}

func newNativeBrowserPeer(ctx context.Context, conn *websocket.Conn, scope RuntimeRequest, channels []protocol.Channel) (*nativeBrowserPeer, error) {
	live, cancel := context.WithCancel(ctx)
	peer := &nativeBrowserPeer{connection: conn, ctx: live, cancel: cancel, scope: scope, pending: map[string]*nativeBrowserPending{}, routes: map[string]string{}}
	for _, ch := range channels {
		if ch.Kind != "app" || protocol.ValidateTarget(ch.Target) != nil {
			cancel()
			return nil, errors.New("native Browser relay requires declared Apps")
		}
		target, _ := url.Parse(ch.Target)
		key := browserOrigin(&url.URL{Scheme: "http", Host: "127.0.0.1:" + target.Port()})
		if peer.routes[key] != "" {
			cancel()
			return nil, errors.New("native Browser App destinations must be unique")
		}
		peer.routes[key] = ch.Name
	}
	return peer, nil
}

func (peer *nativeBrowserPeer) send(frame nativeBrowserFrame) error {
	return peer.sendContext(peer.ctx, frame)
}

func (peer *nativeBrowserPeer) sendContext(ctx context.Context, frame nativeBrowserFrame) error {
	msgType := websocket.TextMessage
	var data []byte
	var err error
	if frame.Type == "app-socket-message" {
		flags := protocol.BinaryFlagWSText
		if frame.MessageType == websocket.BinaryMessage {
			flags = protocol.BinaryFlagWSBinary
		}
		msgType = websocket.BinaryMessage
		data, err = protocol.EncodeBinarySocketFrame(protocol.BinaryOpBrowserAppSocket, flags, frame.ID, frame.RawData)
	} else {
		data, err = json.Marshal(frame)
	}
	if err != nil || len(data) > nativeBrowserMaxFrame {
		return errors.New("native Browser frame exceeds its bound")
	}
	peer.write.Lock()
	defer peer.write.Unlock()
	if peer.ctx.Err() != nil || ctx.Err() != nil {
		return errors.New("native Browser control connection ended")
	}
	if peer.connection.SetWriteDeadline(time.Now().Add(10*time.Second)) != nil || peer.connection.WriteMessage(msgType, data) != nil {
		peer.cancel()
		return errors.New("native Browser response was not confirmed")
	}
	return nil
}

func (peer *nativeBrowserPeer) request(ctx context.Context, frame nativeBrowserFrame) (*nativeBrowserPending, func(), error) {
	if ctx.Err() != nil || peer.ctx.Err() != nil {
		return nil, nil, errors.New("native Browser relay authority ended")
	}
	id, err := protocol.NewUUID()
	if err != nil {
		return nil, nil, errors.New("native Browser message identity is unavailable")
	}
	pending := &nativeBrowserPending{first: make(chan nativeBrowserFrame, 1), data: make(chan []byte, 16), done: make(chan struct{}), kind: frame.Type, socket: make(chan nativeBrowserFrame, 16)}
	peer.mu.Lock()
	if len(peer.pending) >= 32 {
		peer.mu.Unlock()
		return nil, nil, errors.New("native Browser relay is busy")
	}
	peer.pending[id] = pending
	peer.mu.Unlock()
	frame.ID, frame.Scope = id, &peer.scope
	release := func() {
		peer.mu.Lock()
		current := peer.pending[id] == pending
		delete(peer.pending, id)
		peer.mu.Unlock()
		pending.end(context.Canceled)
		if current && peer.ctx.Err() == nil {
			_ = peer.send(nativeBrowserFrame{Type: "relay-cancel", ID: id})
		}
	}
	if err := peer.sendContext(ctx, frame); err != nil {
		release()
		return nil, nil, err
	}
	return pending, release, nil
}

func enqueueBounded[T any](p *nativeBrowserPending, ch chan T, item T, size int, label string) {
	if p.bytes += size; p.bytes > protocol.MaxResponseBytes {
		p.end(errors.New(label + " exceeds its bound"))
		return
	}
	select {
	case ch <- item:
	case <-p.done:
	default:
		p.end(errors.New(label + " consumer is too slow"))
	}
}

func (peer *nativeBrowserPeer) receive(frame nativeBrowserFrame) error {
	peer.mu.Lock()
	p := peer.pending[frame.ID]
	peer.mu.Unlock()
	if p == nil {
		return nil
	}
	switch frame.Type {
	case "app-head", "app-socket-ready":
		if p.head {
			return errors.New("native Browser relay response was repeated")
		}
		p.head = true
		p.first <- frame
	case "app-data":
		if !p.head || p.kind != "app-request" || len(frame.RawData) == 0 || len(frame.RawData) > 64<<10 {
			return errors.New("native Browser App response frame is invalid")
		}
		enqueueBounded(p, p.data, frame.RawData, len(frame.RawData), "native Browser App response")
	case "app-end", "app-socket-close":
		if (frame.Type == "app-end" && p.kind != "app-request") || (frame.Type == "app-socket-close" && p.kind != "app-socket-open") {
			return errors.New("native Browser relay response kind changed")
		}
		p.end(nil)
	case "app-socket-message":
		if p.kind != "app-socket-open" || !p.head || frame.RawData == nil || len(frame.RawData) > 64<<10 ||
			(frame.MessageType != websocket.TextMessage && frame.MessageType != websocket.BinaryMessage) {
			return errors.New("native Browser App WebSocket frame is invalid")
		}
		enqueueBounded(p, p.socket, nativeBrowserFrame{MessageType: frame.MessageType, RawData: frame.RawData}, len(frame.RawData), "native Browser App WebSocket output")
	case "relay-error":
		p.end(errors.New("native Browser relay operation was not confirmed"))
	default:
		return errors.New("unsupported native Browser relay response")
	}
	return nil
}

type nativeBrowserResponseBody struct {
	pending   *nativeBrowserPending
	release   func()
	ctx, peer context.Context
	buffer    bytes.Reader
}

func (body *nativeBrowserResponseBody) Read(data []byte) (int, error) {
	for {
		if body.ctx.Err() != nil {
			return 0, body.ctx.Err()
		}
		if body.peer.Err() != nil {
			return 0, errors.New("native Browser App stream ended")
		}
		if body.buffer.Len() != 0 {
			return body.buffer.Read(data)
		}
		next, ok, err := popPending(body.ctx, body.peer, body.pending, body.pending.data)
		if !ok {
			return 0, err
		}
		body.buffer.Reset(next)
	}
}
func (body *nativeBrowserResponseBody) Close() error { body.release(); return nil }

func (peer *nativeBrowserPeer) close() {
	peer.cancel()
	peer.connection.Close()
	peer.mu.Lock()
	defer peer.mu.Unlock()
	for _, p := range peer.pending {
		p.end(errors.New("native Browser control connection ended"))
	}
	peer.pending = map[string]*nativeBrowserPending{}
}

func RunNativeBrowserGateway(ctx context.Context) error {
	text := os.Getenv("KABIRO_NATIVE_BROWSER_BOOTSTRAP")
	_ = os.Unsetenv("KABIRO_NATIVE_BROWSER_BOOTSTRAP")
	if os.Getpid() != 1 || os.Geteuid() != 0 || os.Getegid() != 0 || len(text) > 32<<10 {
		return errors.New("native Browser gateway requires its fixed root Actor entry")
	}
	bootstrap, err := protocol.DecodeStrictJSON[nativeBrowserBootstrap](strings.NewReader(text))
	if err != nil || bootstrap.validate() != nil {
		return errors.New("invalid native Browser bootstrap")
	}
	identity, err := os.ReadFile("/run/ate/identity/uid")
	uid := strings.TrimSpace(string(identity))
	if err != nil || !protocol.UUIDPattern.MatchString(uid) {
		return errors.New("native Browser Actor identity is unavailable")
	}
	handler := &nativeBrowserGateway{ctx: ctx, bootstrap: bootstrap, uid: uid}
	server := &http.Server{Addr: ":80", Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	finished := make(chan error, 1)
	go func() { finished <- server.ListenAndServe() }()
	select {
	case err := <-finished:
		return err
	case <-ctx.Done():
		handler.mu.Lock()
		handler.closing = true
		handler.mu.Unlock()
		server.Close()
		err := <-finished
		_ = err
		handler.handlers.Wait()
		return nil
	}
}

type nativeBrowserGateway struct {
	ctx       context.Context
	bootstrap nativeBrowserBootstrap
	uid       string
	connected atomic.Bool
	handlers  sync.WaitGroup
	mu        sync.Mutex
	closing   bool
	worker    *nativeBrowserWorker
}

func (g *nativeBrowserGateway) setWorker(w *nativeBrowserWorker) {
	g.mu.Lock()
	g.worker = w
	g.mu.Unlock()
}

func (g *nativeBrowserGateway) admitAuth(r *http.Request) bool {
	return r.URL.RawQuery == "" && r.Header.Get("Origin") == "" &&
		len(r.Header.Values("Authorization")) == 1 && subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+g.bootstrap.Token)) == 1 &&
		len(r.Header.Values("X-Kabiro-Actor-UID")) == 1 && r.Header.Get("X-Kabiro-Actor-UID") == g.uid &&
		len(r.Header.Values("X-Kabiro-Browser-Session")) == 1 && r.Header.Get("X-Kabiro-Browser-Session") == g.bootstrap.Scope.SessionID
}

func (g *nativeBrowserGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	if g.closing {
		g.mu.Unlock()
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	g.handlers.Add(1)
	g.mu.Unlock()
	defer g.handlers.Done()

	if r.Method == http.MethodGet && r.URL.Path == "/readyz" && r.URL.RawQuery == "" {
		w.WriteHeader(http.StatusOK)
		return
	}
	if (r.Method == http.MethodPost && r.URL.Path == nativeBrowserOperationPath) || (r.Method == http.MethodGet && r.URL.Path == nativeBrowserRecordingPath) {
		if !g.admitAuth(r) {
			http.Error(w, "native Browser scope is not admitted", http.StatusForbidden)
			return
		}
		g.mu.Lock()
		worker := g.worker
		g.mu.Unlock()
		if worker == nil {
			http.Error(w, "native Browser session is not connected", http.StatusConflict)
			return
		}
		if r.URL.Path == nativeBrowserRecordingPath {
			worker.serveRecording(w, r)
			return
		}
		op, err := protocol.DecodeStrictJSON[protocol.Message](io.LimitReader(r.Body, nativeBrowserMaxOpBody))
		if err != nil || !protocol.UUIDPattern.MatchString(op.OperationID) {
			http.Error(w, "native Browser operation request is invalid", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(worker.handle(r.Context(), op))
		return
	}
	protos := websocket.Subprotocols(r)
	if r.Method != http.MethodGet || r.URL.Path != nativeBrowserPath || !g.admitAuth(r) || len(protos) != 1 || protos[0] != nativeBrowserProtocol {
		http.Error(w, "native Browser scope is not admitted", http.StatusForbidden)
		return
	}
	if !g.connected.CompareAndSwap(false, true) {
		http.Error(w, "native Browser requires original owned cleanup", http.StatusConflict)
		return
	}
	conn, err := (&websocket.Upgrader{
		Subprotocols:      []string{nativeBrowserProtocol},
		EnableCompression: true,
	}).Upgrade(w, r, http.Header{"X-Kabiro-Actor-Uid": {g.uid}})
	if err != nil {
		g.connected.Store(false)
		return
	}
	live, cancel := context.WithCancel(g.ctx)
	defer cancel()
	peer, err := newNativeBrowserPeer(live, conn, g.bootstrap.Scope, g.bootstrap.Apps)
	if err != nil {
		conn.Close()
		return
	}
	worker := newNativeBrowserWorker(live, protocol.Assignment{RuntimeAttemptID: g.bootstrap.AttemptID, Generation: g.bootstrap.Generation, Channels: g.bootstrap.Apps}, g.bootstrap.Scope)
	worker.startProxy = func(ctx context.Context) (func(), error) {
		proxy, err := newBrowserAppProxy(ctx, g.bootstrap.Apps, peer)
		if err != nil {
			return nil, err
		}
		stop, err := serveNativeBrowserAppProxy(ctx, proxy)
		if err != nil {
			proxy.close()
			return nil, err
		}
		return func() { stop(); proxy.close() }, nil
	}
	g.setWorker(worker)
	defer func() { g.setWorker(nil); cancel(); peer.close(); _ = worker.close() }()
	if peer.send(nativeBrowserFrame{Type: "browser-connected", ActorUID: g.uid, SessionID: g.bootstrap.Scope.SessionID}) != nil {
		return
	}
	defer context.AfterFunc(live, func() { conn.Close() })()
	conn.SetReadLimit(nativeBrowserMaxFrame)
	for {
		frame, err := readNativeBrowserFrame(conn)
		if err != nil || peer.receive(frame) != nil {
			return
		}
	}
}

func serveNativeBrowserAppProxy(ctx context.Context, proxy *browserAppProxy) (func(), error) {
	listener, err := net.Listen("tcp", browserProxyAddr)
	if err != nil {
		return nil, errors.New("native Browser App proxy is unavailable")
	}
	server := &http.Server{Handler: proxy, ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	done := make(chan struct{})
	go func() { defer close(done); _ = server.Serve(listener) }()
	stop := sync.OnceFunc(func() { _ = server.Close(); <-done })
	cancelWatch := context.AfterFunc(ctx, stop)
	return func() { cancelWatch(); stop() }, nil
}
