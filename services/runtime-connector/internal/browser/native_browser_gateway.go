package browser

import (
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
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	nativeBrowserOperationPath = "/operation"
	nativeBrowserRecordingPath = "/recording"
	nativeBrowserMaxOpBody     = 32 << 10
)

type nativeBrowserBootstrap struct {
	Version     int                `json:"version"`
	AttemptID   string             `json:"runtimeAttemptId"`
	Generation  uint64             `json:"generation"`
	Scope       RuntimeRequest     `json:"scope"`
	Apps        []protocol.Channel `json:"apps"`
	Token       string             `json:"token"`
	AppProxyURL string             `json:"appProxyUrl"`
	KabiroCA    string             `json:"kabiroCA,omitempty"`
}

func (b nativeBrowserBootstrap) validate() error {
	if b.Version != 1 || !protocol.UUIDPattern.MatchString(b.AttemptID) || b.Generation == 0 ||
		!protocol.UUIDPattern.MatchString(b.Scope.SessionID) || !protocol.UUIDPattern.MatchString(b.Scope.TurnID) ||
		!browserOwnerPattern.MatchString(b.Scope.OwnerID) || !strings.HasPrefix(b.Scope.AgentSessionID, "ses") ||
		len(b.Scope.AgentSessionID) > 200 || !b.Scope.ExpiresAt.IsZero() || b.Scope.Call.Name != "" ||
		!browserOwnerPattern.MatchString(b.Token) {
		return errors.New("invalid native Browser bootstrap scope")
	}
	u, err := url.Parse(b.AppProxyURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("invalid native Browser App proxy URL")
	}
	_, err = validateBrowserChannels(b.Apps)
	return err
}

func RunNativeBrowserGateway(ctx context.Context) error {
	text := os.Getenv("KABIRO_NATIVE_BROWSER_BOOTSTRAP")
	_ = os.Unsetenv("KABIRO_NATIVE_BROWSER_BOOTSTRAP")
	if os.Getpid() != 1 || os.Geteuid() != 0 || os.Getegid() != 0 || len(text) > 64<<10 {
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
	handler, err := newNativeBrowserGateway(ctx, bootstrap, uid)
	if err != nil {
		return err
	}
	defer handler.close()
	server := &http.Server{Addr: ":80", Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	defer context.AfterFunc(ctx, func() { handler.mu.Lock(); handler.closing = true; handler.mu.Unlock(); _ = server.Close() })()
	if err = server.ListenAndServe(); ctx.Err() != nil {
		handler.handlers.Wait()
		return nil
	}
	return err
}

type nativeBrowserGateway struct {
	ctx       context.Context
	cancel    context.CancelFunc
	bootstrap nativeBrowserBootstrap
	uid       string
	handlers  sync.WaitGroup
	mu        sync.Mutex
	closing   bool
	worker    *nativeBrowserWorker
}

func newNativeBrowserGateway(ctx context.Context, bootstrap nativeBrowserBootstrap, uid string) (*nativeBrowserGateway, error) {
	upstream, err := newBrowserAppUpstream(bootstrap.AppProxyURL, bootstrap.Token, bootstrap.KabiroCA)
	if err != nil {
		return nil, err
	}
	live, cancel := context.WithCancel(ctx)
	worker := newNativeBrowserWorker(live, protocol.Assignment{
		RuntimeAttemptID: bootstrap.AttemptID, Generation: bootstrap.Generation, Channels: bootstrap.Apps,
	}, bootstrap.Scope)
	worker.startProxy = func(pCtx context.Context) (func(), error) {
		proxy, err := newBrowserAppProxy(pCtx, bootstrap.Apps, upstream)
		if err != nil {
			return nil, err
		}
		listener, err := net.Listen("tcp", browserProxyAddr)
		if err != nil {
			proxy.close()
			return nil, errors.New("native Browser App proxy is unavailable")
		}
		srv := &http.Server{Handler: proxy, ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
		done := make(chan struct{})
		go func() { defer close(done); _ = srv.Serve(listener) }()
		stop := sync.OnceFunc(func() { _ = srv.Close(); <-done; proxy.close() })
		cancelWatch := context.AfterFunc(pCtx, stop)
		return func() { cancelWatch(); stop() }, nil
	}
	return &nativeBrowserGateway{ctx: live, cancel: cancel, bootstrap: bootstrap, uid: uid, worker: worker}, nil
}

func (g *nativeBrowserGateway) close() {
	g.cancel()
	if g.worker != nil {
		_ = g.worker.close()
	}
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
	if !g.admitAuth(r) {
		http.Error(w, "native Browser scope is not admitted", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path == nativeBrowserRecordingPath {
		g.worker.serveRecording(w, r)
		return
	}
	if r.Method != http.MethodPost || r.URL.Path != nativeBrowserOperationPath {
		http.Error(w, "native Browser scope is not admitted", http.StatusForbidden)
		return
	}
	op, err := protocol.DecodeStrictJSON[protocol.Message](io.LimitReader(r.Body, nativeBrowserMaxOpBody))
	if err != nil || !protocol.UUIDPattern.MatchString(op.OperationID) {
		http.Error(w, "native Browser operation request is invalid", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(g.worker.handle(r.Context(), op))
}
