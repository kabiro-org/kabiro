package browser

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	nativeBrowserDirectory      = "/kabiro/browser"
	desktopDriverMaxStdoutBytes = nativeBrowserMaxFrame
	desktopDriverMaxStderrBytes = 64 << 10
	browserObservationCacheTTL  = 30 * time.Second
)

var errBrowserPagePending = errors.New("declared App navigation has not committed a page yet")

func (d *agentDesktopDriver) Execute(ctx context.Context, tool string, raw json.RawMessage) ([]byte, error) {
	if !d.Available() {
		return nil, errors.New("agent-desktop binary is unavailable in this environment")
	}
	state := d.effectiveState()
	args, err := d.commandArgsFor(state, tool, raw)
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, d.binary, args...)
	if err := prepareDesktopProcess(cmd); err != nil {
		return nil, err
	}
	cmd.Cancel = func() error { procutil.StopAssignedProcess(cmd); return nil }
	cmd.WaitDelay, cmd.Env = 2*time.Second, state.env()
	stdout, stderr := procutil.NewBoundedBuffer(desktopDriverMaxStdoutBytes), procutil.NewBoundedBuffer(desktopDriverMaxStderrBytes)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if err := cmd.Run(); err != nil {
		if stdout.Len() > 0 && !stdout.Truncated() {
			return stdout.Bytes(), nil
		}
		return nil, fmt.Errorf("agent-desktop %s failed: %s", tool, strings.TrimSpace(string(stderr.Bytes())))
	}
	if stdout.Truncated() {
		return nil, fmt.Errorf("agent-desktop %s output exceeded bound", tool)
	}
	return stdout.Bytes(), nil
}

type nativeBrowserWorker struct {
	assignment        protocol.Assignment
	scope             RuntimeRequest
	directory         string
	ctx               context.Context
	cancel            context.CancelFunc
	mu, stateMu         sync.Mutex
	recordingMu         sync.RWMutex
	recordingFinish     *browserRecordingFinalization
	recordingFinishWait time.Duration
	input               io.WriteCloser
	responses           chan browserMCPReply
	process             *exec.Cmd
	wait                chan error
	sequence, pageID    int
	app, pendingApp     string
	pagePath            string
	closed              bool
	recordingStarted    time.Time
	recordingEnded      time.Time
	recordingBytes      int64
	recordingPosMS      *int64
	recordingCues       []RecordingCue
	recordingDiffCues   []RecordingCue
	snapshotLabels      map[string]string
	recordingDir        string
	recordingFile       *os.File
	lastObs             *InspectionContext
	lastObsApp          string
	lastObsAt           time.Time
	desktopRecorder     desktopRecorder
	newRecorder         func(display, outputPath string) (desktopRecorder, error)
	desktopDriver       desktopDriver
	desktopSandboxDir   string
	observe             func(context.Context, RuntimeRequest, string) (*InspectionContext, error)
	httpRead            func(context.Context, string, uint64) (json.RawMessage, error)
	startProxy          func(context.Context) (func(), error)
	proxyStop           func()
}

func newNativeBrowserWorker(ctx context.Context, assignment protocol.Assignment, scope RuntimeRequest) *nativeBrowserWorker {
	live, cancel := context.WithCancel(ctx)
	return &nativeBrowserWorker{
		assignment: assignment, scope: scope, directory: nativeBrowserDirectory,
		ctx: live, cancel: cancel, newRecorder: defaultDesktopRecorder,
	}
}

func newWorkerCmd(ctx context.Context, executable string, args ...string) (*exec.Cmd, error) {
	cmd := exec.CommandContext(ctx, executable, args...)
	if err := prepareNativeBrowserProcess(cmd); err != nil {
		return nil, err
	}
	cmd.Env, cmd.Dir = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/tmp", "CI=1"}, "/tmp"
	return cmd, nil
}

