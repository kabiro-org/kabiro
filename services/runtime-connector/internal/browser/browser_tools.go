package browser

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/jpeg"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var browserOwnerPattern = regexp.MustCompile(`^(?:[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)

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
	Name, App, PagePath string
	Arguments           map[string]any
}

func NewBoundedOutput() *procutil.BoundedWriter {
	return procutil.NewStrictBoundedBuffer(128<<10, errors.New("browser observation exceeds its bound"))
}

func normalizeBrowserRef(raw string) (string, bool) {
	if raw == "" {
		return "", false
	}
	if strings.HasPrefix(raw, "@") {
		return raw, true
	}
	return "@" + raw, true
}

func decodeBrowserRuntimeRequest(msg protocol.Message, a protocol.Assignment, checkLease bool) (RuntimeRequest, error) {
	invalid := errors.New("browser operation does not match its admitted execution scope")
	if len(msg.Data) > 16384 {
		return RuntimeRequest{}, invalid
	}
	req, err := protocol.DecodeStrictJSON[RuntimeRequest](strings.NewReader(msg.Data))
	if err != nil || msg.OperationID == "" || msg.AttemptID != a.RuntimeAttemptID || msg.Generation != a.Generation ||
		!protocol.IdentityPattern.MatchString(req.SessionID) || !protocol.IdentityPattern.MatchString(req.TurnID) ||
		!browserOwnerPattern.MatchString(req.OwnerID) || !strings.HasPrefix(req.AgentSessionID, "ses") || len(req.AgentSessionID) > 200 {
		return req, invalid
	}
	if checkLease && (time.Until(req.ExpiresAt) <= 0 || time.Until(req.ExpiresAt) > 30*time.Second) {
		return req, errors.New("browser execution lease is expired or exceeds its bound")
	}
	return req, nil
}

// DecodeInspectionRequest decodes the private Parent operation carrying only the declared App.
func DecodeInspectionRequest(msg protocol.Message, a protocol.Assignment) (RuntimeRequest, string, error) {
	if msg.Type != "operation-request" || msg.Action != "browser-inspection" || a.RuntimeAttemptID == "" || a.Generation == 0 {
		return RuntimeRequest{}, "", errors.New("browser inspection requires its exact Parent operation")
	}
	scope, err := decodeBrowserRuntimeRequest(msg, a, true)
	if err != nil {
		return scope, "", err
	}
	args, err := protocol.DecodeStrictJSON[struct {
		App string `json:"app"`
	}](bytes.NewReader(scope.Call.Arguments))
	if scope.Call.Name != "browser-inspection" || err != nil || !protocol.ChannelPattern.MatchString(args.App) {
		return scope, "", errors.New("browser inspection requires only its declared App")
	}
	for _, ch := range a.Channels {
		if ch.Kind == "app" && ch.Name == args.App {
			return scope, args.App, nil
		}
	}
	return scope, "", errors.New("browser App is not declared in this Workspace")
}

