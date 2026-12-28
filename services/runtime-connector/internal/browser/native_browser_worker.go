package browser

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	browserProxyAddr           = "127.0.0.1:3128"
	agentBrowserBinary         = "/usr/local/bin/agent-browser"
	browserRecordingFile       = "kabiro-review.webm"
	browserRecordingLimit      = 96 << 20
	recordingFPS               = 15
	defaultViewportWidth       = 1280
	defaultViewportHeight      = 720
	nativeBrowserOperationPath = "/operation"
	nativeBrowserRecordingPath = "/recording"
	commonChromeFlags          = "--no-sandbox,--disable-dev-shm-usage,--disable-gpu,--window-size=1280,720,--renderer-process-limit=2,--disable-quic,--disable-background-networking,--disable-sync,--disable-extensions,--disable-default-apps,--disable-component-update,--disable-breakpad,--no-first-run,--no-default-browser-check,--mute-audio,--disk-cache-size=16777216,--media-cache-size=16777216,--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess"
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
	u, err := url.Parse(b.AppProxyURL)
	if b.Version != 1 || b.AttemptID == "" || b.Token == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("invalid native Browser bootstrap scope")
	}
	_, err = validateBrowserChannels(b.Apps)
	return err
}

func validateBrowserChannels(channels []protocol.Channel) ([]string, error) {
	if len(channels) == 0 || len(channels) > browserMaxApps {
		return nil, errors.New("browser requires between one and eight declared Apps")
	}
	seen, domains := make(map[string]bool, len(channels)), make([]string, 0, len(channels))
	for _, ch := range channels {
		if _, err := parseBrowserAppTarget(ch); err != nil || seen[ch.Name] {
			return nil, errors.New("browser accepts only unique declared App channels")
		}
		seen[ch.Name] = true
		domains = append(domains, ch.Name+".kabiro.invalid")
	}
	return domains, nil
}

func browserWorkerEnv(channels []protocol.Channel) ([]string, error) {
	domains, err := validateBrowserChannels(channels)
	if err != nil {
		return nil, err
	}
	return []string{
		"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "TMPDIR=/tmp",
		"XDG_CONFIG_HOME=/tmp/config", "XDG_CACHE_HOME=/tmp/cache", "CI=1",
		"AGENT_BROWSER_EXECUTABLE_PATH=/opt/kabiro/chromium",
		"AGENT_BROWSER_PROXY=http://" + browserProxyAddr,
		"AGENT_BROWSER_PROXY_BYPASS=<-loopback>",
		"AGENT_BROWSER_ALLOWED_DOMAINS=" + strings.Join(domains, ","),
		"AGENT_BROWSER_ARGS=" + commonChromeFlags,
	}, nil
}

func RunBrowserWorker(_ context.Context) error {
	if err := restrictNativeBrowserWorker(); err != nil {
		return err
	}
	if os.Getenv("AGENT_BROWSER_ALLOWED_DOMAINS") == "" {
		return errors.New("browser App configuration is unavailable")
	}
	return syscall.Exec(agentBrowserBinary, []string{agentBrowserBinary, "mcp", "--tools", "all"}, os.Environ())
}