func (worker *nativeBrowserWorker) startAppsAndProxy() error {
	if worker.startProxy == nil {
		return errors.New("native Browser relay is unavailable")
	}
	content, err := json.Marshal(worker.assignment.Channels)
	if err != nil {
		return errors.New("browser App assignment could not be written")
	}
	config := filepath.Join(worker.directory, "config")
	if os.MkdirAll(config, 0755) != nil || os.Chmod(config, 0755) != nil ||
		procutil.WriteFileAtomic(filepath.Join(config, "apps.json"), content, 0444) != nil {
		return errors.New("browser App assignment could not be written")
	}
	cleanup, err := worker.startProxy(worker.ctx)
	if err != nil {
		return err
	}
	worker.proxyStop = cleanup
	return nil
}

func (worker *nativeBrowserWorker) stopProxyLocked() {
	if worker.proxyStop != nil {
		worker.proxyStop()
		worker.proxyStop = nil
	}
}

func (worker *nativeBrowserWorker) abort() {
	worker.cancel()
	go func() { _ = worker.close() }()
}

func (worker *nativeBrowserWorker) rpc(ctx context.Context, method string, params any) (json.RawMessage, error) {
	worker.sequence++
	if err := json.NewEncoder(worker.input).Encode(map[string]any{
		"jsonrpc": "2.0", "id": worker.sequence, "method": method, "params": params,
	}); err != nil {
		return nil, errors.New("browser tool dispatch was not confirmed")
	}
	select {
	case response, ok := <-worker.responses:
		if !ok || response.ID != worker.sequence || len(response.Error) != 0 {
			return nil, errors.New("browser tool outcome is unavailable; do not repeat a UI mutation without checking the App")
		}
		return response.Result, nil
	case <-ctx.Done():
		return nil, errors.New("browser tool exceeded its execution authority or deadline")
	case <-worker.ctx.Done():
		return nil, errors.New("browser execution authority ended")
	}
}

