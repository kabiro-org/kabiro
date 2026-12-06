package browser

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"sync"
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

func startDBusSession(ctx context.Context) (*exec.Cmd, string) {
	dbusDaemon, lookErr := exec.LookPath("dbus-daemon")
	if lookErr != nil {
		return nil, ""
	}
	dbusSocket := "/tmp/kabiro-dbus-session.sock"
	_ = os.Remove(dbusSocket)
	dbusAddr := "unix:path=" + dbusSocket
	dbusCmd := exec.CommandContext(ctx, dbusDaemon, "--session", "--nofork", "--address="+dbusAddr)
	dbusCmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + desktopDisplay}
	dbusCmd.Stdout = io.Discard
	dbusCmd.Stderr = io.Discard
	if dbusCmd.Start() != nil {
		return nil, ""
	}
	return dbusCmd, dbusAddr
}

func waitForXvncReady(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		conn, dialErr := net.DialTimeout("tcp", defaultVNCAddress, 100*time.Millisecond)
		if dialErr == nil {
			_ = conn.Close()
			return true
		}
		time.Sleep(15 * time.Millisecond)
	}
	return false
}

func startOpenboxWM(ctx context.Context, state desktopSessionState, withAgentDesktop bool) *exec.Cmd {
	openbox, lookErr := exec.LookPath("openbox")
	if lookErr != nil {
		return nil
	}
	wmArgs := []string{}
	if !withAgentDesktop {
		if os.WriteFile(previewOpenboxConfigPath, []byte(previewOpenboxConfig), 0600) == nil {
			wmArgs = append(wmArgs, "--config-file", previewOpenboxConfigPath)
		}
	}
	wmCmd := exec.CommandContext(ctx, openbox, wmArgs...)
	wmCmd.Env = state.env()
	wmCmd.Stdout = io.Discard
	wmCmd.Stderr = io.Discard
	_ = wmCmd.Start()
	return wmCmd
}

func bootstrapAgentDesktopAsync(ctx context.Context, state desktopSessionState, wg *sync.WaitGroup) {
	ad, lookErr := exec.LookPath("agent-desktop")
	if lookErr != nil {
		return
	}
	wg.Add(1)
	go func(base desktopSessionState) {
		defer wg.Done()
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

func killCmd(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}
}

func startVirtualDesktopMode(ctx context.Context, withAgentDesktop bool) (desktopSessionState, func(), bool) {
	xvnc, err := exec.LookPath("Xvnc")
	if err != nil {
		return desktopSessionState{}, func() {}, false
	}
	var dbusCmd *exec.Cmd
	dbusAddr := ""
	if withAgentDesktop {
		dbusCmd, dbusAddr = startDBusSession(ctx)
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
		killCmd(dbusCmd)
		return desktopSessionState{}, func() {}, false
	}

	if !waitForXvncReady(4 * time.Second) {
		killCmd(xvncCmd)
		killCmd(dbusCmd)
		return desktopSessionState{}, func() {}, false
	}

	state := desktopSessionState{
		Display:     desktopDisplay,
		DBusAddress: dbusAddr,
		RFBAddress:  defaultVNCAddress,
	}
	_ = writeDesktopSessionState(desktopReadyPath, state)

	wmCmd := startOpenboxWM(ctx, state, withAgentDesktop)

	var overlayDone sync.WaitGroup
	if withAgentDesktop {
		bootstrapAgentDesktopAsync(ctx, state, &overlayDone)
	}

	cleanup := func() {
		overlayDone.Wait()
		_ = os.Remove(desktopReadyPath)
		killCmd(wmCmd)
		killCmd(dbusCmd)
		killCmd(xvncCmd)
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
