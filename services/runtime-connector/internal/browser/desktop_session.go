package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const previewOpenboxConfigPath = "/tmp/kabiro-openbox-rc.xml"
const previewOpenboxConfig = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>yes</maximized>
    </application>
  </applications>
</openbox_config>
`

const (
	desktopDisplay       = ":99"
	desktopGeometry      = "1280x720"
	desktopRFBPort       = 5900
	desktopReadyPath     = "/tmp/kabiro-desktop-display.json"
	desktopCastPath      = "/tmp/kabiro-review.cast"
	desktopCastMaxBytes  = 8 << 20
	desktopShellMaxBytes = 256 << 10
)

// desktopSessionState holds the explicit, immutable session environment for a
// virtual desktop (display, D-Bus socket, agent-desktop session ID, RFB addr).
// Persisted atomically to desktopReadyPath so separate UID 0/UID 1000 processes
// in the same Actor coordinate without global os.Setenv mutation.
type desktopSessionState struct {
	Display        string `json:"display"`
	DBusAddress    string `json:"dbusAddress,omitempty"`
	AgentSessionID string `json:"agentSessionId,omitempty"`
	RFBAddress     string `json:"rfbAddress"`
}

func (s desktopSessionState) env() []string {
	env := []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + s.Display, "ACCESSIBILITY_ENABLED=1"}
	if s.DBusAddress != "" {
		env = append(env, "DBUS_SESSION_BUS_ADDRESS="+s.DBusAddress)
	}
	if s.AgentSessionID != "" {
		env = append(env, "AGENT_DESKTOP_SESSION="+s.AgentSessionID)
	}
	return env
}

func writeDesktopSessionState(path string, state desktopSessionState) error {
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func readDesktopSessionState(path string) (desktopSessionState, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return desktopSessionState{}, false
	}
	var state desktopSessionState
	if json.Unmarshal(raw, &state) != nil || state.Display == "" {
		return desktopSessionState{}, false
	}
	return state, true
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

func (d *agentDesktopDriver) commandArgsFor(state desktopSessionState, tool string, raw json.RawMessage) ([]string, error) {
	base := []string{"--headed"}
	if state.AgentSessionID != "" {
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

// desktopX11Recorder captures the full Xvnc desktop (:99, with visible cursor)
// as PNG frames piped directly into /usr/local/bin/kabiro-recording-encoder so
// idle-frame compaction and scenario presentation timestamps work identically
// to browser screencast recordings.
type desktopX11Recorder struct {
	mu      sync.Mutex
	display string
	output  string
	grabber *exec.Cmd
	encoder *exec.Cmd
	done    chan error
}

func newDesktopX11Recorder(display, outputPath string) *desktopX11Recorder {
	if display == "" {
		display = desktopDisplay
	}
	if outputPath == "" {
		outputPath = browserRecordingPath
	}
	return &desktopX11Recorder{display: display, output: outputPath}
}

func desktopX11CaptureArgs(display string) ([]string, []string) {
	grabArgs := []string{
		"-nostdin", "-hide_banner", "-loglevel", "error",
		"-f", "x11grab", "-framerate", "15", "-video_size", desktopGeometry,
		"-draw_mouse", "1", "-i", display + ".0",
		"-f", "image2pipe", "-vcodec", "png", "-compression_level", "0", "-pred", "none", "pipe:1",
	}
	encodeArgs := []string{
		"-hide_banner", "-loglevel", "error", "-y",
		"-framerate", "15", "-f", "image2pipe", "-vcodec", "png", "-i", "pipe:0",
		"-an", "-vcodec", "libvpx", "-deadline", "realtime", "-cpu-used", "8",
		"-lag-in-frames", "0", "-crf", "30", "-b:v", "1200k", "-pix_fmt", "yuv420p",
		"-f", "webm", browserRecordingPath,
	}
	return grabArgs, encodeArgs
}

func (r *desktopX11Recorder) Start(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.grabber != nil {
		return nil
	}
	grabArgs, encodeArgs := desktopX11CaptureArgs(r.display)
	encodeArgs[len(encodeArgs)-1] = r.output
	grab := exec.CommandContext(ctx, "/usr/bin/ffmpeg", grabArgs...)
	encode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder", encodeArgs...)
	grab.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + r.display}
	encode.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp"}

	pipe, err := grab.StdoutPipe()
	if err != nil {
		return err
	}
	encode.Stdin = pipe
	encode.Stdout = io.Discard
	encode.Stderr = io.Discard
	grab.Stderr = io.Discard

	if err := encode.Start(); err != nil {
		return err
	}
	if err := grab.Start(); err != nil {
		_ = encode.Process.Kill()
		_ = encode.Wait()
		return err
	}
	r.grabber = grab
	r.encoder = encode
	r.done = make(chan error, 1)
	go func() {
		_ = grab.Wait()
		r.done <- encode.Wait()
	}()
	return nil
}

func (r *desktopX11Recorder) Stop(ctx context.Context) error {
	r.mu.Lock()
	grab := r.grabber
	done := r.done
	r.mu.Unlock()
	if grab == nil {
		return nil
	}
	if grab.Process != nil {
		_ = grab.Process.Signal(syscall.SIGINT)
	}
	select {
	case err := <-done:
		return err
	case <-time.After(10 * time.Second):
		if grab.Process != nil {
			_ = grab.Process.Kill()
		}
		return <-done
	case <-ctx.Done():
		if grab.Process != nil {
			_ = grab.Process.Kill()
		}
		return ctx.Err()
	}
}

// terminalCastRecorder records real shell/CLI/API command transcripts into
// asciicast v2 NDJSON format for the Kabiro Terminal Replay player.
type terminalCastRecorder struct {
	mu      sync.Mutex
	started time.Time
	width   int
	height  int
	title   string
	buf     bytes.Buffer
}

func newTerminalCastRecorder(width, height int, title string) *terminalCastRecorder {
	if width <= 0 {
		width = 100
	}
	if height <= 0 {
		height = 30
	}
	rec := &terminalCastRecorder{
		started: time.Now(),
		width:   width,
		height:  height,
		title:   title,
	}
	header, _ := json.Marshal(map[string]any{
		"version":   2,
		"width":     width,
		"height":    height,
		"timestamp": rec.started.Unix(),
		"title":     title,
	})
	rec.buf.Write(header)
	rec.buf.WriteByte('\n')
	return rec
}

func (t *terminalCastRecorder) WriteOutput(at time.Time, data string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.buf.Len()+len(data)+64 > desktopCastMaxBytes {
		return errors.New("terminal replay exceeds size bound")
	}
	elapsed := at.Sub(t.started).Seconds()
	if elapsed < 0 {
		elapsed = 0
	}
	line, err := json.Marshal([]any{float64(int64(elapsed*1000)) / 1000, "o", data})
	if err != nil {
		return err
	}
	t.buf.Write(line)
	t.buf.WriteByte('\n')
	return nil
}

func (t *terminalCastRecorder) Bytes() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	return bytes.Clone(t.buf.Bytes())
}

// desktopDisplayActive returns true only when Kabiro's own TigerVNC Xvnc
// session and recording encoder are active inside this Actor container.
func desktopDisplayActive() bool {
	state, ok := readDesktopSessionState(desktopReadyPath)
	if !ok {
		return false
	}
	if _, err := os.Stat("/usr/local/bin/kabiro-recording-encoder"); err != nil {
		return false
	}
	addr := state.RFBAddress
	if addr == "" {
		addr = defaultVNCAddress
	}
	conn, err := net.DialTimeout("tcp", addr, 80*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// runDisposableShell executes a verification command inside an isolated
// throwaway sandbox directory (zero Workspace write or git push authority)
// and appends real timestamped output into the session's asciicast v2 replay.
func runDisposableShell(ctx context.Context, cast *terminalCastRecorder, raw json.RawMessage) (string, error) {
	var args struct {
		Command   string `json:"command"`
		Cwd       string `json:"cwd"`
		TimeoutMs int    `json:"timeoutMs"`
	}
	if json.Unmarshal(raw, &args) != nil || strings.TrimSpace(args.Command) == "" {
		return "", errors.New("invalid desktop_shell arguments")
	}
	timeout := 30 * time.Second
	if args.TimeoutMs >= 1000 && args.TimeoutMs <= 120000 {
		timeout = time.Duration(args.TimeoutMs) * time.Millisecond
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	sandboxDir := "/tmp/kabiro-qa-sandbox"
	_ = os.MkdirAll(sandboxDir, 0700)
	if cast != nil {
		_ = cast.WriteOutput(time.Now(), fmt.Sprintf("\x1b[1;36m$ %s\x1b[0m\r\n", args.Command))
	}

	cmd := exec.CommandContext(runCtx, "/bin/sh", "-c", args.Command)
	cmd.Dir = sandboxDir
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=/tmp",
		"TMPDIR=/tmp",
		"HTTP_PROXY=http://127.0.0.1:3128",
		"NO_PROXY=127.0.0.1,localhost",
		"CI=1",
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	runErr := cmd.Run()
	output := out.Bytes()
	if len(output) > desktopShellMaxBytes {
		output = append(output[:desktopShellMaxBytes], []byte("\n[output truncated]\n")...)
	}
	text := strings.ReplaceAll(string(output), "\n", "\r\n")
	if cast != nil && len(text) > 0 {
		_ = cast.WriteOutput(time.Now(), text)
	}
	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
		if cast != nil {
			_ = cast.WriteOutput(time.Now(), fmt.Sprintf("\x1b[1;31m[exit %d]\x1b[0m\r\n", exitCode))
		}
	}
	payload, _ := json.Marshal(map[string]any{
		"exitCode": exitCode,
		"output":   string(output),
	})
	return string(payload), nil
}

// startVirtualDesktop launches TigerVNC Xvnc (:99, loopback port 5900) and a
// private D-Bus session concurrently for fast cold starts, then starts openbox
// and agent-desktop cursor-overlay asynchronously so Chromium boots immediately.
// All session metadata is encapsulated in desktopSessionState (zero os.Setenv).
func startVirtualDesktop(ctx context.Context) (desktopSessionState, func(), bool) {
	return startVirtualDesktopMode(ctx, true)
}

// startPreviewVirtualDesktop starts only Xvnc + openbox (no D-Bus or
// agent-desktop) for ultra-lean, fast interactive Preview Remote Desktops.
func startPreviewVirtualDesktop(ctx context.Context) (desktopSessionState, func(), bool) {
	return startVirtualDesktopMode(ctx, false)
}

func startVirtualDesktopMode(ctx context.Context, withAgentDesktop bool) (desktopSessionState, func(), bool) {
	xvnc, err := exec.LookPath("Xvnc")
	if err != nil {
		return desktopSessionState{}, func() {}, false
	}
	// Start private D-Bus in parallel with Xvnc only when agent-desktop is enabled.
	var dbusCmd *exec.Cmd
	dbusAddr := ""
	if withAgentDesktop {
		if dbusDaemon, lookErr := exec.LookPath("dbus-daemon"); lookErr == nil {
			dbusSocket := "/tmp/kabiro-dbus-session.sock"
			_ = os.Remove(dbusSocket)
			dbusAddr = "unix:path=" + dbusSocket
			dbusCmd = exec.CommandContext(ctx, dbusDaemon, "--session", "--nofork", "--address="+dbusAddr)
			dbusCmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + desktopDisplay}
			dbusCmd.Stdout = io.Discard
			dbusCmd.Stderr = io.Discard
			if dbusCmd.Start() != nil {
				dbusAddr = ""
				dbusCmd = nil
			}
		}
	}

	xvncCmd := exec.CommandContext(ctx, xvnc,
		desktopDisplay,
		"-geometry", desktopGeometry,
		"-depth", "24",
		"-rfbport", strconv.Itoa(desktopRFBPort),
		"-localhost",
		"-SecurityTypes", "None",
		"-AlwaysShared",
		"-AcceptPointerEvents",
		"-AcceptKeyEvents",
		"-FrameRate", "24",
		"-ZlibLevel", "1",
		"-CompareFB", "1",
		"-dpi", "96",
	)
	xvncCmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp"}
	xvncCmd.Stdout = io.Discard
	xvncCmd.Stderr = io.Discard
	if err := xvncCmd.Start(); err != nil {
		if dbusCmd != nil && dbusCmd.Process != nil {
			_ = dbusCmd.Process.Kill()
			_ = dbusCmd.Wait()
		}
		return desktopSessionState{}, func() {}, false
	}

	// Tight 15ms readiness poll so Chromium starts immediately once Xvnc binds.
	deadline := time.Now().Add(4 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		conn, dialErr := net.DialTimeout("tcp", defaultVNCAddress, 100*time.Millisecond)
		if dialErr == nil {
			_ = conn.Close()
			ready = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !ready {
		_ = xvncCmd.Process.Kill()
		_ = xvncCmd.Wait()
		if dbusCmd != nil && dbusCmd.Process != nil {
			_ = dbusCmd.Process.Kill()
			_ = dbusCmd.Wait()
		}
		return desktopSessionState{}, func() {}, false
	}

	state := desktopSessionState{
		Display:     desktopDisplay,
		DBusAddress: dbusAddr,
		RFBAddress:  defaultVNCAddress,
	}
	_ = writeDesktopSessionState(desktopReadyPath, state)

	var wmCmd *exec.Cmd
	if openbox, lookErr := exec.LookPath("openbox"); lookErr == nil {
		wmArgs := []string{}
		if !withAgentDesktop {
			if os.WriteFile(previewOpenboxConfigPath, []byte(previewOpenboxConfig), 0600) == nil {
				wmArgs = append(wmArgs, "--config-file", previewOpenboxConfigPath)
			}
		}
		wmCmd = exec.CommandContext(ctx, openbox, wmArgs...)
		wmCmd.Env = state.env()
		wmCmd.Stdout = io.Discard
		wmCmd.Stderr = io.Discard
		_ = wmCmd.Start()
	}

	// Bootstrap agent-desktop session + visible cursor overlay asynchronously so
	// Chromium startup is never delayed waiting for AT-SPI initialization.
	var overlayDone sync.WaitGroup
	if withAgentDesktop {
		if ad, lookErr := exec.LookPath("agent-desktop"); lookErr == nil {
			overlayDone.Add(1)
			go func(base desktopSessionState) {
				defer overlayDone.Done()
				startSess := exec.CommandContext(ctx, ad, "session", "start")
				startSess.Env = base.env()
				out, err := startSess.Output()
				if err != nil {
					return
				}
				var parsed struct {
					Data struct {
						SessionID string `json:"session_id"`
					} `json:"data"`
				}
				if json.Unmarshal(out, &parsed) != nil || parsed.Data.SessionID == "" {
					return
				}
				updated := base
				updated.AgentSessionID = parsed.Data.SessionID
				_ = writeDesktopSessionState(desktopReadyPath, updated)
				overlay := exec.CommandContext(ctx, ad, "--session", updated.AgentSessionID, "cursor-overlay", "enable")
				overlay.Env = updated.env()
				_ = overlay.Run()
			}(state)
		}
	}

	cleanup := func() {
		overlayDone.Wait()
		_ = os.Remove(desktopReadyPath)
		if wmCmd != nil && wmCmd.Process != nil {
			_ = wmCmd.Process.Kill()
			_ = wmCmd.Wait()
		}
		if dbusCmd != nil && dbusCmd.Process != nil {
			_ = dbusCmd.Process.Kill()
			_ = dbusCmd.Wait()
		}
		if xvncCmd.Process != nil {
			_ = xvncCmd.Process.Kill()
			_ = xvncCmd.Wait()
		}
	}
	return state, cleanup, true
}

// mirrorVisibleCursor moves the X11 pointer smoothly to (x, y) on the virtual
// desktop when xdotool is available so CDP-driven clicks show cursor motion
// in the desktop video and live VNC feed.
func mirrorVisibleCursor(ctx context.Context, display string, x, y int) {
	if display == "" || x < 0 || y < 0 {
		return
	}
	xdotool, err := exec.LookPath("xdotool")
	if err != nil {
		return
	}
	cmd := exec.CommandContext(ctx, xdotool, "mousemove", "--sync", strconv.Itoa(x), strconv.Itoa(y))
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