func (worker *nativeBrowserWorker) selectDeclaredPage(raw json.RawMessage, app string) error {
	var page struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Pages []struct {
				ID       int    `json:"id"`
				URL      string `json:"url"`
				Selected bool   `json:"selected"`
			} `json:"pages"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &page) != nil || page.IsError {
		return errors.New("browser App page identity unavailable")
	}
	selected, pageID, pending := 0, 0, false
	for _, current := range page.Structured.Pages {
		if !current.Selected {
			continue
		}
		selected++
		if current.ID <= 0 || (current.URL != "about:blank" && !strings.HasPrefix(current.URL, "http://"+app+".kabiro.invalid/")) {
			return errors.New("browser did not retain the declared App page identity")
		}
		pending, pageID = current.URL == "about:blank", current.ID
	}
	if selected != 1 {
		return errors.New("browser did not retain the declared App page identity")
	}
	if pending {
		return errBrowserPagePending
	}
	worker.pageID, worker.app, worker.pendingApp = pageID, app, ""
	return nil
}

func (worker *nativeBrowserWorker) handle(ctx context.Context, message protocol.Message) protocol.Message {
	scope, err := decodeBrowserRuntimeRequest(message, worker.assignment, false)
	if err != nil {
		return protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action, Error: err.Error()}
	}
	return worker.handleScoped(ctx, message, scope)
}

func (worker *nativeBrowserWorker) handleScoped(ctx context.Context, message protocol.Message, scope RuntimeRequest) protocol.Message {
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	var err error
	if (ctx.Err() != nil || worker.ctx.Err() != nil) && message.Action != "browser-close" {
		err = errors.New("browser session is no longer active")
	} else {
		switch message.Action {
		case "browser-call":
			response.Data, err = worker.call(scope)
		case "desktop-call":
			response.Data, err = worker.callDesktop(ctx, scope)
		case "browser-renew":
		case "browser-close":
			err = worker.close()
		case "browser-recording-finish":
			response.Data, err = worker.recordBrowser(scope, message.Action)
		case "browser-recording-chunk":
			response.Data, err = worker.readRecordingChunk(scope)
		case "browser-recording-start":
			worker.mu.Lock()
			started := worker.process != nil
			worker.mu.Unlock()
			if !started {
				err = errors.New("recording browser is unavailable")
			} else {
				response.Data, err = worker.recordBrowser(scope, message.Action)
			}
		default:
			err = errors.New("unsupported browser operation")
		}
	}
	if err != nil {
		response.Error = err.Error()
	}
	return response
}

func (worker *nativeBrowserWorker) start() error {
	if worker.startProxy == nil || worker.observe == nil {
		return errors.New("native Browser relay is unavailable")
	}
	if err := worker.startAppsAndProxy(); err != nil {
		return err
	}
	if worker.httpRead == nil {
		return errors.New("native Browser App observations are not ready")
	}
	command, err := newWorkerCmd(context.Background(), "/usr/local/bin/kabiro-browser-worker")
	if err != nil {
		return err
	}
	command.Stderr = io.Discard
	if worker.input, err = command.StdinPipe(); err != nil {
		return errors.New("browser tool input unavailable")
	}
	output, err := command.StdoutPipe()
	if err != nil {
		return errors.New("browser tool output unavailable")
	}
	if command.Start() != nil {
		return errors.New("browser tool process failed to start")
	}
	worker.process, worker.wait, worker.responses = command, make(chan error, 1), make(chan browserMCPReply, 4)
	go func() { worker.wait <- command.Wait() }()
	go func() {
		defer close(worker.responses)
		scanner := bufio.NewScanner(output)
		scanner.Buffer(make([]byte, 65536), 3<<20)
		for scanner.Scan() {
			var reply browserMCPReply
			if json.Unmarshal(scanner.Bytes(), &reply) != nil || reply.ID == 0 {
				continue
			}
			select {
			case worker.responses <- reply:
			case <-worker.ctx.Done():
				return
			}
		}
	}()
	bounded, end := context.WithTimeout(worker.ctx, procutil.BrowserOpenTimeout)
	defer end()
	initialized, err := worker.rpc(bounded, "initialize", map[string]any{
		"protocolVersion": "2025-06-18", "capabilities": map[string]any{},
		"clientInfo": map[string]string{"name": "kabiro-native-browser", "version": "1"},
	})
	if err != nil {
		return err
	}
	var identity struct {
		ServerInfo struct{ Version string } `json:"serverInfo"`
	}
	if json.Unmarshal(initialized, &identity) != nil || identity.ServerInfo.Version != browserMCPVersion {
		return errors.New("browser MCP did not report the pinned upstream version")
	}
	if json.NewEncoder(worker.input).Encode(map[string]string{"jsonrpc": "2.0", "method": "notifications/initialized"}) != nil {
		return errors.New("browser MCP initialization was not confirmed")
	}
	return nil
}

func (worker *nativeBrowserWorker) cachedObservation(scope RuntimeRequest, app string) *InspectionContext {
	if scope.Call.Name == "browser_open" || worker.lastObs == nil || worker.lastObsApp != app ||
		worker.lastObs.SessionID != scope.SessionID || worker.lastObs.TurnID != scope.TurnID ||
		time.Since(worker.lastObsAt) >= browserObservationCacheTTL {
		return nil
	}
	cloned := *worker.lastObs
	cloned.RecordingTimeMS, cloned.Page = nil, ""
	return &cloned
}

func (worker *nativeBrowserWorker) validateAndCacheObservation(scope RuntimeRequest, obs *InspectionContext, err error) (*InspectionContext, error) {
	if err != nil {
		return nil, err
	}
	if obs == nil || obs.SessionID != scope.SessionID || obs.TurnID != scope.TurnID ||
		obs.AttemptID != worker.assignment.RuntimeAttemptID || obs.Generation != worker.assignment.Generation ||
		obs.App != worker.app || !CommitPattern.MatchString(obs.HeadCommit) {
		return nil, errors.New("Browser observation does not match this execution scope")
	}
	cached := *obs
	cached.RecordingTimeMS, cached.Page = nil, ""
	worker.lastObs, worker.lastObsApp, worker.lastObsAt = &cached, worker.app, time.Now()
	return obs, nil
}

func (worker *nativeBrowserWorker) observationFor(ctx context.Context, scope RuntimeRequest) (*InspectionContext, error) {
	if cached := worker.cachedObservation(scope, worker.app); cached != nil {
		return cached, nil
	}
	obs, err := worker.observe(ctx, scope, worker.app)
	return worker.validateAndCacheObservation(scope, obs, err)
}

func (worker *nativeBrowserWorker) call(scope RuntimeRequest) (string, error) {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if worker.closed || worker.ctx.Err() != nil {
		return "", errors.New("browser session is no longer active")
	}
	if worker.process == nil {
		if scope.Call.Name != "browser_open" {
			return "", errors.New("open a declared App before inspecting it")
		}
		if _, err := resolveBrowserTool(worker.assignment.Channels, 0, scope.Call); err != nil {
			return "", err
		}
		if err := worker.start(); err != nil {
			worker.abort()
			return "", err
		}
	}
	timeout := procutil.BrowserCallTimeout
	if scope.Call.Name == "browser_open" {
		timeout = procutil.BrowserOpenTimeout
	}
	bounded, end := context.WithTimeout(worker.ctx, timeout)
	defer end()
	if worker.pendingApp != "" {
		if scope.Call.Name != "browser_snapshot" {
			return "", errors.New("inspect a fresh browser_snapshot before another browser action")
		}
		for {
			pages, err := worker.rpc(bounded, "tools/call", map[string]any{"name": "list_pages", "arguments": map[string]any{}})
			if err != nil {
				worker.abort()
				return "", err
			}
			if err = worker.selectDeclaredPage(pages, worker.pendingApp); err == nil {
				break
			}
			if !errors.Is(err, errBrowserPagePending) {
				return "", err
			}
			select {
			case <-bounded.Done():
				return "", errBrowserPagePending
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	dispatch, err := resolveBrowserTool(worker.assignment.Channels, worker.pageID, scope.Call)
	if err != nil {
		return "", err
	}
	var startPos *int64
	if scope.Call.Name != "browser_http_observations" {
		startPos = worker.activeRecordingPosMS()
	}
	type obsOutcome struct {
		obs *InspectionContext
		err error
	}
	var obsCh chan obsOutcome
	obsTargetApp := worker.app
	if scope.Call.Name == "browser_open" {
		obsTargetApp = dispatch.App
	}
	if dispatch.Name != "kabiro_http_observations" && obsTargetApp != "" && worker.observe != nil && worker.cachedObservation(scope, obsTargetApp) == nil {
		obsCtx, obsCancel := context.WithCancel(bounded)
		defer obsCancel()
		obsCh = make(chan obsOutcome, 1)
		observeFn := worker.observe
		go func() { o, e := observeFn(obsCtx, scope, obsTargetApp); obsCh <- obsOutcome{o, e} }()
	}
	var raw json.RawMessage
	if dispatch.Name == "kabiro_http_observations" {
		if raw, err = worker.httpRead(bounded, worker.app, dispatch.After); err != nil {
			return `{"isError":true,"content":[{"type":"text","text":"Browser HTTP observations unavailable. No App request ran; missing metadata remains unknown."}]}`, nil
		}
	} else {
		raw, err = worker.rpc(bounded, "tools/call", map[string]any{"name": dispatch.Name, "arguments": dispatch.Arguments})
	}
	if err != nil {
		worker.abort()
		return "", err
	}
	var completedPos *int64
	if scope.Call.Name != "browser_http_observations" {
		completedPos = worker.activeRecordingPosMS()
	}
	result, err := boundBrowserResult(scope.Call.Name, raw)
	if err != nil {
		worker.abort()
		return "", err
	}
	if result.IsError {
		if scope.Call.Name == "browser_open" {
			worker.pendingApp = dispatch.App
		}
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
	if scope.Call.Name == "browser_open" {
		if err := worker.selectDeclaredPage(raw, dispatch.App); err != nil {
			return "", err
		}
	}
	if page := browserObservedPage(raw, worker.app, worker.pageID); page != "" {
		worker.pagePath = page
	}
	cuePos := completedPos
	if cuePos == nil {
		cuePos = startPos
	}
	worker.recordBrowserObservationCues(scope.Call.Name, dispatch, raw, cuePos)
	var obs *InspectionContext
	if obsCh != nil {
		outcome := <-obsCh
		obs, err = worker.validateAndCacheObservation(scope, outcome.obs, outcome.err)
	} else {
		obs, err = worker.observationFor(bounded, scope)
	}
	if err != nil {
		worker.abort()
		return "", err
	}
	obsPos := startPos
	if obsPos == nil {
		obsPos = completedPos
	}
	obs.RecordingTimeMS, obs.Page = obsPos, worker.pagePath
	result.StructuredContent = obs
	encoded, err := json.Marshal(result)
	return string(encoded), err
}

func (worker *nativeBrowserWorker) callDesktop(ctx context.Context, scope RuntimeRequest) (string, error) {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if worker.closed || worker.ctx.Err() != nil {
		return "", errors.New("desktop session is no longer active")
	}
	if scope.Call.Name == "desktop_shell" {
		if worker.desktopSandboxDir == "" {
			var err error
			if worker.desktopSandboxDir, err = createDisposableSandboxDir(); err != nil {
				return "", err
			}
		}
		return runDisposableShellInDir(ctx, worker.desktopSandboxDir, scope.Call.Arguments)
	}
	if state, ok := readDesktopSessionState(desktopReadyPath); ok {
		worker.desktopDriver = newAgentDesktopDriverFromState(state)
	} else if worker.desktopDriver == nil {
		worker.desktopDriver = newAgentDesktopDriver("")
	}
	startPos := worker.activeRecordingPosMS()
	output, err := worker.desktopDriver.Execute(ctx, scope.Call.Name, scope.Call.Arguments)
	if err == nil {
		desktopPos := worker.activeRecordingPosMS()
		if desktopPos == nil {
			desktopPos = startPos
		}
		if desktopPos != nil {
			worker.recordDesktopActionCue(scope.Call.Name, scope.Call.Arguments, *desktopPos)
		}
	}
	return string(output), err
}

func (worker *nativeBrowserWorker) ensurePreviewDesktop(ctx context.Context) error {
	worker.mu.Lock()
	if worker.closed || worker.ctx.Err() != nil {
		worker.mu.Unlock()
		return errors.New("preview desktop session is no longer active")
	}
	if worker.process == nil {
		if err := worker.startAppsAndProxy(); err != nil {
			worker.mu.Unlock()
			return err
		}
		command, err := newWorkerCmd(context.Background(), "/usr/local/bin/kabiro-browser-worker", "--preview")
		if err != nil {
			worker.stopProxyLocked()
			worker.mu.Unlock()
			return err
		}
		command.Stdout, command.Stderr = io.Discard, io.Discard
		if err := command.Start(); err != nil {
			worker.stopProxyLocked()
			worker.mu.Unlock()
			return errors.New("preview desktop worker failed to start")
		}
		worker.process, worker.wait = command, make(chan error, 1)
		go func() { worker.wait <- command.Wait() }()
	}
	worker.mu.Unlock()
	return waitForXvncReady(ctx, 4*time.Second)
}

func (worker *nativeBrowserWorker) close() error {
	worker.cancel()
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if worker.closed {
		return nil
	}
	worker.recordingMu.Lock()
	if worker.recordingFile != nil {
		_ = worker.recordingFile.Close()
		worker.recordingFile = nil
	}
	worker.recordingMu.Unlock()
	if worker.desktopRecorder != nil {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = worker.desktopRecorder.Stop(stopCtx)
		stopCancel()
		worker.desktopRecorder = nil
	}
	if worker.input != nil {
		worker.input.Close()
	}
	if worker.process != nil && worker.process.Process != nil {
		procutil.TerminateAssignedProcess(worker.process)
	}
	worker.stopProxyLocked()
	if worker.wait != nil {
		if !waitErrChan(worker.wait, 8*time.Second) {
			procutil.StopAssignedProcess(worker.process)
			if !waitErrChan(worker.wait, 2*time.Second) {
				return errors.New("browser process cleanup was not confirmed")
			}
		}
		worker.wait = nil
	}
	if worker.desktopSandboxDir != "" {
		_ = os.RemoveAll(worker.desktopSandboxDir)
		worker.desktopSandboxDir = ""
	}
	worker.recordingMu.Lock()
	worker.closed = true
	worker.recordingMu.Unlock()
	return nil
}