func RunNativeBrowserGateway(ctx context.Context) error {
	text := os.Getenv("KABIRO_NATIVE_BROWSER_BOOTSTRAP")
	_ = os.Unsetenv("KABIRO_NATIVE_BROWSER_BOOTSTRAP")
	if os.Getpid() != 1 || os.Geteuid() != 0 || os.Getegid() != 0 || len(text) > 64<<10 {
		return errors.New("native Browser gateway requires its fixed root Actor entry")
	}
	var bootstrap nativeBrowserBootstrap
	if json.Unmarshal([]byte(text), &bootstrap) != nil || bootstrap.validate() != nil {
		return errors.New("invalid native Browser bootstrap")
	}
	gw, err := newNativeBrowserGateway(ctx, bootstrap)
	if err != nil {
		return err
	}
	defer gw.close()
	server := &http.Server{Addr: ":80", Handler: gw, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	defer context.AfterFunc(ctx, func() { _ = server.Close() })()
	if err = server.ListenAndServe(); ctx.Err() != nil {
		return nil
	}
	return err
}

type nativeBrowserWorker struct {
	assignment                     protocol.Assignment
	scope                          RuntimeRequest
	token                          string
	upstream                       *browserAppUpstream
	ctx                            context.Context
	cancel                         context.CancelFunc
	mu                             sync.Mutex
	input                          io.WriteCloser
	responses                      chan browserMCPReply
	process                        *exec.Cmd
	wait                           chan struct{}
	sequence                       int
	pageOpened                     bool
	app, pagePath                  string
	viewportWidth, viewportHeight  int
	closed                         atomic.Bool
	recordingStarted, recordingEnd time.Time
	recordingBytes                 atomic.Int64
	recordingDir                   string
	proxyStop                      func()
}

func newNativeBrowserWorker(ctx context.Context, assignment protocol.Assignment, scope RuntimeRequest) *nativeBrowserWorker {
	live, cancel := context.WithCancel(ctx)
	return &nativeBrowserWorker{assignment: assignment, scope: scope, ctx: live, cancel: cancel}
}

func newNativeBrowserGateway(ctx context.Context, b nativeBrowserBootstrap) (*nativeBrowserWorker, error) {
	upstream, err := newBrowserAppUpstream(b.AppProxyURL, b.Token, b.KabiroCA)
	if err != nil {
		return nil, err
	}
	w := newNativeBrowserWorker(ctx, protocol.Assignment{RuntimeAttemptID: b.AttemptID, Generation: b.Generation, Channels: b.Apps}, b.Scope)
	w.token, w.upstream = b.Token, upstream
	return w, nil
}

func (w *nativeBrowserWorker) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/readyz" {
		rw.WriteHeader(http.StatusOK)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+w.token)) != 1 {
		http.Error(rw, "native Browser scope is not admitted", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path == nativeBrowserRecordingPath {
		w.serveRecording(rw, r)
		return
	}
	if r.Method != http.MethodPost || r.URL.Path != nativeBrowserOperationPath {
		http.Error(rw, "native Browser scope is not admitted", http.StatusForbidden)
		return
	}
	var op protocol.Message
	if json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&op) != nil || op.OperationID == "" {
		http.Error(rw, "native Browser operation request is invalid", http.StatusBadRequest)
		return
	}
	rw.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(rw).Encode(w.handle(r.Context(), op))
}

func (w *nativeBrowserWorker) recordingPath() string {
	if w.recordingDir != "" {
		return filepath.Join(w.recordingDir, browserRecordingFile)
	}
	return filepath.Join("/tmp", browserRecordingFile)
}

func (w *nativeBrowserWorker) activeRecordingPosMS() *int64 {
	if w.recordingStarted.IsZero() || !w.recordingEnd.IsZero() {
		return nil
	}
	ms := max(int64(0), time.Since(w.recordingStarted).Milliseconds())
	return &ms
}

func (w *nativeBrowserWorker) abort() { w.cancel(); go func() { _ = w.close() }() }

func (w *nativeBrowserWorker) rpc(ctx context.Context, method string, params any) (json.RawMessage, error) {
	w.sequence++
	if json.NewEncoder(w.input).Encode(map[string]any{"jsonrpc": "2.0", "id": w.sequence, "method": method, "params": params}) != nil {
		return nil, errors.New("browser tool dispatch was not confirmed")
	}
	select {
	case resp, ok := <-w.responses:
		if !ok || resp.ID != w.sequence || len(resp.Error) != 0 {
			return nil, errors.New("browser tool outcome is unavailable; do not repeat a UI mutation without checking the App")
		}
		return resp.Result, nil
	case <-ctx.Done():
		return nil, errors.New("browser tool exceeded its execution authority or deadline")
	case <-w.ctx.Done():
		return nil, errors.New("browser execution authority ended")
	}
}

func (w *nativeBrowserWorker) handle(ctx context.Context, msg protocol.Message) protocol.Message {
	resp := protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action}
	scope, err := decodeBrowserRuntimeRequest(msg, w.assignment)
	if err == nil && (ctx.Err() != nil || w.ctx.Err() != nil) {
		err = errors.New("browser session is no longer active")
	}
	if err == nil {
		switch msg.Action {
		case "browser-call":
			resp.Data, err = w.call(scope)
		case "browser-recording-start", "browser-recording-finish":
			resp.Data, err = w.runRecordingOperation(msg.Action)
		default:
			err = errors.New("unsupported browser operation")
		}
	}
	resp.Error = protocol.ErrorText(err)
	return resp
}

