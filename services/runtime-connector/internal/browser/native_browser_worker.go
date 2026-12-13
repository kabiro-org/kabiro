package browser

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const nativeBrowserDirectory = "/kabiro/browser"

var (
	browserOwnerPattern   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	errBrowserPagePending = errors.New("declared App navigation has not committed a page yet")
)

type RuntimeRequest struct {
	SessionID      string    `json:"sessionId"`
	TurnID         string    `json:"turnId"`
	AgentSessionID string    `json:"agentSessionId"`
	OwnerID        string    `json:"ownerId"`
	ExpiresAt      time.Time `json:"expiresAt"`
	Call           ToolCall  `json:"call"`
}

// NewBoundedOutput returns a 128 KiB strict bounded buffer for native browser
// tool output and read-only Source observations.
func NewBoundedOutput() *procutil.BoundedWriter {
	return procutil.NewStrictBoundedBuffer(128<<10, errors.New("browser observation exceeds its bound"))
}

func decodeBrowserRuntimeRequest(message protocol.Message, assignment protocol.Assignment) (RuntimeRequest, error) {
	invalid := errors.New("browser operation does not match its admitted execution scope")
	var request RuntimeRequest
	decoder := json.NewDecoder(strings.NewReader(message.Data))
	decoder.DisallowUnknownFields()
	if len(message.Data) > 16384 || decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF ||
		message.OperationID == "" || message.AttemptID != assignment.RuntimeAttemptID || message.Generation != assignment.Generation ||
		!protocol.IdentityPattern.MatchString(request.SessionID) || !protocol.IdentityPattern.MatchString(request.TurnID) ||
		!browserOwnerPattern.MatchString(request.OwnerID) || !strings.HasPrefix(request.AgentSessionID, "ses") ||
		len(request.AgentSessionID) > 200 {
		return request, invalid
	}
	if message.Action != "browser-close" && (time.Until(request.ExpiresAt) <= 0 || time.Until(request.ExpiresAt) > 30*time.Second) {
		return request, errors.New("browser execution lease is expired or exceeds its bound")
	}
	return request, nil
}

func sameBrowserScope(left, right RuntimeRequest) bool {
	return left.SessionID == right.SessionID && left.TurnID == right.TurnID &&
		left.OwnerID == right.OwnerID && left.AgentSessionID == right.AgentSessionID
}

// One local tool process in one dedicated native Browser Actor. The Actor's
// creation/deletion, image, placement and resource limits belong to Kabiro's
// persisted native binding and Substrate, never this process owner.
type nativeBrowserWorker struct {
	assignment protocol.Assignment
	scope      RuntimeRequest
	directory  string
	ctx        context.Context
	cancel     context.CancelFunc

	// mu serializes browser/desktop execution, process lifecycle, and recording I/O.
	mu sync.Mutex
	// stateMu is a leaf lock (never acquires mu) for non-blocking lease renewal
	// and recording-finish status polls while a slow call holds mu.
	stateMu         sync.Mutex
	expiresAt       time.Time
	leaseTimer      *time.Timer
	leaseGen        uint64
	recordingFinish *browserRecordingFinalization

	input             io.WriteCloser
	responses         chan browserMCPReply
	process           *exec.Cmd
	wait              chan error
	sequence          int
	pageID            int
	app               string
	pendingApp        string
	pagePath          string
	closed            bool
	recordingStarted  time.Time
	recordingEnded    time.Time
	recordingBytes    int64
	recordingIndexed  bool
	recordingDir      string
	desktopRecorder   desktopRecorder
	newRecorder       func(display, outputPath string) (desktopRecorder, error)
	desktopDriver     desktopDriver
	desktopSandboxDir string

	observe    func(context.Context, RuntimeRequest, string) (*InspectionContext, error)
	httpRead   func(context.Context, string, uint64) (json.RawMessage, error)
	startProxy func(context.Context) (func(), error)
	proxyStop  func()
	command    browserRecordingCommand
}

func newNativeBrowserWorker(ctx context.Context, assignment protocol.Assignment, scope RuntimeRequest) *nativeBrowserWorker {
	live, cancel := context.WithCancel(ctx)
	return &nativeBrowserWorker{
		assignment:  assignment,
		scope:       scope,
		directory:   nativeBrowserDirectory,
		ctx:         live,
		cancel:      cancel,
		command:     runNativeBrowserCommand,
		newRecorder: defaultDesktopRecorder,
	}
}

