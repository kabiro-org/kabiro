package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

const (
	desktopDriverMaxStdoutBytes = nativeBrowserMaxFrame
	desktopDriverMaxStderrBytes = 64 << 10
)

func validDesktopArg(value string, maxLen int) bool {
	if value == "" || len(value) > maxLen || strings.HasPrefix(value, "-") {
		return false
	}
	return !strings.ContainsAny(value, "\x00\r\n")
}

// desktopDriver abstracts the underlying desktop automation engine so Kabiro
// stays insulated from upstream driver changes (agent-desktop default,
// swappable to cua-driver).
type desktopDriver interface {
	Name() string
	Available() bool
	Execute(ctx context.Context, tool string, args json.RawMessage) ([]byte, error)
}

type agentDesktopDriver struct {
	binary    string
	statePath string
	state     desktopSessionState
}

func newAgentDesktopDriver(display, session string) *agentDesktopDriver {
	return &agentDesktopDriver{
		binary: "/usr/local/bin/agent-desktop",
		state:  desktopSessionState{Display: display, AgentSessionID: session, RFBAddress: defaultVNCAddress},
	}
}

func newAgentDesktopDriverFromState(state desktopSessionState) *agentDesktopDriver {
	return &agentDesktopDriver{
		binary:    "/usr/local/bin/agent-desktop",
		statePath: desktopReadyPath,
		state:     state,
	}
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

func desktopSnapshotArgs(base []string, raw json.RawMessage) ([]string, error) {
	var a struct {
		App             string `json:"app"`
		WindowID        string `json:"windowId"`
		InteractiveOnly *bool  `json:"interactiveOnly"`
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
}

func desktopClickArgs(base []string, raw json.RawMessage) ([]string, error) {
	var a struct {
		Ref    string `json:"ref"`
		X      *int   `json:"x"`
		Y      *int   `json:"y"`
		Button string `json:"button"`
		Double bool   `json:"double"`
	}
	if json.Unmarshal(raw, &a) != nil {
		return nil, errors.New("invalid desktop_click arguments")
	}
	if a.Button != "" && a.Button != "left" && a.Button != "right" && a.Button != "middle" {
		return nil, errors.New("invalid desktop_click button argument")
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
}

func desktopScrollArgs(base []string, raw json.RawMessage) ([]string, error) {
	var a struct {
		Direction string `json:"direction"`
		Amount    int    `json:"amount"`
		Ref       string `json:"ref"`
	}
	if json.Unmarshal(raw, &a) != nil {
		return nil, errors.New("invalid desktop_scroll arguments")
	}
	switch a.Direction {
	case "up", "down", "left", "right":
	default:
		return nil, errors.New("invalid desktop_scroll direction")
	}
	if a.Amount <= 0 {
		a.Amount = 3
	}
	if a.Amount > 100 {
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
		return desktopSnapshotArgs(base, raw)
	case "desktop_click":
		return desktopClickArgs(base, raw)
	case "desktop_type":
		var a struct {
			Text string `json:"text"`
			Ref  string `json:"ref"`
		}
		if json.Unmarshal(raw, &a) != nil || a.Text == "" || strings.ContainsRune(a.Text, 0) {
			return nil, errors.New("invalid desktop_type arguments")
		}
		args := append(base, "type")
		if a.Ref != "" && !validDesktopArg(a.Ref, 256) {
			return nil, errors.New("invalid desktop_type ref argument")
		}
		if strings.HasPrefix(a.Text, "-") {
			args = append(args, "--")
		}
		if a.Ref != "" {
			args = append(args, a.Ref)
		}
		return append(args, a.Text), nil
	case "desktop_press_key":
		var a struct {
			Key string `json:"key"`
		}
		if json.Unmarshal(raw, &a) != nil || !validDesktopArg(a.Key, 64) || strings.ContainsAny(a.Key, " \t") {
			return nil, errors.New("invalid desktop_press_key arguments")
		}
		return append(base, "press", a.Key), nil
	case "desktop_scroll":
		return desktopScrollArgs(base, raw)
	case "desktop_screenshot":
		var a struct {
			WindowID string `json:"windowId"`
		}
		if len(raw) > 0 && json.Unmarshal(raw, &a) != nil {
			return nil, errors.New("invalid desktop_screenshot arguments")
		}
		args := append(base, "screenshot")
		if a.WindowID != "" {
			if !validDesktopArg(a.WindowID, 256) {
				return nil, errors.New("invalid desktop_screenshot windowId argument")
			}
			args = append(args, "--window-id", a.WindowID)
		} else {
			args = append(args, "--screen", "0")
		}
		return args, nil
	case "desktop_launch":
		var a struct {
			App  string   `json:"app"`
			Args []string `json:"args"`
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

func (d *agentDesktopDriver) commandArgs(tool string, raw json.RawMessage) ([]string, error) {
	return d.commandArgsFor(d.effectiveState(), tool, raw)
}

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
	cmd.Cancel = func() error {
		procutil.StopAssignedProcess(cmd)
		return nil
	}
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = state.env()
	stdout := procutil.NewBoundedBuffer(desktopDriverMaxStdoutBytes)
	stderr := procutil.NewBoundedBuffer(desktopDriverMaxStderrBytes)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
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

// mirrorVisibleCursor moves the X11 pointer smoothly to (x, y) on the virtual
// desktop when xdotool is available so CDP-driven clicks show cursor motion
// in the desktop video and live VNC feed. Runs in the UID 0 gateway and drops
// privileges via prepareNativeBrowserProcess.
func mirrorVisibleCursor(ctx context.Context, display string, x, y int) {
	if display == "" || x < 0 || y < 0 {
		return
	}
	xdotool, err := exec.LookPath("xdotool")
	if err != nil {
		return
	}
	cmd := exec.CommandContext(ctx, xdotool, "mousemove", "--sync", strconv.Itoa(x), strconv.Itoa(y))
	if err := prepareNativeBrowserProcess(cmd); err != nil {
		return
	}
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "DISPLAY=" + display}
	_ = cmd.Run()
}

// extractBrowserActionCoordinates reads optional x/y or bounding-box coordinates
// reported in a CDP browser tool response so mirrorVisibleCursor can animate the
// X11 pointer onto the interacted element in the desktop recording.
func extractBrowserActionCoordinates(raw json.RawMessage) (int, int, bool) {
	if len(raw) == 0 {
		return 0, 0, false
	}
	var payload struct {
		StructuredContent struct {
			X      *float64 `json:"x"`
			Y      *float64 `json:"y"`
			Bounds *struct {
				X      float64 `json:"x"`
				Y      float64 `json:"y"`
				Width  float64 `json:"width"`
				Height float64 `json:"height"`
			} `json:"bounds"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return 0, 0, false
	}
	const chromeTopBarOffsetY = 80
	if payload.StructuredContent.Bounds != nil {
		b := payload.StructuredContent.Bounds
		x := int(b.X + b.Width/2)
		y := int(b.Y + b.Height/2 + chromeTopBarOffsetY)
		if x >= 0 && y >= 0 && x <= 1280 && y <= 720 {
			return x, y, true
		}
	}
	if payload.StructuredContent.X != nil && payload.StructuredContent.Y != nil {
		x := int(*payload.StructuredContent.X)
		y := int(*payload.StructuredContent.Y) + chromeTopBarOffsetY
		if x >= 0 && y >= 0 && x <= 1280 && y <= 720 {
			return x, y, true
		}
	}
	return 0, 0, false
}

func mirrorCursorForBrowserCall(ctx context.Context, callName string, raw json.RawMessage) {
	if callName != "browser_click" && callName != "browser_fill" {
		return
	}
	if !desktopDisplayActive() {
		return
	}
	if x, y, ok := extractBrowserActionCoordinates(raw); ok {
		mirrorVisibleCursor(ctx, desktopDisplay, x, y)
	}
}
