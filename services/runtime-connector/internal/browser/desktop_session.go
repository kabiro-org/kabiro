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
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	previewOpenboxConfigPath = "/tmp/kabiro-openbox-rc.xml"
	previewOpenboxConfig     = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications><application class="*"><decor>no</decor><maximized>yes</maximized></application></applications>
</openbox_config>
`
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

type desktopSessionState struct {
	Display        string `json:"display"`
	DBusAddress    string `json:"dbusAddress,omitempty"`
	AgentSessionID string `json:"agentSessionId,omitempty"`
	RFBAddress     string `json:"rfbAddress"`
}

func (s desktopSessionState) valid() bool {
	if !desktopDisplayPattern.MatchString(s.Display) ||
		(s.AgentSessionID != "" && !desktopAgentSessionIDPattern.MatchString(s.AgentSessionID)) ||
		(s.DBusAddress != "" && (!desktopDBusAddressPattern.MatchString(s.DBusAddress) || strings.Contains(s.DBusAddress, ".."))) {
		return false
	}
	if s.RFBAddress != "" {
		host, portText, err := net.SplitHostPort(s.RFBAddress)
		port, perr := strconv.Atoi(portText)
		if err != nil || perr != nil || port < 1 || port > 65535 || (host != "127.0.0.1" && host != "::1" && host != "localhost") {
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
	return procutil.WriteFileAtomic(path, raw, 0644)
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
	if finfo, err := file.Stat(); err != nil || !finfo.Mode().IsRegular() || !os.SameFile(info, finfo) {
		return desktopSessionState{}, false
	}
	raw, err := io.ReadAll(io.LimitReader(file, (16<<10)+1))
	if err != nil || len(raw) > 16<<10 {
		return desktopSessionState{}, false
	}
	state, err := protocol.DecodeStrictJSON[desktopSessionState](bytes.NewReader(raw))
	if err != nil || !state.valid() {
		return desktopSessionState{}, false
	}
	return state, true
}

func x11SocketPath(display string) string {
	if num, ok := strings.CutPrefix(display, ":"); ok && num != "" {
		return filepath.Join("/tmp/.X11-unix", "X"+num)
	}
	return ""
}

func x11LockPath(display string) string {
	if num, ok := strings.CutPrefix(display, ":"); ok && num != "" {
		return filepath.Join("/tmp", ".X"+num+"-lock")
	}
	return ""
}

func ensureX11SocketDir(display string) {
	const dir = "/tmp/.X11-unix"
	_ = os.MkdirAll(dir, 01777)
	_ = os.Chmod(dir, 01777)
	for _, p := range []string{x11LockPath(display), x11SocketPath(display)} {
		if p != "" {
			_ = os.Remove(p)
		}
	}
}

func dialOK(network, addr string, timeout time.Duration) bool {
	conn, err := net.DialTimeout(network, addr, timeout)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func xvncArgs(display string, rfbPort int) []string {
	return []string{
		display, "-geometry", desktopGeometry, "-depth", "24", "-rfbport", strconv.Itoa(rfbPort),
		"-localhost", "-nolisten", "tcp", "-SecurityTypes", "None", "-AlwaysShared",
		"-AcceptPointerEvents", "-AcceptKeyEvents", "-FrameRate", "24", "-ZlibLevel", "1", "-CompareFB", "1", "-dpi", "96",
	}
}

func activeDesktopDisplay() (desktopSessionState, error) {
	state, ok := readDesktopSessionState(desktopReadyPath)
	if !ok {
		return desktopSessionState{}, errors.New("virtual desktop session is not ready")
	}
	if _, err := os.Stat("/usr/local/bin/kabiro-recording-encoder"); err != nil {
		return desktopSessionState{}, errors.New("recording encoder is unavailable")
	}
	if sock := x11SocketPath(state.Display); sock != "" && !dialOK("unix", sock, 80*time.Millisecond) {
		return desktopSessionState{}, errors.New("virtual desktop X11 display is not reachable")
	}
	addr := state.RFBAddress
	if addr == "" {
		addr = defaultVNCAddress
	}
	if !dialOK("tcp", addr, 80*time.Millisecond) {
		return desktopSessionState{}, errors.New("virtual desktop VNC listener is not reachable")
	}
	return state, nil
}

func startDBusSession(ctx context.Context) (*exec.Cmd, string) {
	daemon, err := exec.LookPath("dbus-daemon")
	if err != nil {
		return nil, ""
	}
	const sock = "/tmp/kabiro-dbus-session.sock"
	_ = os.Remove(sock)
	addr := "unix:path=" + sock
	cmd := exec.CommandContext(ctx, daemon, "--session", "--nofork", "--address="+addr)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + desktopDisplay}
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	if cmd.Start() != nil {
		return nil, ""
	}
	return cmd, addr
}

func waitForXvncReady(ctx context.Context, timeout time.Duration) error {
	return waitForXvncSocketReady(ctx, defaultVNCAddress, x11SocketPath(desktopDisplay), timeout, nil)
}

func xvncExitErr(err error) error {
	if err != nil {
		return fmt.Errorf("virtual desktop Xvnc exited before ready: %w", err)
	}
	return errors.New("virtual desktop Xvnc exited before ready")
}

func waitForXvncSocketReady(ctx context.Context, rfbAddr, x11Socket string, timeout time.Duration, exited <-chan error) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if exited != nil {
			select {
			case err := <-exited:
				return xvncExitErr(err)
			default:
			}
		}
		if dialOK("tcp", rfbAddr, 100*time.Millisecond) && (x11Socket == "" || dialOK("unix", x11Socket, 100*time.Millisecond)) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-exited:
			return xvncExitErr(err)
		case <-time.After(15 * time.Millisecond):
		}
	}
	return errors.New("virtual desktop VNC did not become ready in time")
}

func startOpenboxWM(ctx context.Context, state desktopSessionState, withAgentDesktop bool) *exec.Cmd {
	openbox, err := exec.LookPath("openbox")
	if err != nil {
		return nil
	}
	var wmArgs []string
	if !withAgentDesktop && os.WriteFile(previewOpenboxConfigPath, []byte(previewOpenboxConfig), 0600) == nil {
		wmArgs = []string{"--config-file", previewOpenboxConfigPath}
	}
	cmd := exec.CommandContext(ctx, openbox, wmArgs...)
	cmd.Env, cmd.Stdout, cmd.Stderr = state.env(), io.Discard, io.Discard
	_ = cmd.Start()
	return cmd
}

func bootstrapAgentDesktopAsync(ctx context.Context, state desktopSessionState, wg *sync.WaitGroup) {
	ad, err := exec.LookPath("agent-desktop")
	if err != nil {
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
		base.AgentSessionID = parsed.Data.SessionID
		_ = writeDesktopSessionState(desktopReadyPath, base)
		overlay := exec.CommandContext(ctx, ad, "--session", base.AgentSessionID, "cursor-overlay", "enable")
		overlay.Env = base.env()
		_ = overlay.Run()
	}(state)
}

func killCmd(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}
}

func waitErrChan(ch <-chan error, timeout time.Duration) bool {
	if ch == nil {
		return true
	}
	select {
	case err := <-ch:
		_ = err
		return true
	case <-time.After(timeout):
		return false
	}
}

func stopWatchedCmd(cmd *exec.Cmd, exited <-chan error) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	waitErrChan(exited, 2*time.Second)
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
	xvncCmd.Stdout, xvncCmd.Stderr = io.Discard, xvncStderr
	if err := xvncCmd.Start(); err != nil {
		killCmd(dbusCmd)
		return desktopSessionState{}, func() {}, fmt.Errorf("virtual desktop Xvnc failed to start: %w", err)
	}
	xvncExited := make(chan error, 1)
	go func() { xvncExited <- xvncCmd.Wait() }()
	if readyErr := waitForXvncSocketReady(ctx, defaultVNCAddress, x11SocketPath(desktopDisplay), 4*time.Second, xvncExited); readyErr != nil {
		stopWatchedCmd(xvncCmd, xvncExited)
		killCmd(dbusCmd)
		if detail := strings.TrimSpace(string(xvncStderr.Bytes())); detail != "" {
			return desktopSessionState{}, func() {}, fmt.Errorf("%w: %s", readyErr, detail)
		}
		return desktopSessionState{}, func() {}, readyErr
	}
	state := desktopSessionState{Display: desktopDisplay, DBusAddress: dbusAddr, RFBAddress: defaultVNCAddress}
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
	return state, func() {
		overlayDone.Wait()
		_ = os.Remove(desktopReadyPath)
		killCmd(wmCmd)
		killCmd(dbusCmd)
		stopWatchedCmd(xvncCmd, xvncExited)
	}, nil
}
