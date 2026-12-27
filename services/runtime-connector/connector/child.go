package connector

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/terminal"
)

const (
	actorReadHeaderTimeout = 5 * time.Second
	actorWSWriteTimeout    = 10 * time.Second
	actorMaxOperationBytes = 4 << 20
	actorMaxSSHMessage     = 1 << 20
	actorMaxWSMessage      = 12 << 20
	actorMaxHeaderBytes    = 64 << 10
)

var (
	localTransport    = &http.Transport{DialContext: (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext, MaxIdleConns: 64, IdleConnTimeout: 60 * time.Second}
	localHealthClient = &http.Client{Timeout: 2 * time.Second, Transport: localTransport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
)

type actorServer struct {
	ctx        context.Context
	assignment protocol.Assignment
	token      string
	procs      *processes.Manager
	terminals  *terminal.Manager
	languages  *language.Manager
	ready      atomic.Bool
	readyPhase atomic.Value
	readyErr   atomic.Value
	gitWriteMu sync.Mutex
	lazyMu     sync.Mutex
	lazyFlight map[string]chan struct{}
	lazyReady  map[string]bool
	sshExecSem chan struct{}
	sshTCPSem  chan struct{}
	sshActive  atomic.Int32
	termMu     sync.Mutex
	subMu      sync.Mutex
	subs       map[chan protocol.Message]struct{}
}

func NewActorHandler(ctx context.Context, a protocol.Assignment, token string) (http.Handler, func()) {
	s := newActorServer(ctx, a, token)
	s.setPhase("ready", "")
	return s, s.close
}

func newActorServer(ctx context.Context, a protocol.Assignment, token string) *actorServer {
	s := &actorServer{
		ctx: ctx, assignment: a, token: token,
		lazyFlight: map[string]chan struct{}{}, lazyReady: map[string]bool{},
		sshExecSem: make(chan struct{}, 8), sshTCPSem: make(chan struct{}, 64),
		subs: map[chan protocol.Message]struct{}{},
	}
	s.readyPhase.Store("starting")
	s.readyErr.Store("")
	s.procs = processes.NewManager(ctx, a)
	s.procs.Connect(s.broadcast)
	if ch, ok := a.Channel("ide"); ok && ch.Kind == "ide" {
		s.terminals = terminal.NewManager(ctx, a, func(protocol.Message) { s.publishTerminalState(0) })
		s.languages = language.NewManager(ctx, a)
	}
	return s
}

func (s *actorServer) terminalObservation() (protocol.Message, bool) {
	sshCount := int(s.sshActive.Load())
	if s.terminals == nil && sshCount == 0 {
		return protocol.Message{}, false
	}
	zero := 0
	msg := protocol.Message{Type: "terminal-state", TerminalCount: &zero, TerminalBusy: &zero}
	if s.terminals != nil {
		msg = s.terminals.Observation()
	}
	if sshCount > 0 {
		c, b := sshCount, sshCount
		if msg.TerminalCount != nil {
			c += *msg.TerminalCount
		}
		if msg.TerminalBusy != nil {
			b += *msg.TerminalBusy
		}
		msg.TerminalCount, msg.TerminalBusy = &c, &b
	}
	return msg, true
}

func (s *actorServer) publishTerminalState(sshDelta int32) {
	s.termMu.Lock()
	defer s.termMu.Unlock()
	if sshDelta != 0 {
		s.sshActive.Add(sshDelta)
	}
	if msg, ok := s.terminalObservation(); ok {
		s.broadcast(msg)
	}
}

func (s *actorServer) broadcast(msg protocol.Message) {
	if msg.Type == "process-state" && msg.Process != "" && msg.ProcessState != "running" {
		s.lazyMu.Lock()
		delete(s.lazyReady, msg.Process)
		s.lazyMu.Unlock()
	}
	isOutput := msg.Type == "process-output"
	s.subMu.Lock()
	for ch := range s.subs {
		select {
		case ch <- msg:
		default:
			if !isOutput {
				select {
				case <-ch:
				default:
				}
				select {
				case ch <- msg:
				default:
				}
			}
		}
	}
	s.subMu.Unlock()
}

func (s *actorServer) setPhase(phase, errText string) {
	s.readyPhase.Store(phase)
	s.readyErr.Store(errText)
	if phase == "ready" || phase == "source-ready" {
		s.ready.Store(true)
	}
	s.broadcast(protocol.Message{Type: "status", Phase: phase, Error: errText})
}

func (s *actorServer) close() {
	s.procs.Connect(nil)
	s.procs.StopAll()
	if s.terminals != nil {
		s.terminals.CloseAll()
	}
	if s.languages != nil {
		s.languages.CloseAll()
	}
}

func hasUnsafePath(p string) bool {
	return strings.ContainsAny(p, "\\\r\n\x00") || slices.Contains(strings.Split(p, "/"), "..")
}

func (s *actorServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/readyz" {
		if !s.ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 ||
		r.Header.Get("X-Kabiro-Attempt-ID") != s.assignment.RuntimeAttemptID {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if hasUnsafePath(r.URL.Path) || (r.URL.RawPath != "" && hasUnsafePath(r.URL.RawPath)) {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/events":
		s.serveEvents(w, r)
	case r.Method == http.MethodPost && r.URL.Path == "/operation":
		s.serveOperation(w, r)
	case strings.HasPrefix(r.URL.Path, "/source"):
		if h := s.assignment.NativeSource(); h != nil {
			http.StripPrefix("/source", h).ServeHTTP(w, r)
		} else {
			http.Error(w, "source channel unavailable", http.StatusNotFound)
		}
	case strings.HasPrefix(r.URL.Path, "/channel/"):
		s.serveChannel(w, r)
	case strings.HasPrefix(r.URL.Path, "/ws/terminal/"):
		if s.terminals == nil {
			http.Error(w, "terminal unavailable", http.StatusForbidden)
			return
		}
		s.terminals.ServeWebSocket(w, r, strings.TrimPrefix(r.URL.Path, "/ws/terminal/"))
	case strings.HasPrefix(r.URL.Path, "/ws/language/"):
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/ws/language/"), "/")
		if s.languages == nil {
			http.Error(w, "language tools unavailable", http.StatusForbidden)
			return
		}
		if len(parts) != 2 {
			http.Error(w, "invalid language path", http.StatusBadRequest)
			return
		}
		s.languages.ServeWebSocket(w, r, parts[0], parts[1])
	case r.URL.Path == "/ws/ssh/exec":
		s.serveSSHExec(w, r)
	case r.URL.Path == "/ws/ssh/tcp":
		s.serveSSHTCP(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (s *actorServer) serveEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	writeSSE := func(msg protocol.Message) error {
		b, err := json.Marshal(msg)
		if err == nil {
			_, err = fmt.Fprintf(w, "data: %s\n\n", b)
		}
		if err == nil {
			flusher.Flush()
		}
		return err
	}

	ch := make(chan protocol.Message, 512)
	procMsgs := s.procs.Snapshot(func() { s.subMu.Lock(); s.subs[ch] = struct{}{}; s.subMu.Unlock() })
	defer func() { s.subMu.Lock(); delete(s.subs, ch); s.subMu.Unlock() }()

	initMsgs := []protocol.Message{{Type: "hello", AttemptID: s.assignment.RuntimeAttemptID, Generation: s.assignment.Generation, Channels: s.assignment.Channels}}
	if phase, _ := s.readyPhase.Load().(string); phase != "" && phase != "starting" {
		errText, _ := s.readyErr.Load().(string)
		initMsgs = append(initMsgs, protocol.Message{Type: "status", Phase: phase, Error: errText})
	}
	initMsgs = append(initMsgs, procMsgs...)
	if msg, ok := s.terminalObservation(); ok {
		initMsgs = append(initMsgs, msg)
	}
	for _, m := range initMsgs {
		if writeSSE(m) != nil {
			return
		}
	}

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.ctx.Done():
			return
		case msg := <-ch:
			if writeSSE(msg) != nil {
				return
			}
		case <-ticker.C:
			if msg, ok := s.terminalObservation(); ok {
				_ = writeSSE(msg)
			}
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (s *actorServer) authorizeAgentHeader(h http.Header) {
	if proc, ok := s.assignment.Process("agent"); ok && proc.Env["OPENCODE_PASSWORD"] != "" {
		h.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("opencode:"+proc.Env["OPENCODE_PASSWORD"])))
	}
}

func (s *actorServer) applyChannelAuth(dst http.Header, ch protocol.Channel, appAuth string) {
	if ch.Name == "agent" {
		s.authorizeAgentHeader(dst)
	} else if ch.Kind == "app" && appAuth != "" && !strings.ContainsAny(appAuth, "\r\n\x00") {
		dst.Set("Authorization", appAuth)
	}
}

func (s *actorServer) ensureLazyChannel(ctx context.Context, ch protocol.Channel) error {
	if ch.Name != "agent" && !slices.ContainsFunc(s.assignment.Processes, func(p protocol.Process) bool { return p.Name == ch.Name && !p.ShouldAutoStart() }) {
		return nil
	}
	s.lazyMu.Lock()
	if s.lazyReady[ch.Name] {
		s.lazyMu.Unlock()
		return nil
	}
	if wait := s.lazyFlight[ch.Name]; wait != nil {
		s.lazyMu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return ctx.Err()
		}
		s.lazyMu.Lock()
		ready := s.lazyReady[ch.Name]
		s.lazyMu.Unlock()
		if ready {
			return nil
		}
		return s.probeChannelReady(ctx, ch, 2*time.Second)
	}
	done := make(chan struct{})
	s.lazyFlight[ch.Name] = done
	s.lazyMu.Unlock()
	var probeErr error
	defer func() {
		s.lazyMu.Lock()
		if probeErr == nil {
			s.lazyReady[ch.Name] = true
		}
		delete(s.lazyFlight, ch.Name)
		close(done)
		s.lazyMu.Unlock()
	}()
	if probeErr = s.procs.EnsureRunning(ch.Name); probeErr != nil {
		return probeErr
	}
	probeErr = s.probeChannelReady(ctx, ch, 45*time.Second)
	return probeErr
}

func (s *actorServer) serveChannel(w http.ResponseWriter, r *http.Request) {
	name, subPath, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/channel/"), "/")
	ch, ok := s.assignment.Channel(name)
	if !ok || ch.Target == "" {
		http.Error(w, "unknown channel", http.StatusNotFound)
		return
	}
	if err := s.ensureLazyChannel(r.Context(), ch); err != nil {
		http.Error(w, "channel not ready", http.StatusBadGateway)
		return
	}
	target, err := url.Parse(ch.Target)
	if err != nil {
		http.Error(w, "invalid channel target", http.StatusBadGateway)
		return
	}
	targetPath, appAuth := "/"+subPath, r.Header.Get("X-Kabiro-App-Authorization")
	if websocket.IsWebSocketUpgrade(r) {
		s.proxyChannelWS(w, r, ch, target, targetPath, appAuth)
		return
	}
	fwdHost, fwdProto, fwdPrefix := r.Header.Get("X-Forwarded-Host"), r.Header.Get("X-Forwarded-Proto"), r.Header.Get("X-Forwarded-Prefix")
	(&httputil.ReverseProxy{
		Transport:     localTransport,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme, pr.Out.URL.Host, pr.Out.URL.Path, pr.Out.URL.RawPath, pr.Out.URL.RawQuery = target.Scheme, target.Host, targetPath, "", r.URL.RawQuery
			pr.Out.Host = target.Host
			if fwdHost != "" && !strings.ContainsAny(fwdHost, " \t\r\n/\\@") {
				pr.Out.Host = fwdHost
				pr.Out.Header.Set("X-Forwarded-Host", fwdHost)
			}
			if fwdProto == "http" || fwdProto == "https" {
				pr.Out.Header.Set("X-Forwarded-Proto", fwdProto)
			}
			if fwdPrefix != "" && !strings.ContainsAny(fwdPrefix, "\r\n\x00") {
				pr.Out.Header.Set("X-Forwarded-Prefix", fwdPrefix)
			}
			pr.Out.Header.Del("Authorization")
			for k := range pr.Out.Header {
				if lk := strings.ToLower(k); strings.HasPrefix(lk, "ate-") || strings.HasPrefix(lk, "x-kabiro-") {
					pr.Out.Header.Del(k)
				}
			}
			s.applyChannelAuth(pr.Out.Header, ch, appAuth)
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(rw, "channel unavailable", http.StatusBadGateway)
		},
	}).ServeHTTP(w, r)
}

func (s *actorServer) proxyChannelWS(w http.ResponseWriter, r *http.Request, ch protocol.Channel, target *url.URL, targetPath, appAuth string) {
	u := *target
	u.Scheme, u.Path, u.RawQuery = strings.Replace(u.Scheme, "http", "ws", 1), targetPath, r.URL.RawQuery
	headers := http.Header{}
	for _, k := range []string{"Cookie", "Origin", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Prefix"} {
		if v := r.Header.Get(k); v != "" {
			headers.Set(k, v)
		}
	}
	s.applyChannelAuth(headers, ch, appAuth)
	if protos := websocket.Subprotocols(r); len(protos) > 0 {
		headers.Set("Sec-WebSocket-Protocol", strings.Join(protos, ", "))
	}
	upConn, resp, err := (&websocket.Dialer{HandshakeTimeout: 10 * time.Second, EnableCompression: true}).DialContext(r.Context(), u.String(), headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		http.Error(w, "channel websocket unavailable", http.StatusBadGateway)
		return
	}
	defer upConn.Close()
	_ = upConn.SetCompressionLevel(flate.BestSpeed)
	up := protocol.WSUpgrader
	if sp := upConn.Subprotocol(); sp != "" {
		up.Subprotocols = []string{sp}
	}
	downConn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer downConn.Close()
	_ = downConn.SetCompressionLevel(flate.BestSpeed)
	upConn.SetReadLimit(actorMaxWSMessage)
	downConn.SetReadLimit(actorMaxWSMessage)
	protocol.PipeWS(downConn, upConn, actorWSWriteTimeout)
}

func (s *actorServer) serveOperation(w http.ResponseWriter, r *http.Request) {
	msg, err := protocol.DecodeStrictJSON[protocol.Message](io.LimitReader(r.Body, actorMaxOperationBytes))
	if err != nil {
		http.Error(w, "invalid operation payload", http.StatusBadRequest)
		return
	}
	var resp protocol.Message
	switch msg.Action {
	case "workspace-git", "skills-install", "git-prepare-commit", "git-prepare-integration", "git-push", "browser-inspection":
		if !isReadOnlySourceOperation(msg) {
			s.gitWriteMu.Lock()
			defer s.gitWriteMu.Unlock()
		}
		resp = handleSourceOperation(r.Context(), s.assignment, msg)
	case "process-start", "process-stop", "process-restart":
		resp = protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: protocol.ErrorText(s.procs.Action(msg.Process, msg.Action))}
	case "terminal-close":
		errText := "terminal unavailable"
		if s.terminals != nil {
			errText = protocol.ErrorText(s.terminals.Close(msg.TerminalID))
		}
		resp = protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: errText}
	default:
		resp = protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: "unsupported operation"}
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if len(encoded) >= 1024 && strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip") {
		if gz, gErr := gzip.NewWriterLevel(w, gzip.BestSpeed); gErr == nil {
			w.Header().Set("Vary", "Accept-Encoding")
			w.Header().Set("Content-Encoding", "gzip")
			_, _ = gz.Write(encoded)
			_ = gz.Close()
			return
		}
	}
	_, _ = w.Write(encoded)
}

