package connector

import (
	"bytes"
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
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/commands"
	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/terminal"
)

const (
	actorReadHeaderTimeout = 5 * time.Second
	actorWSWriteTimeout    = 10 * time.Second
	actorMaxOperationBytes = 4 << 20
	actorMaxSSHMessage     = 1 << 20
	actorMaxWSMessage      = 12 << 20
	actorMaxSSHSessions    = 8
	actorMaxSSHTCPConns    = 64
	actorMaxHeaderBytes    = 64 << 10
)

var (
	actorWSUpgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	localTransport  = &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ResponseHeaderTimeout: 0,
		MaxIdleConns:          64,
		IdleConnTimeout:       60 * time.Second,
	}
	localHealthClient = &http.Client{
		Timeout:   2 * time.Second,
		Transport: localTransport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
)

type actorServer struct {
	ctx        context.Context
	assignment protocol.Assignment
	token      string
	procs      *processes.Manager
	terminals  *terminal.Manager
	languages  *language.Manager
	commands   *commands.Manager
	ready      atomic.Bool
	readyPhase atomic.Value
	readyErr   atomic.Value
	gitWriteMu sync.Mutex
	lazyMu     sync.Mutex
	lazyFlight map[string]chan struct{}
	lazyReady  map[string]bool
	sshExecSem chan struct{}
	sshTCPSem  chan struct{}

	subMu sync.Mutex
	subs  map[chan protocol.Message]struct{}
}

func NewActorHandler(ctx context.Context, a protocol.Assignment, token string) (http.Handler, func()) {
	s := newActorServer(ctx, a, token)
	s.setPhase("ready", "")
	return s, s.close
}

func newActorServer(ctx context.Context, a protocol.Assignment, token string) *actorServer {
	s := &actorServer{
		ctx:        ctx,
		assignment: a,
		token:      token,
		lazyFlight: map[string]chan struct{}{},
		lazyReady:  map[string]bool{},
		sshExecSem: make(chan struct{}, actorMaxSSHSessions),
		sshTCPSem:  make(chan struct{}, actorMaxSSHTCPConns),
		subs:       map[chan protocol.Message]struct{}{},
	}
	s.readyPhase.Store("starting")
	s.readyErr.Store("")
	emit := s.broadcast
	s.procs = processes.NewManager(ctx, a)
	s.procs.Connect(emit)
	s.commands = commands.NewManager(ctx, a, func(m protocol.Message) error { emit(m); return nil })
	if ch, ok := a.Channel("ide"); ok && ch.Kind == "ide" {
		s.terminals = terminal.NewManager(ctx, a, emit)
		s.languages = language.NewManager(ctx, a)
	}
	return s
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
		if isOutput {
			select {
			case ch <- msg:
			default:
			}
			continue
		}
		select {
		case ch <- msg:
		default:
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
	s.commands.Close()
}

func (s *actorServer) authorized(r *http.Request) bool {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 {
		return false
	}
	return r.Header.Get("X-Kabiro-Attempt-ID") == s.assignment.RuntimeAttemptID
}

func hasUnsafePath(p string) bool {
	if strings.ContainsAny(p, "\\\r\n\x00") {
		return true
	}
	for seg := range strings.SplitSeq(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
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
	if !s.authorized(r) {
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
		s.serveSource(w, r)
	case strings.HasPrefix(r.URL.Path, "/channel/"):
		s.serveChannel(w, r)
	case strings.HasPrefix(r.URL.Path, "/ws/terminal/"):
		if s.terminals == nil {
			http.Error(w, "terminal unavailable", http.StatusForbidden)
			return
		}
		s.terminals.ServeWebSocket(w, r, strings.TrimPrefix(r.URL.Path, "/ws/terminal/"))
	case strings.HasPrefix(r.URL.Path, "/ws/language/"):
		if s.languages == nil {
			http.Error(w, "language tools unavailable", http.StatusForbidden)
			return
		}
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/ws/language/"), "/")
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
		if err != nil {
			return err
		}
		if _, err = fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
			return err
		}
		flusher.Flush()
		return nil
	}

	ch := make(chan protocol.Message, 512)
	s.subMu.Lock()
	s.subs[ch] = struct{}{}
	s.subMu.Unlock()
	defer func() {
		s.subMu.Lock()
		delete(s.subs, ch)
		s.subMu.Unlock()
	}()

	if writeSSE(protocol.Message{
		Type:       "hello",
		AttemptID:  s.assignment.RuntimeAttemptID,
		Generation: s.assignment.Generation,
		Channels:   s.assignment.Channels,
	}) != nil {
		return
	}
	if phase, _ := s.readyPhase.Load().(string); phase != "" && phase != "starting" {
		errText, _ := s.readyErr.Load().(string)
		if writeSSE(protocol.Message{Type: "status", Phase: phase, Error: errText}) != nil {
			return
		}
	}
	s.procs.Connect(s.broadcast)
	s.commands.Reconnect()
	if s.terminals != nil {
		_ = writeSSE(s.terminals.Observation())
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
			if s.terminals != nil {
				_ = writeSSE(s.terminals.Observation())
			}
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (s *actorServer) serveSource(w http.ResponseWriter, r *http.Request) {
	handler := s.assignment.NativeSource()
	if handler == nil {
		http.Error(w, "source channel unavailable", http.StatusNotFound)
		return
	}
	subPath := strings.TrimPrefix(r.URL.Path, "/source")
	if subPath == "" {
		subPath = "/"
	}
	if r.URL.RawQuery != "" {
		subPath += "?" + r.URL.RawQuery
	}
	headers := make(map[string]string, len(r.Header))
	for k, vals := range r.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = vals[0]
		}
	}
	handler(r.Context(), protocol.SourceRequest{
		Method:  r.Method,
		Path:    subPath,
		Headers: headers,
		Body:    r.Body,
	}, w)
}

func stripInternalHeaders(h http.Header) {
	h.Del("Authorization")
	for k := range h {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "ate-") || strings.HasPrefix(lk, "x-kabiro-") {
			h.Del(k)
		}
	}
}