func browserObservedPage(raw json.RawMessage, app string) string {
	var result struct {
		Structured struct {
			URL  string `json:"url"`
			Data struct {
				URL string `json:"url"`
			} `json:"data"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &result) != nil {
		return ""
	}
	addr := result.Structured.URL
	if addr == "" {
		addr = result.Structured.Data.URL
	}
	parsed, err := url.Parse(addr)
	if err != nil || parsed.Scheme != "http" || parsed.Host != app+".kabiro.invalid" || parsed.User != nil {
		return ""
	}
	p := parsed.EscapedPath()
	if p == "" {
		p = "/"
	}
	if len(p) > 2048 {
		return ""
	}
	return p
}

func resolveBrowserTool(channels []protocol.Channel, pageOpened bool, call ToolCall) (browserToolDispatch, error) {
	denied := errors.New("unsupported browser tool or arguments")
	var args struct {
		App, Path, UID, Value, Text, Key string
		Width, Height                    int
	}
	if len(call.Arguments) > 0 {
		if !bytes.HasPrefix(bytes.TrimSpace(call.Arguments), []byte("{")) || json.Unmarshal(call.Arguments, &args) != nil {
			return browserToolDispatch{}, denied
		}
	}
	if call.Name == "browser_open" {
		if args.Path == "" {
			args.Path = "/"
		}
		parsed, pErr := url.ParseRequestURI(args.Path)
		if !strings.HasPrefix(args.Path, "/") || strings.HasPrefix(args.Path, "//") ||
			strings.ContainsAny(args.Path, "\\\r\n\x00") || pErr != nil || parsed.IsAbs() || parsed.Host != "" {
			return browserToolDispatch{}, denied
		}
		for _, ch := range channels {
			if ch.Kind == "app" && ch.Name == args.App {
				return browserToolDispatch{
					Name: "agent_browser_open", App: ch.Name, PagePath: args.Path,
					Arguments: map[string]any{"url": "http://" + ch.Name + ".kabiro.invalid" + args.Path},
				}, nil
			}
		}
		return browserToolDispatch{}, errors.New("browser App is not declared in this Workspace")
	}
	if !pageOpened {
		return browserToolDispatch{}, errors.New("open a declared App before inspecting it")
	}
	d := browserToolDispatch{Arguments: map[string]any{}}
	switch call.Name {
	case "browser_snapshot":
		d.Name, d.Arguments["interactive"], d.Arguments["compact"] = "agent_browser_snapshot", true, true
	case "browser_console":
		d.Name = "agent_browser_console"
	case "browser_screenshot":
		d.Name, d.Arguments["format"], d.Arguments["quality"], d.Arguments["fullPage"] = "agent_browser_screenshot", "jpeg", 75, false
	case "browser_click":
		ref, ok := normalizeBrowserRef(args.UID)
		if !ok {
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["selector"] = "agent_browser_click", ref
	case "browser_fill":
		ref, ok := normalizeBrowserRef(args.UID)
		if !ok {
			return browserToolDispatch{}, denied
		}
		d.Name, d.Arguments["selector"], d.Arguments["text"] = "agent_browser_fill", ref, args.Value
	case "browser_wait":
		d.Name, d.Arguments["text"] = "agent_browser_wait_for_text", args.Text
	case "browser_resize":
		d.Name, d.Arguments["width"], d.Arguments["height"] = "agent_browser_set_viewport", args.Width, args.Height
	case "browser_press_key":
		d.Name, d.Arguments["key"] = "agent_browser_press", args.Key
	default:
		return browserToolDispatch{}, denied
	}
	return d, nil
}

type browserMCPContent struct {
	IsError         bool             `json:"isError,omitempty"`
	Content         []browserMCPItem `json:"content"`
	Page            string           `json:"page,omitempty"`
	RecordingTimeMS *int64           `json:"recordingTimeMs,omitempty"`
}

type browserMCPItem struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
}

func (r browserMCPContent) MarshalJSON() ([]byte, error) {
	content := make([]map[string]string, len(r.Content))
	for i, item := range r.Content {
		if item.Type == "text" {
			content[i] = map[string]string{"type": "text", "text": item.Text}
		} else {
			content[i] = map[string]string{"type": item.Type, "mimeType": item.MimeType, "data": item.Data}
		}
	}
	return json.Marshal(struct {
		IsError         bool                `json:"isError,omitempty"`
		Content         []map[string]string `json:"content"`
		Page            string              `json:"page,omitempty"`
		RecordingTimeMS *int64              `json:"recordingTimeMs,omitempty"`
	}{r.IsError, content, r.Page, r.RecordingTimeMS})
}

func boundBrowserResult(name string, raw []byte) (browserMCPContent, error) {
	invalid := errors.New("browser observation exceeds its bounds or has unsupported content")
	var result browserMCPContent
	if len(raw) > 3<<20 || json.Unmarshal(raw, &result) != nil || len(result.Content) == 0 || len(result.Content) > 16 {
		return browserMCPContent{}, invalid
	}
	result.Page, result.RecordingTimeMS = "", nil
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
				end := max(0, remaining-len(notice))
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
			rawImg, err := base64.StdEncoding.DecodeString(item.Data)
			cfg, cfgErr := jpeg.DecodeConfig(bytes.NewReader(rawImg))
			if name != "browser_screenshot" || images > 1 || item.MimeType != "image/jpeg" || item.Text != "" ||
				err != nil || len(rawImg) == 0 || len(rawImg) > 2_000_000 || cfgErr != nil ||
				cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 1280 || cfg.Height > 720 {
				return browserMCPContent{}, invalid
			}
		default:
			return browserMCPContent{}, invalid
		}
	}
	return result, nil
}
