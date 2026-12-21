package browser

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/jpeg"
	"math"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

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

type browserRegion struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type browserToolDispatch struct {
	Name, App, PagePath, Selector string
	Width, Height                 int
	Arguments                     map[string]any
}

func decodeBrowserRuntimeRequest(msg protocol.Message, a protocol.Assignment, checkLease bool) (RuntimeRequest, error) {
	if len(msg.Data) > 16384 {
		return RuntimeRequest{}, errors.New("browser operation does not match its admitted execution scope")
	}
	req, err := protocol.DecodeStrictJSON[RuntimeRequest](strings.NewReader(msg.Data))
	if err != nil || msg.OperationID == "" || msg.AttemptID != a.RuntimeAttemptID || msg.Generation != a.Generation ||
		!protocol.IdentityPattern.MatchString(req.SessionID) || !protocol.IdentityPattern.MatchString(req.TurnID) ||
		!browserOwnerPattern.MatchString(req.OwnerID) || !strings.HasPrefix(req.AgentSessionID, "ses") || len(req.AgentSessionID) > 200 {
		return req, errors.New("browser operation does not match its admitted execution scope")
	}
	if checkLease && (time.Until(req.ExpiresAt) <= 0 || time.Until(req.ExpiresAt) > 30*time.Second) {
		return req, errors.New("browser execution lease is expired or exceeds its bound")
	}
	return req, nil
}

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
			Response struct {
				Data struct {
					URL string `json:"url"`
				} `json:"data"`
			} `json:"response"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &result) != nil {
		return ""
	}
	addr := result.Structured.URL
	if addr == "" {
		addr = result.Structured.Data.URL
	}
	if addr == "" {
		addr = result.Structured.Response.Data.URL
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
	if len(call.Arguments) > 0 && (!bytes.HasPrefix(bytes.TrimSpace(call.Arguments), []byte("{")) || json.Unmarshal(call.Arguments, &args) != nil) {
		return browserToolDispatch{}, denied
	}
	if call.Name == "browser_open" {
		if args.Path == "" {
			args.Path = "/"
		}
		parsed, pErr := url.ParseRequestURI(args.Path)
		if !strings.HasPrefix(args.Path, "/") || strings.HasPrefix(args.Path, "//") || strings.ContainsAny(args.Path, "\\\r\n\x00") || pErr != nil || parsed.IsAbs() || parsed.Host != "" {
			return browserToolDispatch{}, denied
		}
		for _, ch := range channels {
			if ch.Kind == "app" && ch.Name == args.App {
				return browserToolDispatch{Name: "agent_browser_open", App: ch.Name, PagePath: args.Path, Arguments: map[string]any{"url": "http://" + ch.Name + ".kabiro.invalid" + args.Path}}, nil
			}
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
		return browserToolDispatch{Name: "agent_browser_screenshot", Arguments: map[string]any{"format": "jpeg", "quality": 75, "fullPage": false}}, nil
	case "browser_click":
		if ref == "" {
			return browserToolDispatch{}, denied
		}
		return browserToolDispatch{Name: "agent_browser_click", Selector: ref, Arguments: map[string]any{"selector": ref}}, nil
	case "browser_fill":
		if ref == "" {
			return browserToolDispatch{}, denied
		}
		return browserToolDispatch{Name: "agent_browser_fill", Selector: ref, Arguments: map[string]any{"selector": ref, "text": args.Value}}, nil
	case "browser_wait":
		return browserToolDispatch{Name: "agent_browser_wait_for_text", Arguments: map[string]any{"text": args.Text}}, nil
	case "browser_resize":
		return browserToolDispatch{Name: "agent_browser_set_viewport", Width: args.Width, Height: args.Height, Arguments: map[string]any{"width": args.Width, "height": args.Height}}, nil
	case "browser_press_key":
		return browserToolDispatch{Name: "agent_browser_press", Arguments: map[string]any{"key": args.Key}}, nil
	default:
		return browserToolDispatch{}, denied
	}
}

type browserMCPContent struct {
	IsError         bool             `json:"isError,omitempty"`
	Content         []browserMCPItem `json:"content"`
	Page            string           `json:"page,omitempty"`
	RecordingTimeMS *int64           `json:"recordingTimeMs,omitempty"`
	Region          *browserRegion   `json:"region,omitempty"`
}

func normalizeElementRegion(raw json.RawMessage, viewportW, viewportH int) *browserRegion {
	if viewportW <= 0 || viewportH <= 0 {
		return nil
	}
	type rawBox struct {
		X      float64 `json:"x"`
		Y      float64 `json:"y"`
		Width  float64 `json:"width"`
		Height float64 `json:"height"`
	}
	type boxContainer struct {
		rawBox
		Box *rawBox `json:"box"`
	}
	var env struct {
		IsError    bool `json:"isError"`
		Structured struct {
			boxContainer
			Data     *boxContainer `json:"data"`
			Response struct {
				Data *boxContainer `json:"data"`
			} `json:"response"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &env) != nil || env.IsError {
		return nil
	}
	pick := func(c *boxContainer) *rawBox {
		if c == nil {
			return nil
		}
		if c.Box != nil && c.Box.Width > 0 && c.Box.Height > 0 {
			return c.Box
		}
		if c.Width > 0 && c.Height > 0 {
			return &c.rawBox
		}
		return nil
	}
	var b *rawBox
	for _, cand := range []*boxContainer{env.Structured.Response.Data, env.Structured.Data, &env.Structured.boxContainer} {
		if b = pick(cand); b != nil {
			break
		}
	}
	if b == nil || math.IsNaN(b.X) || math.IsNaN(b.Y) || math.IsNaN(b.Width) || math.IsNaN(b.Height) ||
		math.IsInf(b.X, 0) || math.IsInf(b.Y, 0) || math.IsInf(b.Width, 0) || math.IsInf(b.Height, 0) {
		return nil
	}
	vw, vh := float64(viewportW), float64(viewportH)
	x1, y1 := max(0.0, min(vw, b.X)), max(0.0, min(vh, b.Y))
	x2, y2 := max(0.0, min(vw, b.X+b.Width)), max(0.0, min(vh, b.Y+b.Height))
	if x2 <= x1 || y2 <= y1 {
		return nil
	}
	round4 := func(v float64) float64 { return math.Round(v*10000) / 10000 }
	nx, ny := round4(x1/vw), round4(y1/vh)
	nw, nh := min(round4((x2-x1)/vw), round4(1-nx)), min(round4((y2-y1)/vh), round4(1-ny))
	if nw <= 0 || nh <= 0 {
		return nil
	}
	return &browserRegion{X: nx, Y: ny, Width: nw, Height: nh}
}

type browserMCPItem struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
}

func boundBrowserResult(name string, raw []byte) (browserMCPContent, error) {
	invalid := errors.New("browser observation exceeds its bounds or has unsupported content")
	var result browserMCPContent
	if len(raw) > 3<<20 || json.Unmarshal(raw, &result) != nil || len(result.Content) == 0 || len(result.Content) > 16 {
		return browserMCPContent{}, invalid
	}
	result.Page, result.RecordingTimeMS, result.Region = "", nil, nil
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