func runNativeBrowserCommand(ctx context.Context, executable string, arguments ...string) ([]byte, error) {
	command := exec.CommandContext(ctx, executable, arguments...)
	if err := prepareNativeBrowserProcess(command); err != nil {
		return nil, err
	}
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/tmp", "CI=1"}
	command.Dir = "/tmp"
	output := NewBoundedOutput()
	command.Stdout, command.Stderr = output, io.Discard
	if command.Run() != nil {
		return nil, errors.New("native Browser file operation was not confirmed")
	}
	return output.Bytes(), nil
}

// writeAppsConfig atomically writes apps.json with explicit 0755/0444 modes so
// UID 1000 workers can read it even when the parent inherits umask 077.
func (worker *nativeBrowserWorker) writeAppsConfig() error {
	content, err := json.Marshal(worker.assignment.Channels)
	if err != nil {
		return err
	}
	config := filepath.Join(worker.directory, "config")
	if err := os.MkdirAll(config, 0755); err != nil {
		return err
	}
	if err := os.Chmod(config, 0755); err != nil {
		return err
	}
	file, err := os.CreateTemp(config, ".apps.json-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, written := file.Write(content)
	protected := file.Chmod(0444)
	closed := file.Close()
	if err := errors.Join(written, protected, closed); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(config, "apps.json"))
}

func (worker *nativeBrowserWorker) renewAuthority(scope RuntimeRequest, renewal bool) error {
	worker.stateMu.Lock()
	defer worker.stateMu.Unlock()
	if !sameBrowserScope(worker.scope, scope) || worker.ctx.Err() != nil {
		return errors.New("browser renewal does not own this execution")
	}
	if !worker.expiresAt.IsZero() && !time.Now().Before(worker.expiresAt) {
		return errors.New("browser execution authority ended")
	}
	// An explicit renewal may shorten authority. A call admitted before a newer
	// renewal must not overwrite it with its stale startup deadline.
	if renewal || worker.expiresAt.IsZero() {
		worker.expiresAt = scope.ExpiresAt
		worker.scheduleLeaseTimerLocked()
	}
	return nil
}

