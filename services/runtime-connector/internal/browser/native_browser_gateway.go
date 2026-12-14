package browser

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net"
	"net/http"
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
	if b.Version != 1 || !protocol.UUIDPattern.MatchString(b.AttemptID) ||
		b.Generation == 0 || !protocol.UUIDPattern.MatchString(b.Scope.SessionID) ||
		!protocol.UUIDPattern.MatchString(b.Scope.TurnID) ||
		!browserOwnerPattern.MatchString(b.Scope.OwnerID) ||
		!strings.HasPrefix(b.Scope.AgentSessionID, "ses") || len(b.Scope.AgentSessionID) > 200 ||
		!b.Scope.ExpiresAt.IsZero() || b.Scope.Call.Name != "" ||
		!browserOwnerPattern.MatchString(b.Token) {
		return errors.New("invalid native Browser bootstrap scope")
	}
	_, err := browserWorkerArguments(b.Apps)
	return err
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
		}
		if err := protectNativeBrowserDirectory(path); err != nil {
			return err
		}
	}
	handler := newNativeBrowserGateway(ctx, bootstrap, uid)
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
}

func newNativeBrowserGateway(ctx context.Context, bootstrap nativeBrowserBootstrap, uid string) *nativeBrowserGateway {
	return &nativeBrowserGateway{ctx: ctx, bootstrap: bootstrap, uid: uid}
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
	}
	authorization, expected, protocols := request.Header.Get("Authorization"), "Bearer "+gateway.bootstrap.Token, websocket.Subprotocols(request)
	if request.Method != http.MethodGet || request.URL.Path != nativeBrowserPath || request.URL.RawQuery != "" ||
		request.Header.Get("Origin") != "" || len(request.Header.Values("Authorization")) != 1 ||
		len(authorization) != len(expected) || subtle.ConstantTimeCompare([]byte(authorization), []byte(expected)) != 1 ||
		len(request.Header.Values("X-Kabiro-Actor-UID")) != 1 || request.Header.Get("X-Kabiro-Actor-UID") != gateway.uid ||
		len(request.Header.Values("X-Kabiro-Browser-Session")) != 1 || request.Header.Get("X-Kabiro-Browser-Session") != gateway.bootstrap.Scope.SessionID ||
		len(protocols) != 1 || protocols[0] != nativeBrowserProtocol {
		http.Error(writer, "native Browser scope is not admitted", http.StatusForbidden)
		return
	}
	if !gateway.connected.CompareAndSwap(false, true) {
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
	worker := newNativeBrowserWorker(live, protocol.Assignment{
		RuntimeAttemptID: gateway.bootstrap.AttemptID, Generation: gateway.bootstrap.Generation, Channels: gateway.bootstrap.Apps,
	}, gateway.bootstrap.Scope)
	worker.observe = peer.observation
	worker.startProxy = func(ctx context.Context) (func(), error) {
		proxy, err := newBrowserAppProxy(ctx, gateway.bootstrap.Apps, peer)
		if err != nil {
			return nil, err
		}
		worker.httpRead = func(ctx context.Context, app string, after uint64) (json.RawMessage, error) {
			if ctx.Err() != nil || proxy.authority.Err() != nil || after > maxBrowserObservationCursor {
				return nil, errBrowserAuthorityEnded
			}
			if route, ok := proxy.routes["http://"+app+".kabiro.invalid"]; !ok || route.app != app {
				return nil, errBrowserTargetDenied
			}
			page, _ := json.Marshal(proxy.observationPage(app, after))
			return json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": string(page)}}})
		}
		stop, err := serveNativeBrowserAppSocket(ctx, proxy)
		if err != nil {
			proxy.close()
			return nil, err
		}
		return func() { stop(); proxy.close() }, nil
	}
	defer func() { _ = worker.close(); peer.close() }()
	vnc := newVNCRelay(live, defaultVNCAddress, peer.send)
	if strings.HasPrefix(gateway.bootstrap.Scope.AgentSessionID, "ses_preview_") {
		vnc.onBeforeDial = worker.ensurePreviewDesktop
	}
	defer vnc.closeAll()
	if peer.send(nativeBrowserFrame{Type: "browser-connected", ActorUID: gateway.uid, SessionID: gateway.bootstrap.Scope.SessionID}) != nil {
		return
	}
	stop := context.AfterFunc(live, func() { connection.Close() })
	defer stop()
	connection.SetReadLimit(nativeBrowserMaxFrame)
	queue, done := make(chan protocol.Message, 8), make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-live.Done():
				return
			case op := <-queue:
				if live.Err() != nil {
					return
				}
				resp := worker.handle(live, op)
				if peer.send(nativeBrowserFrame{Type: "operation-response", Operation: &resp}) != nil {
					cancel()
					connection.Close()
					return
				}
			}
		}
	}()
	defer func() { cancel(); peer.close(); worker.cancel(); <-done }()
	sendOpError := func(op *protocol.Message, msg string) {
		resp := protocol.Message{Type: "operation-response", OperationID: op.OperationID, Action: op.Action, Error: msg}
		_ = peer.send(nativeBrowserFrame{Type: "operation-response", Operation: &resp})
	}
	seen := make(map[string]bool)
	for {
		kind, data, err := connection.ReadMessage()
		if err != nil {
			return
		}
		frame, err := protocol.DecodeStrictJSON[nativeBrowserFrame](bytes.NewReader(data))
		if kind != websocket.TextMessage || err != nil {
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
			scope, scopeErr := decodeBrowserRuntimeRequest(*op, worker.assignment)
			if scopeErr != nil || !sameBrowserScope(scope, gateway.bootstrap.Scope) {
				sendOpError(op, "browser operation does not match its admitted execution scope")
				continue
			}
			if op.Action == "browser-renew" {
				resp := worker.handle(live, *op)
				if peer.send(nativeBrowserFrame{Type: "operation-response", Operation: &resp}) != nil {
					return
				}
				continue
			}
			if op.Action == "browser-close" {
				worker.cancel()
			}
			if seen[op.OperationID] || len(seen) >= 16384 {
				sendOpError(op, "browser operation was already dispatched or its scope ended")
				continue
			}
			seen[op.OperationID] = true
			select {
			case queue <- *op:
			default:
				sendOpError(op, "browser operation queue is full")
			}
		default:
			if peer.receive(frame) != nil {
				return
			}
		}
	}
}

func serveNativeBrowserAppSocket(ctx context.Context, proxy *browserAppProxy) (func(), error) {
	listener, err := net.Listen("unix", browserSocketPath)
	if err != nil {
		return nil, errors.New("native Browser App socket is unavailable")
	}
	if os.Chmod(browserSocketPath, 0600) != nil || os.Chown(browserSocketPath, 1000, 1000) != nil {
		listener.Close()
		os.Remove(browserSocketPath)
		return nil, errors.New("native Browser App socket owner is unavailable")
	}
	server := &http.Server{Handler: proxy, ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	done := make(chan struct{})
	go func() { defer close(done); _ = server.Serve(listener) }()
	var once sync.Once
	stop := func() { once.Do(func() { server.Close(); <-done; os.Remove(browserSocketPath) }) }
	go func() { <-ctx.Done(); stop() }()
	return stop, nil
}