func (w *nativeBrowserWorker) start() error {
	env, err := browserWorkerEnv(w.assignment.Channels)
	if err != nil {
		return err
	}
	proxy, err := newBrowserAppProxy(w.ctx, w.assignment.Channels, w.upstream)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", browserProxyAddr)
	if err != nil {
		proxy.close()
		return errors.New("native Browser App proxy is unavailable")
	}
	srv := &http.Server{Handler: proxy, ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	pDone := make(chan struct{})
	go func() { defer close(pDone); _ = srv.Serve(ln) }()
	stopProxy := sync.OnceFunc(func() { _ = srv.Close(); <-pDone; proxy.close() })
	cancelWatch := context.AfterFunc(w.ctx, stopProxy)
	w.proxyStop = func() { cancelWatch(); stopProxy() }

	cmd := exec.CommandContext(w.ctx, "/usr/local/bin/kabiro-browser-worker")
	if err := prepareNativeBrowserProcess(cmd); err != nil {
		return err
	}
	cmd.Env, cmd.Dir, cmd.Stderr = env, "/tmp", io.Discard
	var output io.ReadCloser
	if w.input, err = cmd.StdinPipe(); err == nil {
		output, err = cmd.StdoutPipe()
	}
	if err != nil || cmd.Start() != nil {
		return errors.New("browser tool process failed to start")
	}
	w.process, w.wait, w.responses = cmd, make(chan struct{}), make(chan browserMCPReply, 4)
	go func() { _ = cmd.Wait(); close(w.wait) }()
	go func() {
		defer close(w.responses)
		sc := bufio.NewScanner(output)
		sc.Buffer(make([]byte, 65536), 3<<20)
		for sc.Scan() {
			var reply browserMCPReply
			if json.Unmarshal(sc.Bytes(), &reply) == nil && reply.ID != 0 {
				select {
				case w.responses <- reply:
				case <-w.ctx.Done():
					return
				}
			}
		}
	}()
	bounded, end := context.WithTimeout(w.ctx, procutil.BrowserOpenTimeout)
	defer end()
	if _, err := w.rpc(bounded, "initialize", map[string]any{
		"protocolVersion": "2025-06-18", "capabilities": map[string]any{},
		"clientInfo": map[string]string{"name": "kabiro-native-browser", "version": "1"},
	}); err != nil {
		return err
	}
	if json.NewEncoder(w.input).Encode(map[string]string{"jsonrpc": "2.0", "method": "notifications/initialized"}) != nil {
		return errors.New("browser MCP initialization was not confirmed")
	}
	return nil
}

func (w *nativeBrowserWorker) captureElementRegion(ctx context.Context, selector string) *browserRegion {
	raw, err := w.rpc(ctx, "tools/call", map[string]any{"name": "agent_browser_get_box", "arguments": map[string]any{"selector": selector}})
	if err != nil {
		return nil
	}
	vw, vh := w.viewportWidth, w.viewportHeight
	if vw <= 0 || vh <= 0 {
		vw, vh = defaultViewportWidth, defaultViewportHeight
	}
	return normalizeElementRegion(raw, vw, vh)
}

func (w *nativeBrowserWorker) call(scope RuntimeRequest) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed.Load() || w.ctx.Err() != nil {
		return "", errors.New("browser session is no longer active")
	}
	if w.process == nil {
		if scope.Call.Name != "browser_open" {
			return "", errors.New("open a declared App before inspecting it")
		}
		if _, err := resolveBrowserTool(w.assignment.Channels, false, scope.Call); err != nil {
			return "", err
		}
		if err := w.start(); err != nil {
			w.abort()
			return "", err
		}
	}
	timeout := procutil.BrowserCallTimeout
	if scope.Call.Name == "browser_open" {
		timeout = procutil.BrowserOpenTimeout
	}
	bounded, end := context.WithTimeout(w.ctx, timeout)
	defer end()
	dispatch, err := resolveBrowserTool(w.assignment.Channels, w.pageOpened, scope.Call)
	if err != nil {
		return "", err
	}
	startPos := w.activeRecordingPosMS()
	var region *browserRegion
	if startPos != nil && dispatch.Selector != "" && scope.Call.Name == "browser_click" {
		region = w.captureElementRegion(bounded, dispatch.Selector)
	}
	raw, err := w.rpc(bounded, "tools/call", map[string]any{"name": dispatch.Name, "arguments": dispatch.Arguments})
	if err != nil {
		w.abort()
		return "", err
	}
	result, err := boundBrowserResult(scope.Call.Name, raw)
	if err != nil {
		w.abort()
		return "", err
	}
	if result.IsError {
		text := result.Content[:0]
		for _, item := range result.Content {
			if item.Type == "text" {
				text = append(text, item)
			}
		}
		result.Content = text
		encoded, err := json.Marshal(result)
		return string(encoded), err
	}
	if startPos != nil && dispatch.Selector != "" && scope.Call.Name == "browser_fill" {
		region = w.captureElementRegion(bounded, dispatch.Selector)
	}
	if scope.Call.Name == "browser_open" {
		if !w.pageOpened {
			_, _ = w.rpc(bounded, "tools/call", map[string]any{
				"name":      "agent_browser_set_viewport",
				"arguments": map[string]any{"width": defaultViewportWidth, "height": defaultViewportHeight},
			})
			w.viewportWidth, w.viewportHeight = defaultViewportWidth, defaultViewportHeight
		}
		w.pageOpened, w.app, w.pagePath = true, dispatch.App, dispatch.PagePath
	}
	if scope.Call.Name == "browser_resize" && dispatch.Width > 0 && dispatch.Height > 0 {
		w.viewportWidth, w.viewportHeight = dispatch.Width, dispatch.Height
	}
	if page := browserObservedPage(raw, w.app); page != "" {
		w.pagePath = page
	}
	result.Page, result.RecordingTimeMS, result.Region = w.pagePath, startPos, region
	if result.RecordingTimeMS == nil {
		result.RecordingTimeMS = w.activeRecordingPosMS()
	}
	encoded, err := json.Marshal(result)
	return string(encoded), err
}

