package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	return value != "" && len(value) <= maxLen && !strings.HasPrefix(value, "-") && !strings.ContainsAny(value, "\x00\r\n")
}

func appendDesktopFlag(args []string, flag, value, errMsg string) ([]string, error) {
	if value == "" {
		return args, nil
	}
	if !validDesktopArg(value, 256) {
		return nil, errors.New(errMsg)
	}
	return append(args, flag, value), nil
}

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
			App             string `json:"app"`
			WindowID        string `json:"windowId"`
			InteractiveOnly *bool  `json:"interactiveOnly"`
		}
		if len(raw) > 0 && json.Unmarshal(raw, &a) != nil {
			return nil, errors.New("invalid desktop_snapshot arguments")
		}
		args, err := appendDesktopFlag(append(base, "snapshot"), "--app", a.App, "invalid desktop_snapshot app argument")
		if err != nil {
			return nil, err
		}
		if args, err = appendDesktopFlag(args, "--window-id", a.WindowID, "invalid desktop_snapshot windowId argument"); err != nil {
			return nil, err
		}
		if a.InteractiveOnly == nil || *a.InteractiveOnly {
			args = append(args, "-i", "--compact")
		}
		return args, nil
	case "desktop_click":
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
	case "desktop_type":
		var a struct {
			Text string `json:"text"`
			Ref  string `json:"ref"`
		}
		if json.Unmarshal(raw, &a) != nil || a.Text == "" || strings.ContainsRune(a.Text, 0) {
			return nil, errors.New("invalid desktop_type arguments")
		}
		if a.Ref != "" && !validDesktopArg(a.Ref, 256) {
			return nil, errors.New("invalid desktop_type ref argument")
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
		var a struct {
			Key string `json:"key"`
		}
		if json.Unmarshal(raw, &a) != nil || !validDesktopArg(a.Key, 64) || strings.ContainsAny(a.Key, " \t") {
			return nil, errors.New("invalid desktop_press_key arguments")
		}
		return append(base, "press", a.Key), nil
	case "desktop_scroll":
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
		var a struct {
			WindowID string `json:"windowId"`
		}
		if len(raw) > 0 && json.Unmarshal(raw, &a) != nil {
			return nil, errors.New("invalid desktop_screenshot arguments")
		}
		if a.WindowID == "" {
			return append(base, "screenshot", "--screen", "0"), nil
		}
		return appendDesktopFlag(append(base, "screenshot"), "--window-id", a.WindowID, "invalid desktop_screenshot windowId argument")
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
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = state.env()
	stdout := procutil.NewBoundedBuffer(desktopDriverMaxStdoutBytes)
	stderr := procutil.NewBoundedBuffer(desktopDriverMaxStderrBytes)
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

func (worker *nativeBrowserWorker) callDesktop(ctx context.Context, scope RuntimeRequest) (string, error) {
	if err := worker.renewAuthority(scope, false); err != nil {
		return "", err
	}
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
	output, err := worker.desktopDriver.Execute(ctx, scope.Call.Name, scope.Call.Arguments)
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
		command := exec.Command("/usr/local/bin/kabiro-browser-worker", "--preview")
		if err := prepareNativeBrowserProcess(command); err != nil {
			worker.stopProxyLocked()
			worker.mu.Unlock()
			return err
		}
		command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/tmp", "CI=1"}
		command.Dir, command.Stdout, command.Stderr = "/tmp", io.Discard, io.Discard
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