func (s *actorServer) probeChannelReady(ctx context.Context, ch protocol.Channel, timeout time.Duration) error {
	u, err := url.Parse(ch.Target)
	if err != nil || u.Host == "" {
		return errors.New("invalid target")
	}
	for deadline := time.Now().Add(timeout); time.Now().Before(deadline); {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if ch.HealthPath != "" {
			hp := *u
			hp.Path = ch.HealthPath
			if req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, hp.String(), nil); rErr == nil {
				if ch.Name == "agent" || ch.Kind == "agent" {
					s.authorizeAgentHeader(req.Header)
				}
				if resp, dErr := localHealthClient.Do(req); dErr == nil {
					_ = resp.Body.Close()
					if resp.StatusCode >= 200 && resp.StatusCode < 400 {
						return nil
					}
				}
			}
		} else if c, dErr := net.DialTimeout("tcp", u.Host, 200*time.Millisecond); dErr == nil {
			_ = c.Close()
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}
	return errors.New("channel target did not become ready")
}

func notifyKabiroReady(ctx context.Context, controlURL, token, attemptID, actorUID, listenURL string) {
	u, err := controlHTTPOrigin(controlURL)
	if controlURL == "" || err != nil {
		return
	}
	u.Path = "/internal/runtime-ready"
	var tlsCfg *tls.Config
	if caFile := os.Getenv("KABIRO_CONNECTOR_CA_FILE"); caFile != "" {
		if pemBytes, rErr := os.ReadFile(caFile); rErr == nil {
			if pool := x509.NewCertPool(); pool.AppendCertsFromPEM(pemBytes) {
				tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
			}
		}
	}
	tr := &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: tlsCfg}
	defer tr.CloseIdleConnections()
	client := &http.Client{Timeout: 10 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	payload, _ := json.Marshal(map[string]string{"runtimeAttemptId": attemptID, "actorUid": actorUID, "listenUrl": listenURL})
	for attempt := range 12 {
		if ctx.Err() != nil {
			return
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		if resp, err := client.Do(req); err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(min(time.Duration(100<<min(attempt, 5))*time.Millisecond, 3*time.Second)):
		}
	}
}