func (worker *nativeBrowserWorker) scheduleLeaseTimerLocked() {
	if worker.leaseTimer != nil {
		worker.leaseTimer.Stop()
		worker.leaseTimer = nil
	}
	worker.leaseGen++
	gen := worker.leaseGen
	delay := time.Until(worker.expiresAt)
	if delay <= 0 {
		worker.cancel()
		go worker.close()
		return
	}
	worker.leaseTimer = time.AfterFunc(delay, func() {
		worker.stateMu.Lock()
		if worker.leaseGen != gen || worker.ctx.Err() != nil {
			worker.stateMu.Unlock()
			return
		}
		if rem := time.Until(worker.expiresAt); rem > 0 {
			worker.scheduleLeaseTimerLocked()
			worker.stateMu.Unlock()
			return
		}
		worker.stateMu.Unlock()
		worker.cancel()
		_ = worker.close()
	})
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
		if current.ID <= 0 {
			return errors.New("browser did not retain the declared App page identity")
		}
		if current.URL == "about:blank" {
			pending = true
		} else if !strings.HasPrefix(current.URL, "http://"+app+".kabiro.invalid/") {
			return errors.New("browser did not retain the declared App page identity")
		}
		pageID = current.ID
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
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	scope, err := decodeBrowserRuntimeRequest(message, worker.assignment)
	if err == nil && !sameBrowserScope(worker.scope, scope) {
		err = errors.New("browser operation does not match its admitted execution scope")
	}
	if err == nil && (ctx.Err() != nil || worker.ctx.Err() != nil) && message.Action != "browser-close" {
		err = errors.New("browser session is no longer active")
	}
	if err == nil {
		switch message.Action {
		case "browser-call":
			response.Data, err = worker.call(scope)
		case "desktop-call":
			response.Data, err = worker.callDesktop(ctx, scope)
		case "browser-renew":
			// Renewal before the first tool call must not create execution.
			worker.stateMu.Lock()
			started := !worker.expiresAt.IsZero()
			worker.stateMu.Unlock()
			if started {
				err = worker.renewAuthority(scope, true)
			}
		case "browser-close":
			err = worker.close()
		case "browser-recording-start", "browser-recording-finish", "browser-recording-chunk":
			if message.Action == "browser-recording-finish" {
				// Status polls must not wait on mu while the encoder drains.
				response.Data, err = worker.recordBrowser(scope, message.Action)
				break
			}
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
	for _, path := range []string{worker.directory, filepath.Join(worker.directory, "config")} {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode()&0022 != 0 {
			return errors.New("native Browser control directory is unavailable")
		}
	}
	if err := worker.writeAppsConfig(); err != nil {
		return errors.New("browser App assignment could not be written")
	}
	content, _ := json.Marshal(worker.scope)
	file, err := os.OpenFile(filepath.Join(worker.directory, "scope.json"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0400)
	if err != nil {
		return errors.New("browser session requires owned cleanup after parent restart; do not replay a UI mutation")
	}
	_, written := file.Write(content)
	if errors.Join(written, file.Close()) != nil {
		return errors.New("browser execution scope could not be recorded")
	}
	cleanup, err := worker.startProxy(worker.ctx)
	if err != nil {
		return err
	}
	worker.proxyStop = cleanup
	if worker.httpRead == nil {
		return errors.New("native Browser App observations are not ready")
	}
	command := exec.Command("/usr/local/bin/kabiro-browser-worker")
	if err := prepareNativeBrowserProcess(command); err != nil {
		return err
	}
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/tmp", "CI=1"}
	command.Dir, command.Stderr = "/tmp", io.Discard
	worker.input, err = command.StdinPipe()
	if err != nil {
		return errors.New("browser tool input unavailable")
	}
	output, err := command.StdoutPipe()
	if err != nil {
		return errors.New("browser tool output unavailable")
	}
	if command.Start() != nil {
		return errors.New("browser tool process failed to start")
	}
	worker.process, worker.wait = command, make(chan error, 1)
	go func() { worker.wait <- command.Wait() }()
	worker.responses = make(chan browserMCPReply, 4)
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

func (worker *nativeBrowserWorker) call(scope RuntimeRequest) (string, error) {
	worker.mu.Lock()
	unopened := worker.process == nil && scope.Call.Name != "browser_open"
	worker.mu.Unlock()
	if unopened {
		return "", errors.New("open a declared App before inspecting it")
	}
	if err := worker.renewAuthority(scope, false); err != nil {
		return "", err
	}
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
			worker.cancel()
			go worker.close()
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
				worker.cancel()
				go worker.close()
				return "", err
			}
			err = worker.selectDeclaredPage(pages, worker.pendingApp)
			if err == nil {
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
	var position *int64
	if scope.Call.Name != "browser_http_observations" && !worker.recordingStarted.IsZero() && worker.recordingEnded.IsZero() {
		position = readBrowserRecordingPosition(worker.recordingDirectory())
	}
	var raw json.RawMessage
	if dispatch.Name == "kabiro_http_observations" {
		raw, err = worker.httpRead(bounded, worker.app, dispatch.After)
		if err != nil {
			return `{"isError":true,"content":[{"type":"text","text":"Browser HTTP observations unavailable. No App request ran; missing metadata remains unknown."}]}`, nil
		}
	} else {
		raw, err = worker.rpc(bounded, "tools/call", map[string]any{"name": dispatch.Name, "arguments": dispatch.Arguments})
	}
	if err != nil {
		worker.cancel()
		go worker.close()
		return "", err
	}
	result, err := boundBrowserResult(scope.Call.Name, raw)
	if err != nil {
		worker.cancel()
		go worker.close()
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
	result.StructuredContent, err = worker.observe(bounded, scope, worker.app)
	if err != nil {
		worker.cancel()
		go worker.close()
		return "", err
	}
	observed := result.StructuredContent
	if observed == nil || observed.SessionID != scope.SessionID || observed.TurnID != scope.TurnID ||
		observed.AttemptID != worker.assignment.RuntimeAttemptID || observed.Generation != worker.assignment.Generation ||
		observed.App != worker.app || !CommitPattern.MatchString(observed.HeadCommit) {
		worker.cancel()
		go worker.close()
		return "", errors.New("Browser observation does not match this execution scope")
	}
	observed.RecordingTimeMS, observed.Page = position, worker.pagePath
	encoded, err := json.Marshal(result)
	return string(encoded), err
}

func (worker *nativeBrowserWorker) close() error {
	worker.cancel()
	worker.stateMu.Lock()
	worker.leaseGen++
	if worker.leaseTimer != nil {
		worker.leaseTimer.Stop()
		worker.leaseTimer = nil
	}
	worker.stateMu.Unlock()
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if worker.closed {
		return nil
	}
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
	if worker.proxyStop != nil {
		worker.proxyStop()
		worker.proxyStop = nil
	}
	if worker.wait != nil {
		select {
		case err := <-worker.wait:
			_ = err
		case <-time.After(8 * time.Second):
			procutil.StopAssignedProcess(worker.process)
			select {
			case err := <-worker.wait:
				_ = err
			case <-time.After(2 * time.Second):
				return errors.New("browser process cleanup was not confirmed")
			}
		}
		worker.wait = nil
	}
	if worker.desktopSandboxDir != "" {
		_ = os.RemoveAll(worker.desktopSandboxDir)
		worker.desktopSandboxDir = ""
	}
	worker.closed = true
	return nil
}
