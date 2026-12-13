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
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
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
	desktopShellMaxBytes = 256 << 10
)

var (
	desktopDisplayPattern        = regexp.MustCompile(`^:[0-9]{1,5}$`)
	desktopAgentSessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	desktopDBusAddressPattern    = regexp.MustCompile(`^unix:path=/[A-Za-z0-9._/@-]+$`)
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

func (s desktopSessionState) valid() bool {
	if !desktopDisplayPattern.MatchString(s.Display) {
		return false
	}
	if s.AgentSessionID != "" && !desktopAgentSessionIDPattern.MatchString(s.AgentSessionID) {
		return false
	}
	if s.DBusAddress != "" {
		if !desktopDBusAddressPattern.MatchString(s.DBusAddress) || strings.Contains(s.DBusAddress, "..") {
			return false
		}
	}
	if s.RFBAddress != "" {
		host, portText, err := net.SplitHostPort(s.RFBAddress)
		if err != nil || (host != "127.0.0.1" && host != "::1" && host != "localhost") {
			return false
		}
		port, err := strconv.Atoi(portText)
		if err != nil || port < 1 || port > 65535 {
			return false
		}
	}
	return true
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
	if !state.valid() {
		return errors.New("invalid desktop session state")
	}
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".kabiro-desktop-display-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	// State contains only non-secret loopback display coordinates and must be readable
	// by the UID 0 control process even when CAP_DAC_OVERRIDE is dropped.
	if err := tmp.Chmod(0644); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func readDesktopSessionState(path string) (desktopSessionState, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16<<10 {
		return desktopSessionState{}, false
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return desktopSessionState{}, false
	}
	defer file.Close()
	finfo, err := file.Stat()
	if err != nil || !finfo.Mode().IsRegular() || !os.SameFile(info, finfo) {
		return desktopSessionState{}, false
	}
	raw, err := io.ReadAll(io.LimitReader(file, (16<<10)+1))
	if err != nil || len(raw) > 16<<10 {
		return desktopSessionState{}, false
	}
	var state desktopSessionState
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&state) != nil || decoder.Decode(new(any)) != io.EOF || !state.valid() {
		return desktopSessionState{}, false
	}
	return state, true
}

func x11SocketPath(display string) string {
	num := strings.TrimPrefix(display, ":")
	if num == "" || num == display {
		return ""
	}
	return filepath.Join("/tmp/.X11-unix", "X"+num)
}

func x11LockPath(display string) string {
	num := strings.TrimPrefix(display, ":")
	if num == "" || num == display {
		return ""
	}
	return filepath.Join("/tmp", ".X"+num+"-lock")
}

func ensureX11SocketDir(display string) {
	const dir = "/tmp/.X11-unix"
	_ = os.MkdirAll(dir, 01777)
	_ = os.Chmod(dir, 01777)
	if lock := x11LockPath(display); lock != "" {
		_ = os.Remove(lock)
	}
	if sock := x11SocketPath(display); sock != "" {
		_ = os.Remove(sock)
	}
}

func xvncArgs(display string, rfbPort int) []string {
	return []string{
		display,
		"-geometry", desktopGeometry,
		"-depth", "24",
		"-rfbport", strconv.Itoa(rfbPort),
		"-localhost",
		"-nolisten", "tcp",
		"-SecurityTypes", "None",
		"-AlwaysShared",
		"-AcceptPointerEvents",
		"-AcceptKeyEvents",
		"-FrameRate", "24",
		"-ZlibLevel", "1",
		"-CompareFB", "1",
		"-dpi", "96",
	}
}

// activeDesktopDisplay verifies that Kabiro's own TigerVNC Xvnc session (both
// X11 Unix socket and RFB loopback listener) and recording encoder are active
// inside this Actor container.
func activeDesktopDisplay() (desktopSessionState, error) {
	state, ok := readDesktopSessionState(desktopReadyPath)
	if !ok {
		return desktopSessionState{}, errors.New("virtual desktop session is not ready")
	}
	if _, err := os.Stat("/usr/local/bin/kabiro-recording-encoder"); err != nil {
		return desktopSessionState{}, errors.New("recording encoder is unavailable")
	}
	if sock := x11SocketPath(state.Display); sock != "" {
		xconn, err := net.DialTimeout("unix", sock, 80*time.Millisecond)
		if err != nil {
			return desktopSessionState{}, errors.New("virtual desktop X11 display is not reachable")
		}
		_ = xconn.Close()
	}
	addr := state.RFBAddress
	if addr == "" {
		addr = defaultVNCAddress
	}
	conn, err := net.DialTimeout("tcp", addr, 80*time.Millisecond)
	if err != nil {
		return desktopSessionState{}, errors.New("virtual desktop VNC listener is not reachable")
	}
	_ = conn.Close()
	return state, nil
}

// startVirtualDesktop launches TigerVNC Xvnc (:99, loopback port 5900) and a
// private D-Bus session concurrently for fast cold starts, then starts openbox
// and agent-desktop cursor-overlay asynchronously so Chromium boots immediately.
// All session metadata is encapsulated in desktopSessionState (zero os.Setenv).
func startVirtualDesktop(ctx context.Context) (desktopSessionState, func(), error) {
	return startVirtualDesktopMode(ctx, true)
}

// startPreviewVirtualDesktop starts only Xvnc + openbox (no D-Bus or
// agent-desktop) for ultra-lean, fast interactive Preview Remote Desktops.
func startPreviewVirtualDesktop(ctx context.Context) (desktopSessionState, func(), error) {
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

func waitForXvncReady(ctx context.Context, timeout time.Duration) error {
	return waitForXvncSocketReady(ctx, defaultVNCAddress, x11SocketPath(desktopDisplay), timeout, nil)
}

func waitForXvncSocketReady(
	ctx context.Context,
	rfbAddr string,
	x11Socket string,
	timeout time.Duration,
	exited <-chan error,
) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if exited != nil {
			select {
			case err := <-exited:
				if err != nil {
					return fmt.Errorf("virtual desktop Xvnc exited before ready: %w", err)
				}
				return errors.New("virtual desktop Xvnc exited before ready")
			default:
			}
		}
		rfbConn, rfbErr := net.DialTimeout("tcp", rfbAddr, 100*time.Millisecond)
		if rfbErr == nil {
			_ = rfbConn.Close()
			if x11Socket == "" {
				return nil
			}
			x11Conn, x11Err := net.DialTimeout("unix", x11Socket, 100*time.Millisecond)
			if x11Err == nil {
				_ = x11Conn.Close()
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-exited:
			if err != nil {
				return fmt.Errorf("virtual desktop Xvnc exited before ready: %w", err)
			}
			return errors.New("virtual desktop Xvnc exited before ready")
		case <-time.After(15 * time.Millisecond):
		}
	}
	return errors.New("virtual desktop VNC did not become ready in time")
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

func stopWatchedCmd(cmd *exec.Cmd, exited <-chan error) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if exited != nil {
		select {
		case err := <-exited:
			_ = err
		case <-time.After(2 * time.Second):
		}
	}
}

func startVirtualDesktopMode(ctx context.Context, withAgentDesktop bool) (desktopSessionState, func(), error) {
	xvnc, err := exec.LookPath("Xvnc")
	if err != nil {
		return desktopSessionState{}, func() {}, errors.New("virtual desktop Xvnc binary is unavailable")
	}
	ensureX11SocketDir(desktopDisplay)

	var dbusCmd *exec.Cmd
	dbusAddr := ""
	if withAgentDesktop {
		dbusCmd, dbusAddr = startDBusSession(ctx)
	}

	xvncStderr := procutil.NewBoundedBuffer(8 << 10)
	xvncCmd := exec.CommandContext(ctx, xvnc, xvncArgs(desktopDisplay, desktopRFBPort)...)
	xvncCmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp"}
	xvncCmd.Stdout = io.Discard
	xvncCmd.Stderr = xvncStderr
	if err := xvncCmd.Start(); err != nil {
		killCmd(dbusCmd)
		return desktopSessionState{}, func() {}, fmt.Errorf("virtual desktop Xvnc failed to start: %w", err)
	}
	xvncExited := make(chan error, 1)
	go func() { xvncExited <- xvncCmd.Wait() }()

	if readyErr := waitForXvncSocketReady(ctx, defaultVNCAddress, x11SocketPath(desktopDisplay), 4*time.Second, xvncExited); readyErr != nil {
		stopWatchedCmd(xvncCmd, xvncExited)
		killCmd(dbusCmd)
		detail := strings.TrimSpace(string(xvncStderr.Bytes()))
		if detail != "" {
			return desktopSessionState{}, func() {}, fmt.Errorf("%w: %s", readyErr, detail)
		}
		return desktopSessionState{}, func() {}, readyErr
	}

	state := desktopSessionState{
		Display:     desktopDisplay,
		DBusAddress: dbusAddr,
		RFBAddress:  defaultVNCAddress,
	}
	if err := writeDesktopSessionState(desktopReadyPath, state); err != nil {
		stopWatchedCmd(xvncCmd, xvncExited)
		killCmd(dbusCmd)
		return desktopSessionState{}, func() {}, fmt.Errorf("virtual desktop session state could not be recorded: %w", err)
	}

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
		stopWatchedCmd(xvncCmd, xvncExited)
	}
	return state, cleanup, nil
}
