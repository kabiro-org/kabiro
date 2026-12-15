package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var (
	CommitPattern       = regexp.MustCompile(`^[a-f0-9]{40}$`)
	browserUIDPattern   = regexp.MustCompile(`^[0-9]{1,12}_[0-9]{1,12}$`)
	browserOwnerPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type ToolCall struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type RuntimeRequest struct {
	SessionID      string    `json:"sessionId"`
	TurnID         string    `json:"turnId"`
	AgentSessionID string    `json:"agentSessionId"`
	OwnerID        string    `json:"ownerId"`
	ExpiresAt      time.Time `json:"expiresAt"`
	Call           ToolCall  `json:"call"`
}

type InspectionContext struct {
	SessionID           string `json:"sessionId"`
	TurnID              string `json:"turnId"`
	AttemptID           string `json:"runtimeAttemptId"`
	Generation          uint64 `json:"generation"`
	App                 string `json:"app"`
	HeadCommit          string `json:"headCommit"`
	WorkingTreeModified bool   `json:"workingTreeModified"`
	ObservedAt          string `json:"observedAt"`
	RecordingTimeMS     *int64 `json:"recordingTimeMs,omitempty"`
	Page                string `json:"page,omitempty"`
}

type browserMCPReply struct {
	ID     int             `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

type browserToolDispatch struct {
	Name      string
	Arguments map[string]any
	App       string
	After     uint64
}

func NewBoundedOutput() *procutil.BoundedWriter {
	return procutil.NewStrictBoundedBuffer(128<<10, errors.New("browser observation exceeds its bound"))
}

func decodeBrowserRuntimeRequest(message protocol.Message, assignment protocol.Assignment, checkLease bool) (RuntimeRequest, error) {
	invalid := errors.New("browser operation does not match its admitted execution scope")
	if len(message.Data) > 16384 {
		return RuntimeRequest{}, invalid
	}
	request, err := protocol.DecodeStrictJSON[RuntimeRequest](strings.NewReader(message.Data))
	if err != nil ||
		message.OperationID == "" || message.AttemptID != assignment.RuntimeAttemptID || message.Generation != assignment.Generation ||
		!protocol.IdentityPattern.MatchString(request.SessionID) || !protocol.IdentityPattern.MatchString(request.TurnID) ||
		!browserOwnerPattern.MatchString(request.OwnerID) || !strings.HasPrefix(request.AgentSessionID, "ses") ||
		len(request.AgentSessionID) > 200 {
		return request, invalid
	}
	if checkLease && (time.Until(request.ExpiresAt) <= 0 || time.Until(request.ExpiresAt) > 30*time.Second) {
		return request, errors.New("browser execution lease is expired or exceeds its bound")
	}
	return request, nil
}

// DecodeInspectionRequest decodes the private Parent operation carrying only the declared App.
func DecodeInspectionRequest(message protocol.Message, assignment protocol.Assignment) (RuntimeRequest, string, error) {
	if message.Type != "operation-request" || message.Action != "browser-inspection" ||
		assignment.RuntimeAttemptID == "" || assignment.Generation == 0 {
		return RuntimeRequest{}, "", errors.New("browser inspection requires its exact Parent operation")
	}
	scope, err := decodeBrowserRuntimeRequest(message, assignment, true)
	if err != nil {
		return scope, "", err
	}
	arguments, err := protocol.DecodeStrictJSON[struct {
		App string `json:"app"`
	}](bytes.NewReader(scope.Call.Arguments))
	if scope.Call.Name != "browser-inspection" || err != nil || !protocol.ChannelPattern.MatchString(arguments.App) {
		return scope, "", errors.New("browser inspection requires only its declared App")
	}
	for _, ch := range assignment.Channels {
		if ch.Kind == "app" && ch.Name == arguments.App {
			return scope, arguments.App, nil
		}
	}
	return scope, "", errors.New("browser App is not declared in this Workspace")
}

func browserObservedPage(raw json.RawMessage, app string, pageID int) string {
	var result struct {
		Structured struct {
			Snapshot struct {
				Role string `json:"role"`
				URL  string `json:"url"`
			} `json:"snapshot"`
			Pages []struct {
				ID       int    `json:"id"`
				URL      string `json:"url"`
				Selected bool   `json:"selected"`
			} `json:"pages"`
			NavigatedToURL string `json:"navigatedToUrl"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &result) != nil {
		return ""
	}
	address := result.Structured.NavigatedToURL
	for _, page := range result.Structured.Pages {
		if page.ID == pageID && page.Selected {
			address = page.URL
		}
	}
	if result.Structured.Snapshot.Role == "RootWebArea" {
		address = result.Structured.Snapshot.URL
	}
	parsed, err := url.Parse(address)
	if err != nil || parsed.Scheme != "http" || parsed.Host != app+".kabiro.invalid" || parsed.User != nil {
		return ""
	}
	path := parsed.EscapedPath()
	if path == "" {
		path = "/"
	}
	if len(path) > 2048 {
		return ""
	}
	return path
}