func (s *actorServer) authorizeAgentHeader(h http.Header) {
	for _, proc := range s.assignment.Processes {
		if proc.Name == "agent" {
			if pw := proc.Env["OPENCODE_PASSWORD"]; pw != "" {
				h.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("opencode:"+pw)))
			}
			return
		}
	}
}

func (s *actorServer) ensureLazyChannel(ctx context.Context, ch protocol.Channel) error {
	needsLazy := ch.Name == "agent" || slices.ContainsFunc(s.assignment.Processes, func(p protocol.Process) bool {
		return p.Name == ch.Name && !p.ShouldAutoStart()
	})
	if !needsLazy {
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
	rest := strings.TrimPrefix(r.URL.Path, "/channel/")
	name, subPath, _ := strings.Cut(rest, "/")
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
	targetPath := "/" + subPath
	if websocket.IsWebSocketUpgrade(r) {
		s.proxyChannelWS(w, r, ch, target, targetPath)
		return
	}
	appAuth := ""
	if ch.Kind == "app" {
		appAuth = r.Header.Get("X-Kabiro-App-Authorization")
	}
	fwdHost := r.Header.Get("X-Forwarded-Host")
	fwdProto := r.Header.Get("X-Forwarded-Proto")
	fwdPrefix := r.Header.Get("X-Forwarded-Prefix")
	rp := &httputil.ReverseProxy{
		Transport:     localTransport,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme = target.Scheme
			pr.Out.URL.Host = target.Host
			pr.Out.URL.Path = targetPath
			pr.Out.URL.RawPath = ""
			pr.Out.URL.RawQuery = r.URL.RawQuery
			if fwdHost != "" && !strings.ContainsAny(fwdHost, " \t\r\n/\\@") {
				pr.Out.Host = fwdHost
				pr.Out.Header.Set("X-Forwarded-Host", fwdHost)
			} else {
				pr.Out.Host = target.Host
			}
			if fwdProto == "http" || fwdProto == "https" {
				pr.Out.Header.Set("X-Forwarded-Proto", fwdProto)
			}
			if fwdPrefix != "" && !strings.ContainsAny(fwdPrefix, "\r\n\x00") {
				pr.Out.Header.Set("X-Forwarded-Prefix", fwdPrefix)
			}
			stripInternalHeaders(pr.Out.Header)
			if ch.Name == "agent" {
				s.authorizeAgentHeader(pr.Out.Header)
			} else if appAuth != "" && !strings.ContainsAny(appAuth, "\r\n\x00") {
				pr.Out.Header.Set("Authorization", appAuth)
			}
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(rw, "channel unavailable", http.StatusBadGateway)
		},
	}
	rp.ServeHTTP(w, r)
}