func (w *nativeBrowserWorker) runRecordingOperation(action string) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed.Load() || w.ctx.Err() != nil || w.process == nil || !w.pageOpened {
		return "", errors.New("recording browser is unavailable")
	}
	recPath := w.recordingPath()
	callRecord := func(timeout time.Duration, name string, args map[string]any) error {
		bounded, end := context.WithTimeout(w.ctx, timeout)
		raw, err := w.rpc(bounded, "tools/call", map[string]any{"name": name, "arguments": args})
		end()
		var reply struct{ IsError bool }
		if err != nil || (json.Unmarshal(raw, &reply) == nil && reply.IsError) {
			return fmt.Errorf("%s failed", name)
		}
		return nil
	}
	switch action {
	case "browser-recording-start":
		if w.recordingStarted.IsZero() {
			if err := callRecord(procutil.BrowserCallTimeout, "agent_browser_record_start", map[string]any{"path": recPath, "fps": recordingFPS, "cursor": true}); err != nil {
				return "", err
			}
			w.recordingStarted = time.Now()
		}
		data, _ := json.Marshal(map[string]any{"startedAt": w.recordingStarted})
		return string(data), nil
	case "browser-recording-finish":
		if w.recordingStarted.IsZero() {
			return "", errors.New("recording was not started")
		}
		if w.recordingEnd.IsZero() {
			if err := callRecord(procutil.BrowserOpenTimeout, "agent_browser_record_stop", map[string]any{}); err != nil {
				return "", err
			}
			w.recordingEnd = time.Now()
		}
		info, err := os.Stat(recPath)
		if err != nil || info.Size() <= 0 || info.Size() > browserRecordingLimit {
			return "", errors.New("recording file exceeds its bound or is unavailable")
		}
		w.recordingBytes.Store(info.Size())
		data, _ := json.Marshal(map[string]any{"bytes": info.Size(), "durationMs": max(int64(1), w.recordingEnd.Sub(w.recordingStarted).Milliseconds())})
		return string(data), nil
	}
	return "", errors.New("unsupported recording action")
}

func (w *nativeBrowserWorker) serveRecording(resp http.ResponseWriter, _ *http.Request) {
	size := w.recordingBytes.Load()
	if w.closed.Load() || w.ctx.Err() != nil || size <= 0 {
		http.Error(resp, "recording is unavailable", http.StatusNotFound)
		return
	}
	file, err := os.Open(w.recordingPath())
	if err != nil {
		http.Error(resp, "recording is unavailable", http.StatusNotFound)
		return
	}
	defer file.Close()
	resp.Header().Set("Content-Type", "video/webm")
	resp.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	_, _ = io.CopyN(resp, file, size)
}

func (w *nativeBrowserWorker) close() error {
	w.cancel()
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed.Swap(true) {
		return nil
	}
	if w.input != nil {
		_ = w.input.Close()
	}
	if w.process != nil && w.process.Process != nil {
		procutil.TerminateAssignedProcess(w.process)
	}
	if w.proxyStop != nil {
		w.proxyStop()
		w.proxyStop = nil
	}
	if w.wait != nil {
		select {
		case <-w.wait:
		case <-time.After(3 * time.Second):
			procutil.StopAssignedProcess(w.process)
			<-w.wait
		}
		w.wait = nil
	}
	return nil
}
