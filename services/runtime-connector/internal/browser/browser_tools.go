package browser

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type ToolCall struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type RuntimeRequest struct {
	SessionID string   `json:"sessionId"`
	TurnID    string   `json:"turnId"`
	Call      ToolCall `json:"call"`
}

type InspectionContext struct {
	SessionID           string `json:"sessionId"`
	TurnID              string `json:"turnId"`
	AttemptID           string `json:"runtimeAttemptId"`
	App                 string `json:"app"`
	HeadCommit          string `json:"headCommit"`
	WorkingTreeModified bool   `json:"workingTreeModified"`
	ObservedAt          string `json:"observedAt"`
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

type browserMCPItem struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
}

type browserMCPContent struct {
	IsError bool             `json:"isError,omitempty"`
	Content []browserMCPItem `json:"content"`
	Page    string           `json:"page,omitempty"`
}

func decodeBrowserRuntimeRequest(msg protocol.Message, a protocol.Assignment) (RuntimeRequest, error) {
	var req RuntimeRequest
	if len(msg.Data) > 16384 || msg.OperationID == "" || msg.AttemptID != a.RuntimeAttemptID || json.Unmarshal([]byte(msg.Data), &req) != nil {
		return req, errors.New("browser operation does not match its admitted execution scope")
	}
	return req, nil
}

func DecodeInspectionRequest(msg protocol.Message, a protocol.Assignment) (RuntimeRequest, string, error) {
	if msg.Type != "operation-request" || msg.Action != "browser-inspection" || a.RuntimeAttemptID == "" {
		return RuntimeRequest{}, "", errors.New("browser inspection requires its exact Parent operation")
	}
	scope, err := decodeBrowserRuntimeRequest(msg, a)
	if err != nil {
		return scope, "", err
	}
	var args struct{ App string }
	if scope.Call.Name != "browser-inspection" || json.Unmarshal(scope.Call.Arguments, &args) != nil || !protocol.ChannelPattern.MatchString(args.App) {
		return scope, "", errors.New("browser inspection requires only its declared App")
	}
	if !slices.ContainsFunc(a.Channels, func(ch protocol.Channel) bool { return ch.Kind == "app" && ch.Name == args.App }) {
		return scope, "", errors.New("browser App is not declared in this Workspace")
	}
	return scope, args.App, nil
}

func unwrapStructured(raw json.RawMessage) map[string]any {
	var env map[string]any
	if json.Unmarshal(raw, &env) != nil || env["isError"] == true {
		return nil
	}
	cur, _ := env["structuredContent"].(map[string]any)
	for _, key := range []string{"response", "data", "box"} {
		if next, ok := cur[key].(map[string]any); ok {
			cur = next
		}
	}
	return cur
}

func browserObservedPage(raw json.RawMessage, app string) string {
	m := unwrapStructured(raw)
	addr, _ := m["url"].(string)
	if u, err := url.Parse(addr); err == nil && u.Scheme == "http" && u.Host == app+".kabiro.invalid" && u.User == nil {
		if p := u.EscapedPath(); len(p) <= 2048 {
			if p == "" {
				return "/"
			}
			return p
		}
	}
	return ""
}

func resolveBrowserTool(channels []protocol.Channel, pageOpened bool, call ToolCall) (browserToolDispatch, error) {
	denied := errors.New("unsupported browser tool or arguments")
	var args struct {
		App, Path, UID, Value, Text, Key string
		Width, Height                    int
	}
	if len(call.Arguments) > 0 && (!bytes.HasPrefix(bytes.TrimSpace(call.Arguments), []byte("{")) || json.Unmarshal(call.Arguments, &args) != nil) {
		return browserToolDispatch{}, denied
	}
	if call.Name == "browser_open" {
		if args.Path == "" {
			args.Path = "/"
		}
		if parsed, err := url.ParseRequestURI(args.Path); !strings.HasPrefix(args.Path, "/") || strings.HasPrefix(args.Path, "//") || strings.ContainsAny(args.Path, "\\\r\n\x00") || err != nil || parsed.IsAbs() || parsed.Host != "" {
			return browserToolDispatch{}, denied
		}
		if slices.ContainsFunc(channels, func(ch protocol.Channel) bool { return ch.Kind == "app" && ch.Name == args.App }) {
			return browserToolDispatch{Name: "agent_browser_open", App: args.App, PagePath: args.Path, Arguments: map[string]any{"url": "http://" + args.App + ".kabiro.invalid" + args.Path}}, nil
		}
		return browserToolDispatch{}, errors.New("browser App is not declared in this Workspace")
	}
	if !pageOpened {
		return browserToolDispatch{}, errors.New("open a declared App before inspecting it")
	}
	ref := args.UID
	if ref != "" && !strings.HasPrefix(ref, "@") {
		ref = "@" + ref
	}
	switch call.Name {
	case "browser_snapshot":
		return browserToolDispatch{Name: "agent_browser_snapshot", Arguments: map[string]any{"interactive": true, "compact": true}}, nil
	case "browser_console":
		return browserToolDispatch{Name: "agent_browser_console", Arguments: map[string]any{}}, nil
	case "browser_screenshot":
		return browserToolDispatch{Name: "agent_browser_screenshot", Arguments: map[string]any{"format": "jpeg", "quality": 82, "fullPage": false}}, nil
	case "browser_click":
		if ref == "" {
			return browserToolDispatch{}, denied
		}
		return browserToolDispatch{Name: "agent_browser_click", Arguments: map[string]any{"selector": ref}}, nil
	case "browser_fill":
		if ref == "" {
			return browserToolDispatch{}, denied
		}
		return browserToolDispatch{Name: "agent_browser_fill", Arguments: map[string]any{"selector": ref, "text": args.Value}}, nil
	case "browser_wait":
		return browserToolDispatch{Name: "agent_browser_wait_for_text", Arguments: map[string]any{"text": args.Text}}, nil
	case "browser_resize":
		return browserToolDispatch{Name: "agent_browser_set_viewport", Arguments: map[string]any{"width": args.Width, "height": args.Height}}, nil
	case "browser_press_key":
		return browserToolDispatch{Name: "agent_browser_press", Arguments: map[string]any{"key": args.Key}}, nil
	default:
		return browserToolDispatch{}, denied
	}
}

func boundBrowserResult(name string, raw []byte) (browserMCPContent, error) {
	invalid := errors.New("browser observation exceeds its bounds or has unsupported content")
	var result browserMCPContent
	if len(raw) > 3<<20 || json.Unmarshal(raw, &result) != nil || len(result.Content) == 0 || len(result.Content) > 16 {
		return browserMCPContent{}, invalid
	}
	result.Page = ""
	remaining, images := 32<<10, 0
	if name == "browser_console" {
		remaining = 8 << 10
	}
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
			if name != "browser_screenshot" || images > 1 || (item.MimeType != "image/png" && item.MimeType != "image/jpeg") || item.Text != "" || len(item.Data) == 0 || len(item.Data) > 2_800_000 {
				return browserMCPContent{}, invalid
			}
		default:
			return browserMCPContent{}, invalid
		}
	}
	if name == "browser_screenshot" && images > 0 {
		filtered := result.Content[:0]
		for _, item := range result.Content {
			if item.Type == "text" && strings.Contains(item.Text, ".agent-browser/") {
				continue
			}
			filtered = append(filtered, item)
		}
		result.Content = filtered
	}
	return result, nil
}