type swappableHandler struct{ target atomic.Pointer[http.Handler] }

func (s *swappableHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h := s.target.Load(); h != nil {
		(*h).ServeHTTP(w, r)
		return
	}
	w.WriteHeader(http.StatusServiceUnavailable)
}

func runConnector(ctx context.Context, a protocol.Assignment, token string, listener net.Listener, swap *swappableHandler, listenURL string, preparation *nativeProjectPreparation) error {
	if err := a.Validate(); err != nil {
		return err
	}
	srv := newActorServer(ctx, a, token)
	defer srv.close()
	if a.NativeSource() != nil {
		srv.setPhase("source-ready", "")
	}
	errCh := make(chan error, 1)
	if swap != nil {
		var h http.Handler = srv
		swap.target.Store(&h)
	} else {
		httpSrv := &http.Server{Handler: srv, ReadHeaderTimeout: actorReadHeaderTimeout, IdleTimeout: 60 * time.Second, MaxHeaderBytes: actorMaxHeaderBytes}
		go func() { errCh <- httpSrv.Serve(listener) }()
		defer context.AfterFunc(ctx, func() { _ = httpSrv.Close() })()
	}

	notify := func() {
		go notifyKabiroReady(ctx, a.ControlURL, token, a.RuntimeAttemptID, a.NativeActorUID(), listenURL)
	}
	if a.NativeSource() != nil {
		notify()
	}
	for _, step := range []func() error{
		func() error { return runPreparation(ctx, a, preparation) },
		srv.procs.StartAll,
		func() error { return srv.waitChannelsReady(ctx) },
	} {
		if err := step(); err != nil {
			srv.setPhase("failed", err.Error())
			return err
		}
	}
	srv.procs.Supervise()
	srv.setPhase("ready", "")
	notify()

	select {
	case <-ctx.Done():
		return nil
	case err := <-srv.procs.Fatal():
		if err != nil {
			srv.setPhase("failed", err.Error())
		}
		return err
	case err := <-errCh:
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
}

func (s *actorServer) waitChannelsReady(ctx context.Context) error {
	a, procs := s.assignment, s.procs
	if slices.ContainsFunc(a.Channels, func(c protocol.Channel) bool { return c.Kind == "ide" }) {
		return nil
	}
	for deadline := time.Now().Add(180 * time.Second); ; {
		if err := procs.StartupFailure(a); err != nil {
			return err
		}
		allReady := true
		for _, ch := range a.Channels {
			if ch.Target == "" || ch.Kind == "agent" || slices.ContainsFunc(a.Processes, func(p protocol.Process) bool { return p.Name == ch.Name && !p.ShouldAutoStart() }) {
				continue
			}
			if s.probeChannelReady(ctx, ch, 250*time.Millisecond) != nil {
				allReady = false
				break
			}
		}
		if allReady {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("assigned runtime channels did not become ready")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}
}