func resolveBrowserTool(channels []protocol.Channel, pageID int, call ToolCall) (browserToolDispatch, error) {
	denied := errors.New("unsupported browser tool or arguments")
	decode := func(value any) error {
		if len(call.Arguments) > 8192 || !bytes.HasPrefix(bytes.TrimSpace(call.Arguments), []byte("{")) {
			return denied
		}
		dec := json.NewDecoder(bytes.NewReader(call.Arguments))
		dec.DisallowUnknownFields()
		if dec.Decode(value) != nil || dec.Decode(new(any)) != io.EOF {
			return denied
		}
		return nil
	}
	if call.Name == "browser_open" {
		var a struct {
			App  string `json:"app"`
			Path string `json:"path"`
		}
		if decode(&a) != nil {
			return browserToolDispatch{}, denied
		}
		if a.Path == "" {
			a.Path = "/"
		}
		if len(a.Path) > 2048 || !strings.HasPrefix(a.Path, "/") ||
			strings.HasPrefix(a.Path, "//") || strings.ContainsAny(a.Path, "\\\r\n\x00") {
			return browserToolDispatch{}, denied
		}
		if parsed, err := url.ParseRequestURI(a.Path); err != nil || parsed.IsAbs() || parsed.Host != "" {
			return browserToolDispatch{}, denied
		}
		for _, ch := range channels {
			if ch.Kind == "app" && ch.Name == a.App && protocol.ChannelPattern.MatchString(ch.Name) {
				d := browserToolDispatch{
					Name: "new_page", App: ch.Name,
					Arguments: map[string]any{"url": "http://" + ch.Name + ".kabiro.invalid" + a.Path, "timeout": 10000},
				}
				if pageID > 0 {
					d.Name, d.Arguments["pageId"] = "navigate_page", pageID
				}
				return d, nil
			}
		}
		return browserToolDispatch{}, errors.New("browser App is not declared in this Workspace")
	}
	if pageID <= 0 {
		return browserToolDispatch{}, errors.New("open a declared App before inspecting it")
	}
	d := browserToolDispatch{Arguments: map[string]any{"pageId": pageID}}
	switch call.Name {
	case "browser_http_observations":
		var a struct {
			After json.RawMessage `json:"after"`
		}
		if decode(&a) != nil || (len(a.After) > 0 && (bytes.Equal(bytes.TrimSpace(a.After), []byte("null")) ||
			json.Unmarshal(a.After, &d.After) != nil || d.After > maxBrowserObservationCursor)) {
			return browserToolDispatch{}, denied
		}
		d.Name = "kabiro_http_observations"
	case "browser_snapshot", "browser_console", "browser_screenshot":
		if decode(&struct{}{}) != nil {
			return browserToolDispatch{}, denied
		}
		switch call.Name {
		case "browser_snapshot":
			d.Name, d.Arguments["verbose"] = "take_snapshot", false
		case "browser_console":
			d.Name = "list_console_messages"
			d.Arguments["pageSize"], d.Arguments["includePreservedMessages"], d.Arguments["includeStackTraces"] = 20, false, false
		case "browser_screenshot":
			d.Name = "take_screenshot"
			d.Arguments["format"], d.Arguments["quality"], d.Arguments["fullPage"] = "jpeg", 75, false
		}
	case "browser_click":
		var a struct {
			UID string `json:"uid"`
		}
		if decode(&a) != nil || !browserUIDPattern.MatchString(a.UID) {
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["uid"], d.Arguments["includeSnapshot"] = "click", a.UID, false
	case "browser_fill":
		var a struct {
			UID   string `json:"uid"`
			Value string `json:"value"`
		}
		if decode(&a) != nil || !browserUIDPattern.MatchString(a.UID) || len(a.Value) > 4096 || strings.ContainsRune(a.Value, 0) {
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["uid"], d.Arguments["value"], d.Arguments["includeSnapshot"] = "fill", a.UID, a.Value, false
	case "browser_wait":
		var a struct {
			Text string `json:"text"`
		}
		if decode(&a) != nil || len(a.Text) == 0 || len(a.Text) > 256 {
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["text"], d.Arguments["timeout"] = "wait_for", []string{a.Text}, 5000
	case "browser_resize":
		var a struct {
			Width  int `json:"width"`
			Height int `json:"height"`
		}
		if decode(&a) != nil || a.Width < 320 || a.Width > 1280 || a.Height < 240 || a.Height > 720 {
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["width"], d.Arguments["height"] = "resize_page", a.Width, a.Height
	case "browser_press_key":
		var a struct {
			Key string `json:"key"`
		}
		if decode(&a) != nil {
			return browserToolDispatch{}, denied
		}
		switch a.Key {
		case "Tab", "Shift+Tab", "Enter", "Space", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End":
		default:
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["key"], d.Arguments["includeSnapshot"] = "press_key", a.Key, false
	default:
		return browserToolDispatch{}, denied
	}
	return d, nil
}

type browserMCPContent struct {
	IsError           bool               `json:"isError,omitempty"`
	Content           []browserMCPItem   `json:"content"`
	StructuredContent *InspectionContext `json:"structuredContent,omitempty"`
}

type browserMCPItem struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
}

func (result browserMCPContent) MarshalJSON() ([]byte, error) {
	content := make([]map[string]string, 0, len(result.Content))
	for _, item := range result.Content {
		if item.Type == "text" {
			content = append(content, map[string]string{"type": "text", "text": item.Text})
		} else {
			content = append(content, map[string]string{"type": item.Type, "mimeType": item.MimeType, "data": item.Data})
		}
	}
	return json.Marshal(struct {
		IsError           bool                `json:"isError,omitempty"`
		Content           []map[string]string `json:"content"`
		StructuredContent *InspectionContext  `json:"structuredContent,omitempty"`
	}{result.IsError, content, result.StructuredContent})
}

func validateBoundedJPEG(encoded string, maxBytes int) error {
	maxEncoded := base64.StdEncoding.EncodedLen(maxBytes)
	if len(encoded) == 0 || len(encoded) > maxEncoded {
		return errors.New("browser screenshot exceeds its image bound")
	}
	if len(encoded) == maxEncoded && maxBytes%3 != 0 {
		pad := 0
		if strings.HasSuffix(encoded, "==") {
			pad = 2
		} else if strings.HasSuffix(encoded, "=") {
			pad = 1
		}
		if (len(encoded)/4)*3-pad > maxBytes {
			return errors.New("browser screenshot exceeds its image bound")
		}
	}
	cfg, err := jpeg.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(encoded)))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 1280 || cfg.Height > 720 {
		return errors.New("browser screenshot dimensions are invalid")
	}
	return nil
}

func boundBrowserResult(name string, raw []byte) (browserMCPContent, error) {
	invalid := errors.New("browser observation exceeds its bounds or has unsupported content")
	var result browserMCPContent
	if len(raw) > 3<<20 || json.Unmarshal(raw, &result) != nil || len(result.Content) == 0 || len(result.Content) > 16 {
		return browserMCPContent{}, invalid
	}
	result.StructuredContent = nil
	remaining := 32 << 10
	if name == "browser_console" {
		remaining = 8 << 10
	}
	images := 0
	for i := range result.Content {
		item := &result.Content[i]
		switch item.Type {
		case "text":
			if item.Data != "" || item.MimeType != "" {
				return browserMCPContent{}, invalid
			}
			if len(item.Text) > remaining {
				const notice = "\n[Kabiro truncated this App observation]"
				end := remaining
				if remaining >= len(notice) {
					end -= len(notice)
				}
				for end > 0 && !utf8.ValidString(item.Text[:end]) {
					end--
				}
				item.Text = item.Text[:end]
				if remaining >= len(notice) {
					item.Text += notice
				}
			}
			remaining -= len(item.Text)
		case "image":
			images++
			if name != "browser_screenshot" || images > 1 || item.MimeType != "image/jpeg" || item.Text != "" {
				return browserMCPContent{}, invalid
			}
			if err := validateBoundedJPEG(item.Data, 2_000_000); err != nil {
				return browserMCPContent{}, invalid
			}
		default:
			return browserMCPContent{}, invalid
		}
	}
	return result, nil
}

type desktopDriver interface {
	Name() string
	Available() bool
	Execute(ctx context.Context, tool string, args json.RawMessage) ([]byte, error)
}

type agentDesktopDriver struct {
	binary, statePath string
	state             desktopSessionState
}

func newAgentDesktopDriver(session string) *agentDesktopDriver {
	return &agentDesktopDriver{
		binary: "/usr/local/bin/agent-desktop",
		state:  desktopSessionState{Display: desktopDisplay, AgentSessionID: session, RFBAddress: defaultVNCAddress},
	}
}

func newAgentDesktopDriverFromState(state desktopSessionState) *agentDesktopDriver {
	return &agentDesktopDriver{binary: "/usr/local/bin/agent-desktop", statePath: desktopReadyPath, state: state}
}

func (d *agentDesktopDriver) effectiveState() desktopSessionState {
	if d.statePath != "" {
		if latest, ok := readDesktopSessionState(d.statePath); ok {
			return latest
		}
	}
	return d.state
}

func (d *agentDesktopDriver) Name() string { return "agent-desktop" }

func (d *agentDesktopDriver) Available() bool {
	info, err := os.Stat(d.binary)
	return err == nil && !info.IsDir() && info.Mode()&0111 != 0
}

func validDesktopArg(value string, maxLen int) bool {
	return value != "" && len(value) <= maxLen && !strings.HasPrefix(value, "-") && !strings.ContainsAny(value, "\x00\r\n")
}

func (d *agentDesktopDriver) commandArgsFor(state desktopSessionState, tool string, raw json.RawMessage) ([]string, error) {
	base := []string{"--headed"}
	if state.AgentSessionID != "" {
		if !desktopAgentSessionIDPattern.MatchString(state.AgentSessionID) {
			return nil, errors.New("invalid desktop agent session identity")
		}
		base = append(base, "--session", state.AgentSessionID)
	}
	switch tool {
	case "desktop_snapshot":
		var a struct {
			App, WindowID   string
			InteractiveOnly *bool
		}
		if len(raw) > 0 && json.Unmarshal(raw, &a) != nil {
			return nil, errors.New("invalid desktop_snapshot arguments")
		}
		args := append(base, "snapshot")
		if a.App != "" {
			if !validDesktopArg(a.App, 256) {
				return nil, errors.New("invalid desktop_snapshot app argument")
			}
			args = append(args, "--app", a.App)
		}
		if a.WindowID != "" {
			if !validDesktopArg(a.WindowID, 256) {
				return nil, errors.New("invalid desktop_snapshot windowId argument")
			}
			args = append(args, "--window-id", a.WindowID)
		}
		if a.InteractiveOnly == nil || *a.InteractiveOnly {
			args = append(args, "-i", "--compact")
		}
		return args, nil
	case "desktop_click":
		var a struct {
			Ref, Button string
			X, Y        *int
			Double      bool
		}
		if json.Unmarshal(raw, &a) != nil || (a.Button != "" && a.Button != "left" && a.Button != "right" && a.Button != "middle") {
			return nil, errors.New("invalid desktop_click arguments")
		}
		if a.Ref != "" {
			if !validDesktopArg(a.Ref, 256) {
				return nil, errors.New("invalid desktop_click ref argument")
			}
			cmd := "click"
			if a.Double {
				cmd = "double-click"
			} else if a.Button == "right" {
				cmd = "right-click"
			}
			return append(base, cmd, a.Ref), nil
		}
		if a.X == nil || a.Y == nil || *a.X < 0 || *a.Y < 0 {
			return nil, errors.New("desktop_click requires ref or non-negative x/y coordinates")
		}
		args := append(base, "mouse-click", "--xy", fmt.Sprintf("%d,%d", *a.X, *a.Y))
		if a.Button == "right" || a.Button == "middle" {
			args = append(args, "--button", a.Button)
		}
		return args, nil
	case "desktop_type":
		var a struct{ Text, Ref string }
		if json.Unmarshal(raw, &a) != nil || a.Text == "" || strings.ContainsRune(a.Text, 0) || (a.Ref != "" && !validDesktopArg(a.Ref, 256)) {
			return nil, errors.New("invalid desktop_type arguments")
		}
		args := append(base, "type")
		if strings.HasPrefix(a.Text, "-") {
			args = append(args, "--")
		}
		if a.Ref != "" {
			args = append(args, a.Ref)
		}
		return append(args, a.Text), nil
	case "desktop_press_key":
		var a struct{ Key string }
		if json.Unmarshal(raw, &a) != nil || !validDesktopArg(a.Key, 64) || strings.ContainsAny(a.Key, " \t") {
			return nil, errors.New("invalid desktop_press_key arguments")
		}
		return append(base, "press", a.Key), nil
	case "desktop_scroll":
		var a struct {
			Direction, Ref string
			Amount         int
		}
		if json.Unmarshal(raw, &a) != nil || (a.Direction != "up" && a.Direction != "down" && a.Direction != "left" && a.Direction != "right") {
			return nil, errors.New("invalid desktop_scroll arguments")
		}
		if a.Amount <= 0 {
			a.Amount = 3
		} else if a.Amount > 100 {
			a.Amount = 100
		}
		args := append(base, "scroll")
		if a.Ref != "" {
			if !validDesktopArg(a.Ref, 256) {
				return nil, errors.New("invalid desktop_scroll ref argument")
			}
			args = append(args, a.Ref)
		}
		return append(args, "--direction", a.Direction, "--amount", strconv.Itoa(a.Amount)), nil
	case "desktop_screenshot":
		var a struct{ WindowID string }
		if len(raw) > 0 && json.Unmarshal(raw, &a) != nil {
			return nil, errors.New("invalid desktop_screenshot arguments")
		}
		if a.WindowID == "" {
			return append(base, "screenshot", "--screen", "0"), nil
		}
		if !validDesktopArg(a.WindowID, 256) {
			return nil, errors.New("invalid desktop_screenshot windowId argument")
		}
		return append(base, "screenshot", "--window-id", a.WindowID), nil
	case "desktop_launch":
		var a struct {
			App  string
			Args []string
		}
		if json.Unmarshal(raw, &a) != nil || !validDesktopArg(a.App, 256) {
			return nil, errors.New("invalid desktop_launch arguments")
		}
		args := append(base, "launch", a.App)
		for _, extra := range a.Args {
			if strings.ContainsRune(extra, 0) {
				return nil, errors.New("invalid desktop_launch extra argument")
			}
			args = append(args, "--arg="+extra)
		}
		return args, nil
	default:
		return nil, errors.New("unsupported desktop computer-use tool")
	}
}
