package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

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
		args = append(args, "--app", a.App)
	}
	if a.WindowID != "" {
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
	if a.Ref != "" {
		cmd := "click"
		if a.Double {
			cmd = "double-click"
		} else if a.Button == "right" {
			cmd = "right-click"
		}
		return append(base, cmd, a.Ref), nil
	}
	if a.X == nil || a.Y == nil {
		return nil, errors.New("desktop_click requires ref or x/y coordinates")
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
	if json.Unmarshal(raw, &a) != nil || a.Direction == "" {
		return nil, errors.New("invalid desktop_scroll arguments")
	}
	if a.Amount <= 0 {
		a.Amount = 3
	}
	args := append(base, "scroll")
	if a.Ref != "" {
		args = append(args, a.Ref)
	}
	return append(args, "--direction", a.Direction, "--amount", strconv.Itoa(a.Amount)), nil
}

func (d *agentDesktopDriver) commandArgsFor(state desktopSessionState, tool string, raw json.RawMessage) ([]string, error) {
	base := []string{"--headed"}
	if state.AgentSessionID != "" {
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
		if json.Unmarshal(raw, &a) != nil || a.Text == "" {
			return nil, errors.New("invalid desktop_type arguments")
		}
		args := append(base, "type")
		if a.Ref != "" {
			args = append(args, a.Ref)
		}
		return append(args, a.Text), nil
	case "desktop_press_key":
		var a struct {
			Key string `json:"key"`
		}
		if json.Unmarshal(raw, &a) != nil || a.Key == "" {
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
		if json.Unmarshal(raw, &a) != nil || a.App == "" {
			return nil, errors.New("invalid desktop_launch arguments")
		}
		args := append(base, "launch", a.App)
		for _, extra := range a.Args {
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
	cmd.Env = state.env()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if stdout.Len() > 0 {
			return stdout.Bytes(), nil
		}
		return nil, fmt.Errorf("agent-desktop %s failed: %s", tool, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}
