package connector

import (
	"compress/flate"
	"compress/gzip"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/ports"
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
	localTransport = &http.Transport{DialContext: (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext, MaxIdleConns: 64, IdleConnTimeout: 60 * time.Second}
	adHocTransport = func() *http.Transport {
		transport := localTransport.Clone()
		transport.DialContext = dialAdHocChannel
		return transport
	}()
	localHealthClient = &http.Client{Timeout: 2 * time.Second, Transport: localTransport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
)

// IPv6-only loopback listeners use the same isolated app channel as IPv4 ones.
func dialAdHocChannel(ctx context.Context, network, address string) (net.Conn, error) {
	conn, firstErr := localTransport.DialContext(ctx, network, address)
	if firstErr == nil || ctx.Err() != nil {
		return conn, firstErr
	}
	host, port, err := net.SplitHostPort(address)
	if err != nil || host != "127.0.0.1" {
		return nil, firstErr
	}
	return localTransport.DialContext(ctx, network, net.JoinHostPort("::1", port))
}

type actorServer struct {
	ctx             context.Context
	assignment      protocol.Assignment
	token           string
	procs           *processes.Manager
	terminals       *terminal.Manager
	languages       *language.Manager
	source          atomic.Pointer[http.Handler]
	ready           atomic.Bool
	readyPhase      atomic.Value
	readyErr        atomic.Value
	gitWriteMu      sync.Mutex
	lazyMu          sync.Mutex
	lazyFlight      map[string]*lazyChannelFlight
	readyGen        map[string]<-chan struct{}
	sshExecSem      chan struct{}
	sshTCPSem       chan struct{}
	sshActive       atomic.Int32
	termMu          sync.Mutex
	subMu           sync.Mutex
	subs            map[chan protocol.Message]struct{}
	portMu          sync.Mutex
	dynamicChannels []protocol.Channel
	discoverPorts   func([]protocol.Channel) []int
}

type lazyChannelFlight struct {
	done chan struct{}
	err  error
}

func NewActorHandler(ctx context.Context, a protocol.Assignment, token string, source ...http.Handler) (http.Handler, func()) {
	s := newActorServer(ctx, a, token)
	if len(source) > 0 && source[0] != nil {
		s.setNativeSource(source[0])
	}
	s.setPhase("ready", "")
	return s, s.close
}

func newActorServer(ctx context.Context, a protocol.Assignment, token string) *actorServer {
	s := &actorServer{
		ctx: ctx, assignment: a, token: token,
		lazyFlight: map[string]*lazyChannelFlight{},
		readyGen:   map[string]<-chan struct{}{},
		sshExecSem: make(chan struct{}, 8), sshTCPSem: make(chan struct{}, 64),
		subs:          map[chan protocol.Message]struct{}{},
		discoverPorts: ports.DiscoverPorts,
	}
	s.readyPhase.Store("starting")
	s.readyErr.Store("")
	s.procs = processes.NewManager(ctx, a)
	s.procs.Connect(s.broadcast)
	if a.Interactive {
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
	msg := protocol.Message{Type: "terminal-state", TerminalCount: &zero}
	if s.terminals != nil {
		msg = s.terminals.Observation()
	}
	if sshCount > 0 {
		c := sshCount
		if msg.TerminalCount != nil {
			c += *msg.TerminalCount
		}
		msg.TerminalCount = &c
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
	msg := protocol.Message{Type: "status", Phase: phase, Error: errText}
	if s.languages != nil && (phase == "source-ready" || phase == "ready") {
		langs := s.languages.AvailableLanguages()
		msg.AvailableLanguages = &langs
	}
	s.broadcast(msg)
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
		if p := s.source.Load(); p != nil && *p != nil {
			http.StripPrefix("/source", *p).ServeHTTP(w, r)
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

func (s *actorServer) refreshPorts() {
	if !s.assignment.Interactive {
		return
	}
	s.portMu.Lock()
	defer s.portMu.Unlock()
	var channels []protocol.Channel
	for _, port := range s.discoverPorts(s.assignment.Channels) {
		channels = append(channels, protocol.Channel{Name: fmt.Sprintf("app-port-%d", port), Kind: "app", Target: fmt.Sprintf("http://127.0.0.1:%d", port)})
	}
	if slices.Equal(s.dynamicChannels, channels) {
		return
	}
	s.dynamicChannels = channels
	s.broadcast(protocol.Message{Type: "channels", AttemptID: s.assignment.RuntimeAttemptID, Channels: append(slices.Clone(s.assignment.Channels), channels...)})
}

func (s *actorServer) allChannels() []protocol.Channel {
	s.portMu.Lock()
	defer s.portMu.Unlock()
	return append(slices.Clone(s.assignment.Channels), s.dynamicChannels...)
}

func (s *actorServer) dynamicChannel(name string) (protocol.Channel, bool) {
	port, err := strconv.Atoi(strings.TrimPrefix(name, "app-port-"))
	if !s.assignment.Interactive || err != nil || !ports.Allowed(port) || name != fmt.Sprintf("app-port-%d", port) {
		return protocol.Channel{}, false
	}
	for i := 0; i < 2; i++ {
		s.portMu.Lock()
		for _, ch := range s.dynamicChannels {
			if ch.Name == name {
				s.portMu.Unlock()
				return ch, true
			}
		}
		s.portMu.Unlock()
		if i == 0 {
			s.refreshPorts()
		}
	}
	return protocol.Channel{}, false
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

	s.refreshPorts()
	initMsgs := []protocol.Message{{Type: "hello", AttemptID: s.assignment.RuntimeAttemptID, Channels: s.allChannels()}}
	langs := []string{}
	if s.languages != nil {
		langs = s.languages.AvailableLanguages()
	}
	initMsgs[0].AvailableLanguages = &langs
	initMsgs[0].LanguageServerExtensions = map[string][]string{}
	for lang, spec := range s.assignment.LanguageServers {
		if !spec.Disabled && len(spec.Extensions) > 0 {
			initMsgs[0].LanguageServerExtensions[lang] = spec.Extensions
		}
	}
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
	var scan <-chan time.Time
	if s.assignment.Interactive {
		portTicker := time.NewTicker(350 * time.Millisecond)
		defer portTicker.Stop()
		scan = portTicker.C
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.ctx.Done():
			return
		case <-scan:
			s.refreshPorts()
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

type bytesBufferPool struct{ pool sync.Pool }

func (p *bytesBufferPool) Get() []byte {
	if buf, ok := p.pool.Get().(*[]byte); ok {
		return *buf
	}
	return make([]byte, 32<<10)
}

func (p *bytesBufferPool) Put(b []byte) {
	if cap(b) >= 32<<10 {
		buf := b[:32<<10]
		p.pool.Put(&buf)
	}
}

var proxyBufferPool = &bytesBufferPool{}

func (s *actorServer) isChannelGenReady(name string) bool {
	state, _, processDone := s.procs.State(name)
	if state != "running" || processDone == nil {
		return false
	}
	s.lazyMu.Lock()
	ok := s.readyGen[name] == processDone
	s.lazyMu.Unlock()
	return ok
}

func (s *actorServer) ensureLazyChannel(ctx context.Context, ch protocol.Channel) error {
	isLazy := ch.Name == "agent" || slices.ContainsFunc(s.assignment.Processes, func(p protocol.Process) bool { return p.Name == ch.Name && !p.ShouldAutoStart() })
	isAutoApp := !isLazy && ch.Kind == "app" && slices.ContainsFunc(s.assignment.Processes, func(p protocol.Process) bool { return p.Name == ch.Name && p.ShouldAutoStart() })
	if !isLazy && !isAutoApp {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.isChannelGenReady(ch.Name) {
		return nil
	}
	if isAutoApp {
		state, _, _ := s.procs.State(ch.Name)
		if state != "running" && state != "starting" {
			return nil
		}
	}
	s.lazyMu.Lock()
	flight := s.lazyFlight[ch.Name]
	if flight == nil {
		flight = &lazyChannelFlight{done: make(chan struct{})}
		s.lazyFlight[ch.Name] = flight
		go func() {
			// A caller leaving must not cancel startup for the other callers.
			if isLazy {
				flight.err = s.startLazyChannel(ch)
			} else {
				flight.err = s.waitAutoAppReady(ch)
			}
			s.lazyMu.Lock()
			delete(s.lazyFlight, ch.Name)
			close(flight.done)
			s.lazyMu.Unlock()
		}()
	}
	s.lazyMu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-flight.done:
		return flight.err
	}
}

func (s *actorServer) waitAutoAppReady(ch protocol.Channel) error {
	state, _, processDone := s.procs.State(ch.Name)
	if (state != "running" && state != "starting") || processDone == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(s.ctx, 15*time.Second)
	defer cancel()
	go func() {
		select {
		case <-processDone:
			cancel()
		case <-ctx.Done():
		}
	}()
	if err := s.probeChannelReady(ctx, ch, 15*time.Second); err != nil {
		return err
	}
	state, _, currentDone := s.procs.State(ch.Name)
	if state == "running" && currentDone == processDone {
		s.lazyMu.Lock()
		s.readyGen[ch.Name] = processDone
		s.lazyMu.Unlock()
	}
	return nil
}

func (s *actorServer) startLazyChannel(ch protocol.Channel) error {
	if err := s.procs.EnsureRunning(ch.Name); err != nil {
		return err
	}
	state, _, processDone := s.procs.State(ch.Name)
	if state != "running" {
		return errors.New("channel process is not running")
	}
	ctx, cancel := context.WithTimeout(s.ctx, 45*time.Second)
	defer cancel()
	go func() {
		select {
		case <-processDone:
			cancel()
		case <-ctx.Done():
		}
	}()
	if err := s.probeChannelReady(ctx, ch, 45*time.Second); err != nil {
		return err
	}
	// The ProcessManager's generation-specific done channel prevents a probe
	// for an exited or replaced process from making its successor ready.
	state, _, currentDone := s.procs.State(ch.Name)
	if state != "running" || currentDone != processDone {
		return errors.New("channel process exited during readiness probe")
	}
	s.lazyMu.Lock()
	s.readyGen[ch.Name] = processDone
	s.lazyMu.Unlock()
	return nil
}

func (s *actorServer) serveChannel(w http.ResponseWriter, r *http.Request) {
	name, subPath, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/channel/"), "/")
	ch, ok := s.assignment.Channel(name)
	dynamic := !ok
	if !ok {
		ch, ok = s.dynamicChannel(name)
	}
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
		s.proxyChannelWS(w, r, ch, target, targetPath, appAuth, dynamic)
		return
	}
	fwdHost, fwdProto, fwdPrefix := r.Header.Get("X-Forwarded-Host"), r.Header.Get("X-Forwarded-Proto"), r.Header.Get("X-Forwarded-Prefix")
	transport := localTransport
	if dynamic {
		transport = adHocTransport
	}
	(&httputil.ReverseProxy{
		Transport:     transport,
		BufferPool:    proxyBufferPool,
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

func (s *actorServer) proxyChannelWS(w http.ResponseWriter, r *http.Request, ch protocol.Channel, target *url.URL, targetPath, appAuth string, dynamic bool) {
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
	dialer := &websocket.Dialer{HandshakeTimeout: 10 * time.Second, EnableCompression: true}
	if dynamic {
		dialer.NetDialContext = dialAdHocChannel
	}
	upConn, resp, err := dialer.DialContext(r.Context(), u.String(), headers)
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
	stop := context.AfterFunc(s.ctx, func() { _ = downConn.Close(); _ = upConn.Close() })
	defer stop()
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
	delay := 15 * time.Millisecond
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
		case <-time.After(delay):
			delay = min(delay*2, 100*time.Millisecond)
		}
	}
	return errors.New("channel target did not become ready")
}

func (s *actorServer) setNativeSource(h http.Handler) {
	s.source.Store(&h)
	s.setPhase("source-ready", "")
}

func runAssignedConnector(ctx context.Context, srv *actorServer, preparation *nativeProjectPreparation) error {
	a := srv.assignment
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
	if err := srv.procs.StartupFailure(a); err != nil {
		srv.setPhase("failed", err.Error())
		return err
	}
	select {
	case err := <-srv.procs.Fatal():
		if err != nil {
			srv.setPhase("failed", err.Error())
		}
		return err
	default:
	}
	srv.procs.Supervise()
	srv.setPhase("ready", "")

	select {
	case <-ctx.Done():
		return nil
	case err := <-srv.procs.Fatal():
		if err != nil {
			srv.setPhase("failed", err.Error())
		}
		return err
	}
}

func (s *actorServer) waitChannelsReady(ctx context.Context) error {
	a, procs := s.assignment, s.procs
	if a.Interactive || len(a.Channels) == 0 {
		return nil
	}
	var targets []protocol.Channel
	for _, ch := range a.Channels {
		if ch.Target == "" || ch.Kind == "agent" || slices.ContainsFunc(a.Processes, func(p protocol.Process) bool { return p.Name == ch.Name && !p.ShouldAutoStart() }) {
			continue
		}
		targets = append(targets, ch)
	}
	if len(targets) == 0 {
		return nil
	}
	waitCtx, cancel := context.WithTimeout(ctx, 180*time.Second)
	defer cancel()
	var (
		wg       sync.WaitGroup
		firstErr error
		errOnce  sync.Once
	)
	for _, ch := range targets {
		wg.Go(func() {
			delay := 15 * time.Millisecond
			for {
				if err := procs.StartupFailure(a); err != nil {
					errOnce.Do(func() {
						firstErr = err
						cancel()
					})
					return
				}
				_, _, genDone := procs.State(ch.Name)
				if s.probeChannelReady(waitCtx, ch, 250*time.Millisecond) == nil {
					if state, _, curDone := procs.State(ch.Name); state == "running" && genDone != nil && curDone == genDone {
						s.lazyMu.Lock()
						s.readyGen[ch.Name] = curDone
						s.lazyMu.Unlock()
					}
					return
				}
				if waitCtx.Err() != nil {
					errOnce.Do(func() {
						if ctx.Err() != nil {
							firstErr = ctx.Err()
						} else {
							firstErr = errors.New("assigned runtime channels did not become ready")
						}
					})
					return
				}
				select {
				case <-waitCtx.Done():
				case <-time.After(delay):
					delay = min(delay*2, 100*time.Millisecond)
				}
			}
		})
	}
	wg.Wait()
	return firstErr
}
