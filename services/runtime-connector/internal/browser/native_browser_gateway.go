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
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	nativeBrowserPath     = "/internal/kabiro-browser"
	nativeBrowserProtocol = "kabiro-native-browser-v1"
	nativeBrowserMaxFrame = 4 << 20
)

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
	_, err := browserWorkerArguments(b.Apps)
	return err
}
type nativeBrowserFrame struct {
	Type        string             `json:"type"`
	ActorUID    string             `json:"actorUID,omitempty"`
	SessionID   string             `json:"sessionID,omitempty"`
	ID          string             `json:"id,omitempty"`
	Operation   *protocol.Message  `json:"operation,omitempty"`
	Scope       *RuntimeRequest    `json:"scope,omitempty"`
	App         string             `json:"app,omitempty"`
	Method      string             `json:"method,omitempty"`
	Path        string             `json:"path,omitempty"`
	Headers     http.Header        `json:"headers,omitempty"`
	Status      int                `json:"status,omitempty"`
	Data        string             `json:"data,omitempty"`
	RawData     []byte             `json:"-"`
	MessageType int                `json:"messageType,omitempty"`
	Protocol    string             `json:"protocol,omitempty"`
	Error       string             `json:"error,omitempty"`
	Context     *InspectionContext `json:"context,omitempty"`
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
type nativeBrowserPeer struct {
	connection *websocket.Conn
	ctx        context.Context
	cancel     context.CancelFunc
	write, mu  sync.Mutex
	pending    map[string]*nativeBrowserPending
	scope      RuntimeRequest
	routes     map[string]string
}

func newNativeBrowserPeer(ctx context.Context, connection *websocket.Conn, scope RuntimeRequest, channels []protocol.Channel) (*nativeBrowserPeer, error) {
	live, cancel := context.WithCancel(ctx)
	peer := &nativeBrowserPeer{connection: connection, ctx: live, cancel: cancel, scope: scope, pending: make(map[string]*nativeBrowserPending), routes: make(map[string]string)}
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
	msgType, data, err := encodeNativeBrowserWireFrame(frame)
	if err != nil {
		return err
	} else if msgType == 0 {
		msgType = websocket.TextMessage
		data, err = json.Marshal(frame)
	}
	if err != nil || len(data) > nativeBrowserMaxFrame {
		return errors.New("native Browser frame exceeds its bound")
	}
	peer.write.Lock()
	defer peer.write.Unlock()
	if peer.ctx.Err() != nil || ctx.Err() != nil {
		return errors.New("native Browser control connection ended")
	} else if peer.connection.SetWriteDeadline(time.Now().Add(10*time.Second)) != nil || peer.connection.WriteMessage(msgType, data) != nil {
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

func (peer *nativeBrowserPeer) receive(frame nativeBrowserFrame) error {
	peer.mu.Lock()
	p := peer.pending[frame.ID]
	peer.mu.Unlock()
	if p == nil {
		return nil
	}
	switch frame.Type {
	case "app-head", "inspection-context", "app-socket-ready":
		if p.head {
			return errors.New("native Browser relay response was repeated")
		}
		p.head = true
		p.first <- frame
	case "app-data":
		data := frame.RawData
		if !p.head || p.kind != "app-request" || len(data) == 0 || len(data) > 64<<10 {
			return errors.New("native Browser App response frame is invalid")
		}
		if p.bytes += len(data); p.bytes > protocol.MaxResponseBytes {
			p.end(errors.New("native Browser App response exceeds its bound"))
		} else {
			select {
			case p.data <- data:
			case <-p.done:
			default:
				p.end(errors.New("native Browser App response consumer is too slow"))
			}
		}
	case "app-end", "app-socket-close":
		if (frame.Type == "app-end" && p.kind != "app-request") || (frame.Type == "app-socket-close" && p.kind != "app-socket-open") {
			return errors.New("native Browser relay response kind changed")
		}
		p.end(nil)
	case "app-socket-message":
		data := frame.RawData
		if p.kind != "app-socket-open" || !p.head || data == nil || len(data) > 64<<10 ||
			(frame.MessageType != websocket.TextMessage && frame.MessageType != websocket.BinaryMessage) {
			return errors.New("native Browser App WebSocket frame is invalid")
		}
		if p.bytes += len(data); p.bytes > protocol.MaxResponseBytes {
			p.end(errors.New("native Browser App WebSocket output exceeds its bound"))
		} else {
			select {
			case p.socket <- nativeBrowserFrame{MessageType: frame.MessageType, RawData: data}:
			case <-p.done:
			default:
				p.end(errors.New("native Browser App WebSocket consumer is too slow"))
			}
		}
	case "relay-error":
		p.end(errors.New("native Browser relay operation was not confirmed"))
	default:
		return errors.New("unsupported native Browser relay response")
	}
	return nil
}

func (peer *nativeBrowserPeer) observation(ctx context.Context, _ RuntimeRequest, app string) (*InspectionContext, error) {
	pending, release, err := peer.request(ctx, nativeBrowserFrame{Type: "inspection-request", App: app})
	if err != nil {
		return nil, err
	}
	defer release()
	if res := pending.waitFirst(ctx, peer.ctx); ctx.Err() == nil && peer.ctx.Err() == nil && res.Type == "inspection-context" && res.Context != nil {
		return res.Context, nil
	}
	return nil, errors.New("native Browser Source context is unavailable")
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
		} else if body.peer.Err() != nil {
			return 0, errors.New("native Browser App stream ended")
		} else if body.buffer.Len() != 0 {
			return body.buffer.Read(data)
		}
		select {
		case next := <-body.pending.data:
			body.buffer.Reset(next)
			continue
		default:
		}
		select {
		case next := <-body.pending.data:
			body.buffer.Reset(next)
		case <-body.pending.done:
			if err := body.pending.lastErr(); err != nil {
				return 0, err
			}
			select {
			case next := <-body.pending.data:
				body.buffer.Reset(next)
			default:
				return 0, io.EOF
			}
		case <-body.ctx.Done():
			return 0, body.ctx.Err()
		case <-body.peer.Done():
			return 0, errors.New("native Browser App stream ended")
		}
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
	peer.pending = make(map[string]*nativeBrowserPending)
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
	for _, path := range []string{"/kabiro", nativeBrowserDirectory, filepath.Join(nativeBrowserDirectory, "config")} {
		if os.MkdirAll(path, 0755) != nil {
			return errors.New("native Browser control storage is unavailable")
		} else if err := protectNativeBrowserDirectory(path); err != nil {
			return err
		}
	}
	handler := newNativeBrowserGateway(ctx, bootstrap, uid)
	if strings.HasPrefix(bootstrap.Scope.AgentSessionID, "ses_preview_") {
		handler.startPreviewWarmup()
	}
	defer handler.claimWorker(ctx, nil)
	server, finished := &http.Server{Addr: ":80", Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}, make(chan error, 1)
	go func() { finished <- server.ListenAndServe() }()
	select {
	case err := <-finished:
		return err
	case <-ctx.Done():
		handler.claimWorker(ctx, nil)
		server.Close()
		err := <-finished
		_ = err
		handler.handlers.Wait()
		return nil
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type nativeBrowserGateway struct {
	ctx        context.Context
	bootstrap  nativeBrowserBootstrap
	uid        string
	connected  atomic.Bool
	handlers   sync.WaitGroup
	mu         sync.Mutex
	closing    bool
	warmWorker *nativeBrowserWorker
	warmBind   func(*nativeBrowserPeer)
}

func newNativeBrowserGateway(ctx context.Context, bootstrap nativeBrowserBootstrap, uid string) *nativeBrowserGateway {
	return &nativeBrowserGateway{ctx: ctx, bootstrap: bootstrap, uid: uid}
}
func (gateway *nativeBrowserGateway) startPreviewWarmup() {
	ready := make(chan struct{})
	var once sync.Once
	var bound atomic.Pointer[nativeBrowserPeer]
	w := gateway.wireWorker(gateway.ctx, nil, roundTripFunc(func(r *http.Request) (*http.Response, error) {
		select {
		case <-ready:
			if p := bound.Load(); p != nil {
				return p.RoundTrip(r)
			}
			return nil, errors.New("native Browser relay is unavailable")
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	}))
	gateway.mu.Lock()
	gateway.warmWorker, gateway.warmBind = w, func(p *nativeBrowserPeer) {
		if p != nil {
			bound.Store(p)
		}
		once.Do(func() { close(ready) })
	}
	gateway.handlers.Add(1)
	gateway.mu.Unlock()
	go func() { defer gateway.handlers.Done(); _ = w.ensurePreviewDesktop(w.ctx) }()
}
func (gateway *nativeBrowserGateway) claimWorker(live context.Context, peer *nativeBrowserPeer) *nativeBrowserWorker {
	gateway.mu.Lock()
	gateway.closing = gateway.closing || peer == nil
	w, b := gateway.warmWorker, gateway.warmBind
	gateway.warmWorker, gateway.warmBind = nil, nil
	gateway.mu.Unlock()
	if w != nil && peer == nil {
		b(nil)
		_ = w.close()
		return nil
	} else if peer == nil {
		return nil
	} else if w != nil {
		w.mu.Lock()
		w.observe = peer.observation
		w.mu.Unlock()
		b(peer)
		return w
	}
	return gateway.wireWorker(live, peer, peer)
}
func (gateway *nativeBrowserGateway) admitUpgrade(r *http.Request) bool {
	auth, expected, protos := r.Header.Get("Authorization"), "Bearer "+gateway.bootstrap.Token, websocket.Subprotocols(r)
	return r.Method == http.MethodGet && r.URL.Path == nativeBrowserPath && r.URL.RawQuery == "" &&
		r.Header.Get("Origin") == "" && len(r.Header.Values("Authorization")) == 1 &&
		subtle.ConstantTimeCompare([]byte(auth), []byte(expected)) == 1 &&
		len(r.Header.Values("X-Kabiro-Actor-UID")) == 1 && r.Header.Get("X-Kabiro-Actor-UID") == gateway.uid &&
		len(r.Header.Values("X-Kabiro-Browser-Session")) == 1 && r.Header.Get("X-Kabiro-Browser-Session") == gateway.bootstrap.Scope.SessionID &&
		len(protos) == 1 && protos[0] == nativeBrowserProtocol
}
func (gateway *nativeBrowserGateway) wireWorker(live context.Context, peer *nativeBrowserPeer, transport http.RoundTripper) *nativeBrowserWorker {
	worker := newNativeBrowserWorker(live, protocol.Assignment{RuntimeAttemptID: gateway.bootstrap.AttemptID, Generation: gateway.bootstrap.Generation, Channels: gateway.bootstrap.Apps}, gateway.bootstrap.Scope)
	if peer != nil {
		worker.observe = peer.observation
	}
	worker.startProxy = func(ctx context.Context) (func(), error) {
		proxy, err := newBrowserAppProxy(ctx, gateway.bootstrap.Apps, transport)
		if err != nil {
			return nil, err
		}
		worker.httpRead = func(ctx context.Context, app string, after uint64) (json.RawMessage, error) {
			if ctx.Err() != nil || proxy.authority.Err() != nil || after > maxBrowserObservationCursor {
				return nil, errBrowserAuthorityEnded
			} else if route, ok := proxy.routes["http://"+app+".kabiro.invalid"]; !ok || route.app != app {
				return nil, errBrowserTargetDenied
			}
			page, _ := json.Marshal(proxy.observationPage(app, after))
			return json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": string(page)}}})
		}
		stop, err := serveNativeBrowserAppProxy(ctx, proxy)
		if err != nil {
			proxy.close()
			return nil, err
		}
		return func() { stop(); proxy.close() }, nil
	}
	return worker
}

func (gateway *nativeBrowserGateway) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	gateway.mu.Lock()
	if gateway.closing {
		gateway.mu.Unlock()
		writer.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	gateway.handlers.Add(1)
	gateway.mu.Unlock()
	defer gateway.handlers.Done()
	if request.Method == http.MethodGet && request.URL.Path == "/readyz" && request.URL.RawQuery == "" {
		writer.WriteHeader(http.StatusOK)
		return
	} else if !gateway.admitUpgrade(request) {
		http.Error(writer, "native Browser scope is not admitted", http.StatusForbidden)
		return
	} else if !gateway.connected.CompareAndSwap(false, true) {
		http.Error(writer, "native Browser requires original owned cleanup", http.StatusConflict)
		return
	}
	connection, err := (&websocket.Upgrader{Subprotocols: []string{nativeBrowserProtocol}}).Upgrade(writer, request, http.Header{"X-Kabiro-Actor-Uid": {gateway.uid}})
	if err != nil {
		gateway.connected.Store(false)
		return
	}
	live, cancel := context.WithCancel(gateway.ctx)
	defer cancel()
	peer, err := newNativeBrowserPeer(live, connection, gateway.bootstrap.Scope, gateway.bootstrap.Apps)
	if err != nil {
		connection.Close()
		return
	}
	worker := gateway.claimWorker(live, peer)
	vnc := newVNCRelay(live, defaultVNCAddress, peer.send)
	if strings.HasPrefix(gateway.bootstrap.Scope.AgentSessionID, "ses_preview_") {
		vnc.onBeforeDial = worker.ensurePreviewDesktop
	}
	defer func() { vnc.closeAll(); _ = worker.close(); peer.close() }()
	if peer.send(nativeBrowserFrame{Type: "browser-connected", ActorUID: gateway.uid, SessionID: gateway.bootstrap.Scope.SessionID}) != nil {
		return
	}
	defer context.AfterFunc(live, func() { connection.Close() })()
	connection.SetReadLimit(nativeBrowserMaxFrame)
	runOp := func(msg protocol.Message, s RuntimeRequest) bool {
		resp := worker.handleScoped(live, msg, s)
		if peer.send(nativeBrowserFrame{Type: "operation-response", Operation: &resp}) != nil {
			cancel()
			return false
		}
		return true
	}
	queue, done, chunkSem := make(chan func() bool, 8), make(chan struct{}), make(chan struct{}, 8)
	var chunkWG sync.WaitGroup
	go func() {
		defer close(done)
		for {
			select {
			case <-live.Done():
				return
			case fn := <-queue:
				if live.Err() != nil || !fn() {
					return
				}
			}
		}
	}()
	defer func() { cancel(); peer.close(); worker.cancel(); <-done; chunkWG.Wait() }()
	sendOpError := func(op *protocol.Message, msg string) {
		_ = peer.send(nativeBrowserFrame{Type: "operation-response", Operation: &protocol.Message{Type: "operation-response", OperationID: op.OperationID, Action: op.Action, Error: msg}})
	}
	seen := make(map[string]bool)
	for {
		frame, err := readNativeBrowserFrame(connection)
		if err != nil {
			return
		}
		switch frame.Type {
		case "vnc-open", "vnc-data", "vnc-close":
			if vnc.dispatch(frame) != nil {
				return
			}
		case "operation-request":
			op := frame.Operation
			if op == nil || !protocol.UUIDPattern.MatchString(op.OperationID) {
				return
			}
			scope, err := decodeBrowserRuntimeRequest(*op, worker.assignment, false)
			if err != nil {
				sendOpError(op, "browser operation does not match its admitted execution scope")
			} else {
				if op.Action == "browser-close" {
					worker.cancel()
				}
				if seen[op.OperationID] || len(seen) >= 16384 {
					sendOpError(op, "browser operation was already dispatched or its scope ended")
					continue
				}
				seen[op.OperationID] = true
				if op.Action == "browser-recording-chunk" {
					select {
					case chunkSem <- struct{}{}:
						chunkWG.Add(1)
						go func(m protocol.Message, s RuntimeRequest) { defer func() { <-chunkSem; chunkWG.Done() }(); runOp(m, s) }(*op, scope)
					default:
						sendOpError(op, "browser operation queue is full")
					}
				} else {
					select {
					case queue <- func() bool { return runOp(*op, scope) }:
					default:
						sendOpError(op, "browser operation queue is full")
					}
				}
			}
		default:
			if peer.receive(frame) != nil {
				return
			}
		}
	}
}

func serveNativeBrowserAppProxy(ctx context.Context, proxy *browserAppProxy) (func(), error) {
	listener, err := net.Listen("tcp", browserProxyAddr)
	if err != nil {
		return nil, errors.New("native Browser App proxy is unavailable")
	}
	server, done := &http.Server{Handler: proxy, ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}, make(chan struct{})
	go func() { defer close(done); _ = server.Serve(listener) }()
	var once sync.Once
	var cancelWatch func() bool
	stop := func() {
		once.Do(func() {
			if cancelWatch != nil {
				cancelWatch()
			}
			server.Close()
			<-done
		})
	}
	cancelWatch = context.AfterFunc(ctx, stop)
	return stop, nil
}
