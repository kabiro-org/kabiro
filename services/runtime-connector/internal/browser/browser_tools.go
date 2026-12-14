package browser

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var browserUIDPattern = regexp.MustCompile(`^[0-9]{1,12}_[0-9]{1,12}$`)

type ToolCall struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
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
		if decode(&a) != nil {
			return browserToolDispatch{}, denied
		}
		if len(a.After) > 0 && (bytes.Equal(bytes.TrimSpace(a.After), []byte("null")) ||
			json.Unmarshal(a.After, &d.After) != nil || d.After > maxBrowserObservationCursor) {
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
		if decode(&a) != nil || !browserUIDPattern.MatchString(a.UID) ||
			len(a.Value) > 4096 || strings.ContainsRune(a.Value, 0) {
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
	StructuredContent *InspectionContext `json:"structuredContent,omitempty"`
	Content           []struct {
		Type     string `json:"type"`
		Text     string `json:"text,omitempty"`
		Data     string `json:"data,omitempty"`
		MimeType string `json:"mimeType,omitempty"`
	} `json:"content"`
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
			if _, err := decodeBoundedJPEG(item.Data, 2_000_000); err != nil {
				return browserMCPContent{}, invalid
			}
		default:
			return browserMCPContent{}, invalid
		}
	}
	return result, nil
}
