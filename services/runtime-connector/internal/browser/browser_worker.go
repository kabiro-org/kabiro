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
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	browserProxyAddr         = "127.0.0.1:3128"
	browserAppsPath          = "/kabiro/browser/config/apps.json"
	previewOpenboxConfigPath = "/tmp/kabiro-openbox-rc.xml"
	previewOpenboxConfig     = `<?xml version="1.0" encoding="UTF-8"?><openbox_config xmlns="http://openbox.org/3.4/rc"><applications><application class="*"><decor>no</decor><maximized>yes</maximized></application></applications></openbox_config>`
	desktopDisplay           = ":99"
	desktopGeometry          = "1280x720"
	desktopRFBPort           = 5900
	desktopReadyPath         = "/tmp/kabiro-desktop-display.json"
	desktopShellMaxBytes     = 256 << 10
)

const browserMCPVersion = "1.13.0"

var (
	desktopDisplayPattern        = regexp.MustCompile(`^:[0-9]{1,5}$`)
	desktopAgentSessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	desktopDBusAddressPattern    = regexp.MustCompile(`^unix:path=/[A-Za-z0-9._/@-]+$`)
	commonChromeFlags            = []string{
		"--no-sandbox", "--test-type", "--disable-dev-shm-usage", "--window-size=1280,720", "--window-position=0,0",
		"--renderer-process-limit=2", "--proxy-bypass-list=<-loopback>", "--disable-quic", "--disable-background-networking",
		"--disable-sync", "--disable-extensions", "--disable-default-apps", "--disable-component-update", "--disable-breakpad",
		"--no-first-run", "--no-default-browser-check", "--mute-audio", "--disk-cache-size=16777216", "--media-cache-size=16777216",
		"--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess",
	}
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
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 16<<10 {
		return desktopSessionState{}, false
	}
	state, err := protocol.DecodeStrictJSON[desktopSessionState](bytes.NewReader(raw))
	return state, err == nil && state.valid()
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
	if _, err := os.Stat("/usr/bin/ffmpeg"); err != nil {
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

func waitForXvncReady(ctx context.Context, timeout time.Duration) error {
	return waitForXvncSocketReady(ctx, defaultVNCAddress, x11SocketPath(desktopDisplay), timeout, nil)
}

func waitForXvncSocketReady(ctx context.Context, rfbAddr, x11Socket string, timeout time.Duration, exited <-chan error) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		select {
		case err := <-exited:
			if err != nil {
				return fmt.Errorf("virtual desktop Xvnc exited before ready: %w", err)
			}
			return errors.New("virtual desktop Xvnc exited before ready")
		default:
		}
		if dialOK("tcp", rfbAddr, 100*time.Millisecond) && (x11Socket == "" || dialOK("unix", x11Socket, 100*time.Millisecond)) {
			return nil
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

func startVirtualDesktopMode(ctx context.Context, withAgentDesktop bool) (desktopSessionState, func(), error) {
	xvnc, err := exec.LookPath("Xvnc")
	if err != nil {
		return desktopSessionState{}, func() {}, errors.New("virtual desktop Xvnc binary is unavailable")
	}
	_ = os.MkdirAll("/tmp/.X11-unix", 01777)
	_ = os.Chmod("/tmp/.X11-unix", 01777)
	if num, ok := strings.CutPrefix(desktopDisplay, ":"); ok && num != "" {
		_ = os.Remove(filepath.Join("/tmp", ".X"+num+"-lock"))
		_ = os.Remove(filepath.Join("/tmp/.X11-unix", "X"+num))
	}
	var dbusCmd *exec.Cmd
	dbusAddr := ""
	if withAgentDesktop {
		if daemon, err := exec.LookPath("dbus-daemon"); err == nil {
			const sock = "/tmp/kabiro-dbus-session.sock"
			_ = os.Remove(sock)
			addr := "unix:path=" + sock
			cmd := exec.CommandContext(ctx, daemon, "--session", "--nofork", "--address="+addr)
			cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + desktopDisplay}
			cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
			if cmd.Start() == nil {
				dbusCmd, dbusAddr = cmd, addr
			}
		}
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
	stopXvnc := func() {
		if xvncCmd.Process != nil {
			_ = xvncCmd.Process.Kill()
		}
		waitErrChan(xvncExited, 2*time.Second)
	}
	if readyErr := waitForXvncSocketReady(ctx, defaultVNCAddress, x11SocketPath(desktopDisplay), 4*time.Second, xvncExited); readyErr != nil {
		stopXvnc()
		killCmd(dbusCmd)
		if detail := strings.TrimSpace(string(xvncStderr.Bytes())); detail != "" {
			return desktopSessionState{}, func() {}, fmt.Errorf("%w: %s", readyErr, detail)
		}
		return desktopSessionState{}, func() {}, readyErr
	}
	state := desktopSessionState{Display: desktopDisplay, DBusAddress: dbusAddr, RFBAddress: defaultVNCAddress}
	if err := writeDesktopSessionState(desktopReadyPath, state); err != nil {
		stopXvnc()
		killCmd(dbusCmd)
		return desktopSessionState{}, func() {}, fmt.Errorf("virtual desktop session state could not be recorded: %w", err)
	}
	var wmCmd *exec.Cmd
	if openbox, err := exec.LookPath("openbox"); err == nil {
		var wmArgs []string
		if !withAgentDesktop && os.WriteFile(previewOpenboxConfigPath, []byte(previewOpenboxConfig), 0600) == nil {
			wmArgs = []string{"--config-file", previewOpenboxConfigPath}
		}
		cmd := exec.CommandContext(ctx, openbox, wmArgs...)
		cmd.Env, cmd.Stdout, cmd.Stderr = state.env(), io.Discard, io.Discard
		if cmd.Start() == nil {
			wmCmd = cmd
		}
	}
	var overlayDone sync.WaitGroup
	if withAgentDesktop {
		if ad, err := exec.LookPath("agent-desktop"); err == nil {
			overlayDone.Add(1)
			go func(base desktopSessionState) {
				defer overlayDone.Done()
				startSess := exec.CommandContext(ctx, ad, "session", "start")
				startSess.Env = base.env()
				out, err := startSess.Output()
				var parsed struct {
					Data struct {
						SessionID string `json:"session_id"`
					} `json:"data"`
				}
				if err != nil || json.Unmarshal(out, &parsed) != nil || parsed.Data.SessionID == "" {
					return
				}
				base.AgentSessionID = parsed.Data.SessionID
				_ = writeDesktopSessionState(desktopReadyPath, base)
				overlay := exec.CommandContext(ctx, ad, "--session", base.AgentSessionID, "cursor-overlay", "enable")
				overlay.Env = base.env()
				_ = overlay.Run()
			}(state)
		}
	}
	return state, func() {
		overlayDone.Wait()
		_ = os.Remove(desktopReadyPath)
		killCmd(wmCmd)
		killCmd(dbusCmd)
		stopXvnc()
	}, nil
}

func startWorkerDesktop(ctx context.Context, withAgent bool) ([]protocol.Channel, desktopSessionState, func(), error) {
	if err := restrictNativeBrowserWorker(); err != nil {
		return nil, desktopSessionState{}, nil, err
	}
	channels, err := readBrowserApps()
	if err != nil {
		return nil, desktopSessionState{}, nil, err
	}
	desktopState, stopDesktop, err := startVirtualDesktopMode(ctx, withAgent)
	if err != nil {
		return nil, desktopSessionState{}, nil, err
	}
	return channels, desktopState, stopDesktop, nil
}

// RunBrowserWorker is the fixed entrypoint of the isolated browser/desktop worker.
func RunBrowserWorker(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	channels, desktopState, stopDesktop, err := startWorkerDesktop(ctx, true)
	if err != nil {
		return err
	}
	defer stopDesktop()
	arguments, err := browserWorkerArguments(channels)
	if err != nil {
		return err
	}
	command := exec.Command("/usr/local/bin/node", arguments...)
	command.Env = append(desktopState.env(),
		"TMPDIR=/tmp", "XDG_CONFIG_HOME=/tmp/config", "XDG_CACHE_HOME=/tmp/cache", "CI=1",
		"CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1", "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1",
	)
	output := &browserScreenshotOutput{writer: os.Stdout, cancel: cancel}
	command.Stdin, command.Stdout, command.Stderr = os.Stdin, output, os.Stderr
	procutil.PrepareAssignedProcess(command)
	if err := command.Start(); err != nil {
		return errors.New("pinned browser tools failed to start")
	}
	defer procutil.StopAssignedProcess(command)
	finished := make(chan error, 1)
	go func() { finished <- command.Wait() }()
	select {
	case err := <-finished:
		if err != nil || len(output.pending) != 0 {
			return errors.New("pinned browser tools exited unexpectedly")
		}
		return nil
	case <-ctx.Done():
		procutil.TerminateAssignedProcess(command)
		if !waitErrChan(finished, 6*time.Second) {
			procutil.StopAssignedProcess(command)
			waitErrChan(finished, 3*time.Second)
		}
		return nil
	}
}

// RunPreviewDesktopWorker runs a lean interactive Remote Desktop for human Preview sessions.
func RunPreviewDesktopWorker(ctx context.Context) error {
	channels, desktopState, stopDesktop, err := startWorkerDesktop(ctx, false)
	if err != nil {
		return err
	}
	defer stopDesktop()
	primaryApp := channels[0].Name
	for _, ch := range channels {
		if ch.Name == "app" {
			primaryApp = ch.Name
			break
		}
	}
	chromeArgs := append(append([]string{}, commonChromeFlags...),
		"--no-zygote", "--start-maximized", "--disable-gpu", "--in-process-gpu",
		"--proxy-server=http://"+browserProxyAddr, "--user-data-dir=/tmp/kabiro-preview-profile",
		"--app=http://"+primaryApp+".kabiro.invalid/",
	)
	chrome := exec.Command("/opt/kabiro/chromium", chromeArgs...)
	chrome.Env = append(desktopState.env(), "TMPDIR=/tmp", "XDG_CONFIG_HOME=/tmp/config", "XDG_CACHE_HOME=/tmp/cache")
	chrome.Stdout, chrome.Stderr = io.Discard, io.Discard
	procutil.PrepareAssignedProcess(chrome)
	if err := chrome.Start(); err == nil {
		defer procutil.StopAssignedProcess(chrome)
		go func() { _ = chrome.Wait() }()
	}
	<-ctx.Done()
	if chrome.Process != nil {
		procutil.TerminateAssignedProcess(chrome)
	}
	return nil
}

type browserScreenshotOutput struct {
	writer  io.Writer
	cancel  context.CancelFunc
	pending []byte
}

func (output *browserScreenshotOutput) Write(data []byte) (size int, err error) {
	defer func() {
		if err != nil && output.cancel != nil {
			output.cancel()
		}
	}()
	size = len(data)
	for len(data) > 0 {
		end := bytes.IndexByte(data, '\n')
		part := data
		if end >= 0 {
			part = data[:end]
		}
		if len(output.pending)+len(part) > 3<<20 {
			return 0, errors.New("browser MCP output exceeds its bound")
		}
		output.pending = append(output.pending, part...)
		if end < 0 {
			break
		}
		framed := append(output.pending, '\n')
		if n, err := output.writer.Write(framed); err != nil {
			return 0, err
		} else if n != len(framed) {
			return 0, io.ErrShortWrite
		}
		output.pending = output.pending[:0]
		data = data[end+1:]
	}
	return size, nil
}

func readBrowserApps() ([]protocol.Channel, error) {
	file, err := os.Open(browserAppsPath)
	if err != nil {
		return nil, errors.New("browser App assignment unavailable")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16384 {
		return nil, errors.New("browser App assignment exceeds its bound")
	}
	channels, err := protocol.DecodeStrictJSON[[]protocol.Channel](io.LimitReader(file, 16385))
	if err != nil {
		return nil, errors.New("invalid browser App assignment")
	}
	if _, err := browserWorkerArguments(channels); err != nil {
		return nil, err
	}
	return channels, nil
}

func browserWorkerArguments(channels []protocol.Channel) ([]string, error) {
	if len(channels) == 0 || len(channels) > 8 {
		return nil, errors.New("browser requires between one and eight declared Apps")
	}
	args := []string{
		"/opt/kabiro/browser-mcp/entrypoint.js", "--isolated",
		"--chrome-arg=--force-renderer-accessibility", "--executable-path=/opt/kabiro/chromium",
		"--proxy-server=http://127.0.0.1:3128", "--viewport=1280x720",
		"--no-usage-statistics", "--no-performance-crux", "--no-source-maps", "--no-javascript-evaluation",
		"--no-category-performance", "--no-category-memory", "--no-category-extensions",
		"--no-category-experimental-webmcp", "--no-category-experimental-third-party",
		"--no-category-pwa", "--no-category-network", "--experimental-structured-content",
		"--screenshot-format=jpeg", "--screenshot-quality=75", "--screenshot-max-width=1280", "--screenshot-max-height=720",
	}
	for _, flag := range commonChromeFlags {
		args = append(args, "--chrome-arg="+flag)
	}
	seen := make(map[string]bool)
	for _, ch := range channels {
		if ch.Kind != "app" || !protocol.ChannelPattern.MatchString(ch.Name) || protocol.ValidateTarget(ch.Target) != nil || seen[ch.Name] {
			return nil, errors.New("browser accepts only unique declared App channels")
		}
		seen[ch.Name] = true
		args = append(args, "--allowed-url-pattern=http://"+ch.Name+".kabiro.invalid/*", "--allowed-url-pattern="+strings.TrimSuffix(ch.Target, "/")+"/*")
	}
	return args, nil
}