func (s *actorServer) proxyChannelWS(w http.ResponseWriter, r *http.Request, ch protocol.Channel, target *url.URL, targetPath string) {
	u := *target
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path, u.RawQuery = targetPath, r.URL.RawQuery
	headers := http.Header{}
	for _, k := range []string{"Cookie", "Origin", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Prefix"} {
		if v := r.Header.Get(k); v != "" {
			headers.Set(k, v)
		}
	}
	if ch.Name == "agent" {
		s.authorizeAgentHeader(headers)
	} else if ch.Kind == "app" {
		if appAuth := r.Header.Get("X-Kabiro-App-Authorization"); appAuth != "" && !strings.ContainsAny(appAuth, "\r\n\x00") {
			headers.Set("Authorization", appAuth)
		}
	}
	if protos := websocket.Subprotocols(r); len(protos) > 0 {
		headers.Set("Sec-WebSocket-Protocol", strings.Join(protos, ", "))
	}
	dialer := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	upConn, resp, err := dialer.DialContext(r.Context(), u.String(), headers)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		http.Error(w, "channel websocket unavailable", http.StatusBadGateway)
		return
	}
	defer upConn.Close()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	if sp := upConn.Subprotocol(); sp != "" {
		up.Subprotocols = []string{sp}
	}
	downConn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer downConn.Close()
	upConn.SetReadLimit(actorMaxWSMessage)
	downConn.SetReadLimit(actorMaxWSMessage)
	pipeWS(downConn, upConn)
}

func pipeWS(a, b *websocket.Conn) {
	copyDir := func(dst, src *websocket.Conn) {
		for {
			mt, data, err := src.ReadMessage()
			if err != nil {
				_ = dst.Close()
				return
			}
			_ = dst.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
			if dst.WriteMessage(mt, data) != nil {
				_ = dst.Close()
				return
			}
		}
	}
	var wg sync.WaitGroup
	wg.Go(func() { copyDir(a, b) })
	copyDir(b, a)
	wg.Wait()
}

func (s *actorServer) serveOperation(w http.ResponseWriter, r *http.Request) {
	msg, err := protocol.DecodeStrictJSON[protocol.Message](io.LimitReader(r.Body, actorMaxOperationBytes))
	if err != nil {
		http.Error(w, "invalid operation payload", http.StatusBadRequest)
		return
	}
	resp := s.executeOperation(r.Context(), msg)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (s *actorServer) executeOperation(ctx context.Context, msg protocol.Message) protocol.Message {
	switch msg.Action {
	case "workspace-git", "skills-install", "git-prepare-commit", "git-prepare-integration", "git-push", "browser-inspection":
		if !isReadOnlySourceOperation(msg) {
			s.gitWriteMu.Lock()
			defer s.gitWriteMu.Unlock()
		}
		return handleSourceOperation(ctx, s.assignment, msg)
	case "process-start", "process-stop", "process-restart":
		return protocol.Message{
			Type:        "operation-response",
			OperationID: msg.OperationID,
			Action:      msg.Action,
			Error:       protocol.ErrorText(s.procs.Action(msg.Process, msg.Action)),
		}
	case "terminal-close":
		if s.terminals == nil {
			return protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: "terminal unavailable"}
		}
		return protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: protocol.ErrorText(s.terminals.Close(msg.TerminalID))}
	case "command-start":
		return s.handleCommandOp(msg, func() (protocol.CommandView, error) {
			var in protocol.CommandRequest
			if err := json.Unmarshal([]byte(msg.Data), &in); err != nil {
				return protocol.CommandView{}, err
			}
			return s.commands.Start(in)
		})
	case "command-read":
		return s.handleCommandOp(msg, func() (protocol.CommandView, error) {
			var in protocol.CommandRead
			if err := json.Unmarshal([]byte(msg.Data), &in); err != nil {
				return protocol.CommandView{}, err
			}
			return s.commands.Read(in)
		})
	case "command-cancel":
		return s.handleCommandOp(msg, func() (protocol.CommandView, error) {
			var in protocol.CommandRead
			if err := json.Unmarshal([]byte(msg.Data), &in); err != nil {
				return protocol.CommandView{}, err
			}
			return s.commands.Cancel(in.ID)
		})
	default:
		return protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: "unsupported operation"}
	}
}

func (s *actorServer) handleCommandOp(msg protocol.Message, fn func() (protocol.CommandView, error)) protocol.Message {
	view, err := fn()
	if err != nil {
		return protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: err.Error()}
	}
	raw, _ := json.Marshal(view)
	return protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Data: string(raw)}
}

// Single-SSH session WebSocket (PTY shell, non-PTY exec, env, resize, stderr, exit-status, sftp).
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

func filterClientEnv(raw map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range raw {
		if procutil.AllowedClientEnv(k, v) {
			out[k] = v
		}
	}
	return out
}

func findSFTPServer() string {
	for _, p := range []string{"/usr/lib/openssh/sftp-server", "/usr/libexec/sftp-server", "/usr/lib/ssh/sftp-server"} {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	if p, err := exec.LookPath("sftp-server"); err == nil {
		return p
	}
	return ""
}

func (s *actorServer) serveSSHExec(w http.ResponseWriter, r *http.Request) {
	if ch, ok := s.assignment.Channel("ide"); !ok || ch.Kind != "ide" {
		http.Error(w, "ssh unavailable", http.StatusForbidden)
		return
	}
	select {
	case s.sshExecSem <- struct{}{}:
		defer func() { <-s.sshExecSem }()
	default:
		http.Error(w, "ssh session limit reached", http.StatusTooManyRequests)
		return
	}
	conn, err := actorWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(actorMaxSSHMessage)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	mt, raw, err := conn.ReadMessage()
	if err != nil || mt != websocket.TextMessage {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	var open sshExecOpen
	if json.Unmarshal(raw, &open) != nil {
		return
	}

	sessionCtx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	var cmd *exec.Cmd
	switch {
	case open.Subsystem == "sftp":
		bin := findSFTPServer()
		if bin == "" {
			return
		}
		cmd = exec.CommandContext(sessionCtx, bin)
	case open.Command != "":
		cmd = exec.CommandContext(sessionCtx, procutil.DefaultShell(), "-lc", open.Command)
	default:
		cmd = exec.CommandContext(sessionCtx, procutil.DefaultShell(), "-l")
	}
	cmd.Cancel = func() error { procutil.StopAssignedProcess(cmd); return nil }
	safeEnv := filterClientEnv(open.Env)

	var writeMu sync.Mutex
	sendText := func(v sshExecControl) {
		b, _ := json.Marshal(v)
		writeMu.Lock()
		_ = conn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
		_ = conn.WriteMessage(websocket.TextMessage, b)
		writeMu.Unlock()
	}
	sendClose := func() {
		writeMu.Lock()
		_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
		_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
		writeMu.Unlock()
	}
	sendBin := func(p []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
		return conn.WriteMessage(websocket.BinaryMessage, p)
	}

	if open.PTY && open.Subsystem == "" {
		cols, rows := open.Cols, open.Rows
		if cols < 2 {
			cols = 100
		}
		if rows < 1 {
			rows = 30
		}
		term := open.Term
		if term == "" || len(term) > 64 || strings.ContainsAny(term, "\r\n\x00=") {
			term = "xterm-256color"
		}
		ptyFile, err := procutil.StartWorkspacePTY(cmd, s.assignment.WorkspaceFolder, s.assignment.RuntimeEnvironment, safeEnv, term, pty.Winsize{Rows: rows, Cols: cols})
		if err != nil {
			sendText(sshExecControl{Type: "exit", Code: 1})
			sendClose()
			return
		}
		defer ptyFile.Close()
		doneRead := make(chan struct{})
		go func() {
			defer close(doneRead)
			buf := make([]byte, 32<<10)
			for {
				n, rErr := ptyFile.Read(buf)
				if n > 0 && sendBin(buf[:n]) != nil {
					break
				}
				if rErr != nil {
					break
				}
			}
		}()
		go func() {
			for {
				mt, data, rErr := conn.ReadMessage()
				if rErr != nil {
					cancel()
					return
				}
				if mt == websocket.TextMessage {
					var ctrl sshExecControl
					if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "resize" && ctrl.Cols >= 2 && ctrl.Rows >= 1 {
						_ = pty.Setsize(ptyFile, &pty.Winsize{Cols: ctrl.Cols, Rows: ctrl.Rows})
					}
				} else if mt == websocket.BinaryMessage {
					if _, wErr := ptyFile.Write(data); wErr != nil {
						return
					}
				}
			}
		}()
		waitErr := cmd.Wait()
		select {
		case <-doneRead:
		case <-time.After(100 * time.Millisecond):
			_ = ptyFile.Close()
			<-doneRead
		}
		_ = ptyFile.Close()
		sendText(sshExecControl{Type: "exit", Code: exitStatusCode(waitErr)})
		sendClose()
		return
	}

	// Non-PTY exec / SFTP.
	cmd.Dir = s.assignment.WorkspaceFolder
	cmd.Env = procutil.WorkspaceEnvironment(s.assignment.WorkspaceFolder, s.assignment.RuntimeEnvironment, safeEnv, "")
	procutil.PrepareAssignedProcess(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	if err = cmd.Start(); err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	var wg sync.WaitGroup
	wg.Go(func() {
		buf := make([]byte, 32<<10)
		for {
			n, rErr := stdout.Read(buf)
			if n > 0 && sendBin(buf[:n]) != nil {
				break
			}
			if rErr != nil {
				break
			}
		}
	})
	wg.Go(func() {
		buf := make([]byte, 16<<10)
		for {
			n, rErr := stderr.Read(buf)
			if n > 0 {
				sendText(sshExecControl{Type: "stderr", Data: base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if rErr != nil {
				break
			}
		}
	})
	go func() {
		stdinClosed := false
		closeStdin := func() {
			if !stdinClosed {
				stdinClosed = true
				_ = stdin.Close()
			}
		}
		defer closeStdin()
		for {
			mt, data, rErr := conn.ReadMessage()
			if rErr != nil {
				cancel()
				return
			}
			if mt == websocket.TextMessage {
				var ctrl sshExecControl
				if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "eof" {
					closeStdin()
				}
			} else if mt == websocket.BinaryMessage && !stdinClosed {
				if _, wErr := stdin.Write(data); wErr != nil {
					closeStdin()
				}
			}
		}
	}()
	// Per os/exec docs: drain stdout/stderr pipes BEFORE calling cmd.Wait().
	wg.Wait()
	waitErr := cmd.Wait()
	sendText(sshExecControl{Type: "exit", Code: exitStatusCode(waitErr)})
	sendClose()
}

func exitStatusCode(err error) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok {
			if ws.Signaled() {
				return 128 + int(ws.Signal())
			}
			return max(0, ws.ExitStatus())
		}
		if code := exitErr.ExitCode(); code >= 0 {
			return code
		}
	}
	return 1
}

func (s *actorServer) serveSSHTCP(w http.ResponseWriter, r *http.Request) {
	if ch, ok := s.assignment.Channel("ide"); !ok || ch.Kind != "ide" {
		http.Error(w, "ssh unavailable", http.StatusForbidden)
		return
	}
	host := r.URL.Query().Get("host")
	port, err := strconv.Atoi(r.URL.Query().Get("port"))
	if (host != "127.0.0.1" && host != "localhost" && host != "::1") || err != nil || port < 1 || port > 65535 {
		http.Error(w, "only loopback forwarding is allowed", http.StatusForbidden)
		return
	}
	select {
	case s.sshTCPSem <- struct{}{}:
		defer func() { <-s.sshTCPSem }()
	default:
		http.Error(w, "ssh forwarding limit reached", http.StatusTooManyRequests)
		return
	}
	dialHost := host
	if dialHost == "localhost" {
		dialHost = "127.0.0.1"
	}
	tcpConn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(r.Context(), "tcp", net.JoinHostPort(dialHost, strconv.Itoa(port)))
	if err != nil {
		http.Error(w, "loopback target unavailable", http.StatusBadGateway)
		return
	}
	defer tcpConn.Close()
	wsConn, err := actorWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer wsConn.Close()
	wsConn.SetReadLimit(actorMaxSSHMessage)
	var writeMu sync.Mutex
	var wg sync.WaitGroup
	wg.Go(func() {
		buf := make([]byte, 32<<10)
		for {
			n, rErr := tcpConn.Read(buf)
			if n > 0 {
				writeMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
				wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n])
				writeMu.Unlock()
				if wErr != nil {
					break
				}
			}
			if rErr != nil {
				writeMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
				_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"eof"}`))
				writeMu.Unlock()
				break
			}
		}
	})
	for {
		mt, data, rErr := wsConn.ReadMessage()
		if rErr != nil {
			break
		}
		if mt == websocket.TextMessage {
			var ctrl sshExecControl
			if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "eof" {
				if tc, ok := tcpConn.(*net.TCPConn); ok {
					_ = tc.CloseWrite()
				}
			}
			continue
		}
		if mt == websocket.BinaryMessage && len(data) > 0 {
			if _, wErr := tcpConn.Write(data); wErr != nil {
				break
			}
		}
	}
	_ = tcpConn.Close()
	wg.Wait()
}

func (s *actorServer) probeChannelReady(ctx context.Context, ch protocol.Channel, timeout time.Duration) error {
	u, err := url.Parse(ch.Target)
	if err != nil || u.Host == "" {
		return errors.New("invalid target")
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if ch.HealthPath != "" {
			hp := *u
			hp.Path = ch.HealthPath
			req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, hp.String(), nil)
			if rErr == nil {
				if ch.Name == "agent" || ch.Kind == "agent" {
					s.authorizeAgentHeader(req.Header)
				}
				resp, dErr := localHealthClient.Do(req)
				if dErr == nil {
					_ = resp.Body.Close()
					if resp.StatusCode >= 200 && resp.StatusCode < 400 {
						return nil
					}
				}
			}
		} else {
			c, dErr := net.DialTimeout("tcp", u.Host, 200*time.Millisecond)
			if dErr == nil {
				_ = c.Close()
				return nil
			}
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
	if controlURL == "" {
		return
	}
	u, err := url.Parse(controlURL)
	if err != nil || u.Host == "" {
		return
	}
	if u.Scheme == "wss" {
		u.Scheme = "https"
	} else if u.Scheme == "ws" {
		u.Scheme = "http"
	}
	u.Path, u.RawQuery, u.Fragment = "/internal/runtime-ready", "", ""
	var tlsCfg *tls.Config
	if caFile := os.Getenv("KABIRO_CONNECTOR_CA_FILE"); caFile != "" {
		if pemBytes, rErr := os.ReadFile(caFile); rErr == nil {
			pool := x509.NewCertPool()
			if pool.AppendCertsFromPEM(pemBytes) {
				tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
			}
		}
	}
	tr := &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: tlsCfg}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Timeout:       10 * time.Second,
		Transport:     tr,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	payload, _ := json.Marshal(map[string]string{
		"runtimeAttemptId": attemptID,
		"actorUid":         actorUID,
		"listenUrl":        listenURL,
	})
	for attempt := range 12 {
		if ctx.Err() != nil {
			return
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return
			}
		}
		delay := min(time.Duration(100<<min(attempt, 5))*time.Millisecond, 3*time.Second)
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func watchClockJumpWake(ctx context.Context, onWake func()) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	lastWall := time.Now().Round(0)
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			wall := now.Round(0)
			if wall.Sub(lastWall) >= 2*time.Second {
				onWake()
			}
			lastWall = wall
		}
	}
}

type swappableHandler struct {
	target atomic.Pointer[http.Handler]
}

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

	if err := runPreparation(ctx, a, preparation); err != nil {
		srv.setPhase("failed", err.Error())
		return err
	}
	if err := srv.procs.StartAll(); err != nil {
		srv.setPhase("failed", err.Error())
		return err
	}
	if err := srv.waitChannelsReady(ctx); err != nil {
		srv.setPhase("failed", err.Error())
		return err
	}
	srv.procs.Supervise()
	srv.setPhase("ready", "")
	notify()

	go watchClockJumpWake(ctx, notify)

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
	// Dev workspaces (IDE) NEVER block Source/IDE or crash PID 1 on broken user App health.
	if slices.ContainsFunc(a.Channels, func(c protocol.Channel) bool { return c.Kind == "ide" }) {
		return nil
	}
	deadline := time.Now().Add(180 * time.Second)
	for {
		if err := procs.StartupFailure(a); err != nil {
			return err
		}
		allReady := true
		for _, ch := range a.Channels {
			if ch.Target == "" || ch.Kind == "agent" {
				continue
			}
			if slices.ContainsFunc(a.Processes, func(p protocol.Process) bool { return p.Name == ch.Name && !p.ShouldAutoStart() }) {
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
