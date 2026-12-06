package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/jpeg"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const browserSocketPath = "/kabiro/browser/app.sock"
const browserAppsPath = "/kabiro/browser/config/apps.json"
const browserMCPVersion = "1.13.0"

// RunBrowserWorker is the fixed entrypoint of the isolated browser/desktop worker.
// It has no workspace checkout, credentials, or external network egress.
// Its stdio is internal to the native gateway, never an exposed runtime channel.
func RunBrowserWorker(ctx context.Context) error {
	if err := restrictNativeBrowserWorker(); err != nil {
		return err
	}
	ctx, cancel, err := browserAuthorityContext(ctx, browserAuthorityPath)
	if err != nil {
		return err
	}
	defer cancel()
	channels, err := readBrowserApps()
	if err != nil {
		return err
	}
	desktopState, stopDesktop, desktopLive := startVirtualDesktop(ctx)
	defer stopDesktop()
	arguments, err := browserWorkerArgumentsWithDesktop(channels, desktopLive)
	if err != nil {
		return err
	}
	bridge, transport := newBrowserLoopbackBridge(browserSocketPath)
	defer transport.CloseIdleConnections()
	listener, err := net.Listen("tcp", "127.0.0.1:3128")
	if err != nil {
		return errors.New("browser loopback bridge unavailable")
	}
	server := &http.Server{
		Handler: bridge, ReadHeaderTimeout: 3 * time.Second,
		IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	defer server.Close()
	go func() { _ = server.Serve(listener) }()
	command := exec.Command("/usr/local/bin/node", arguments...)
	// Do not inherit the parent process environment. In particular, never pass
	// Kabiro, model provider, forge, proxy or connector credentials to upstream.
	command.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/tmp",
		"XDG_CONFIG_HOME=/tmp/config", "XDG_CACHE_HOME=/tmp/cache", "CI=1",
		"CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1", "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1",
	}
	if desktopLive {
		command.Env = append(command.Env, "DISPLAY="+desktopState.Display, "ACCESSIBILITY_ENABLED=1")
		if desktopState.DBusAddress != "" {
			command.Env = append(command.Env, "DBUS_SESSION_BUS_ADDRESS="+desktopState.DBusAddress)
		}
	}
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
		server.Close()
		procutil.TerminateAssignedProcess(command)
		select {
		case err := <-finished:
			_ = err
		case <-time.After(6 * time.Second):
			procutil.StopAssignedProcess(command)
			select {
			case err := <-finished:
				_ = err
			case <-time.After(3 * time.Second):
			}
		}
		return nil
	}
}

// RunPreviewDesktopWorker runs an ultra-lean interactive Remote Desktop for
// human Preview sessions: Xvnc + openbox + loopback app proxy + lean Chromium
// directly on the primary declared app (no Node.js, chrome-devtools-mcp, D-Bus,
// or agent-desktop overhead).
func RunPreviewDesktopWorker(ctx context.Context) error {
	if err := restrictNativeBrowserWorker(); err != nil {
		return err
	}
	channels, err := readBrowserApps()
	if err != nil {
		return err
	}
	desktopState, stopDesktop, desktopLive := startPreviewVirtualDesktop(ctx)
	defer stopDesktop()
	if !desktopLive {
		return errors.New("virtual desktop VNC is unavailable")
	}
	bridge, transport := newBrowserLoopbackBridge(browserSocketPath)
	defer transport.CloseIdleConnections()
	listener, err := net.Listen("tcp", "127.0.0.1:3128")
	if err != nil {
		return errors.New("browser loopback bridge unavailable")
	}
	server := &http.Server{
		Handler: bridge, ReadHeaderTimeout: 3 * time.Second,
		IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	defer server.Close()
	go func() { _ = server.Serve(listener) }()

	primaryApp := channels[0].Name
	for _, ch := range channels {
		if ch.Name == "app" {
			primaryApp = ch.Name
			break
		}
	}
	appURL := "http://" + primaryApp + ".kabiro.invalid/"
	chromeArgs := []string{
		"--no-sandbox", "--test-type", "--no-zygote", "--disable-dev-shm-usage",
		"--start-maximized", "--window-size=1280,720", "--window-position=0,0",
		"--disable-gpu", "--in-process-gpu", "--renderer-process-limit=2",
		"--proxy-server=http://127.0.0.1:3128", "--proxy-bypass-list=<-loopback>", "--disable-quic",
		"--disable-background-networking", "--disable-sync", "--disable-extensions",
		"--disable-default-apps", "--disable-component-update", "--disable-breakpad",
		"--no-first-run", "--no-default-browser-check", "--mute-audio",
		"--disk-cache-size=16777216", "--media-cache-size=16777216",
		"--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess",
		"--user-data-dir=/tmp/kabiro-preview-profile",
		"--app=" + appURL,
	}
	chrome := exec.Command("/opt/kabiro/chromium", chromeArgs...)
	chrome.Env = append(desktopState.env(),
		"TMPDIR=/tmp", "XDG_CONFIG_HOME=/tmp/config", "XDG_CACHE_HOME=/tmp/cache",
	)
	chrome.Stdout, chrome.Stderr = io.Discard, io.Discard
	procutil.PrepareAssignedProcess(chrome)
	if err := chrome.Start(); err == nil {
		defer procutil.StopAssignedProcess(chrome)
		go func() { _ = chrome.Wait() }()
	}
	<-ctx.Done()
	server.Close()
	if chrome.Process != nil {
		procutil.TerminateAssignedProcess(chrome)
	}
	return nil
}

// Chromium's fast JPEG encoder emits separate baseline component scans. Some
// model image readers render those otherwise valid JPEGs as green stripes.
// Re-encode only inline screenshots with Go's interleaved baseline encoder.
// Keep the existing JPEG quality, dimensions, media type and MCP envelope.
func normalizeBrowserScreenshot(line []byte) ([]byte, error) {
	var reply map[string]json.RawMessage
	if json.Unmarshal(line, &reply) != nil {
		return line, nil
	}
	var result map[string]json.RawMessage
	if json.Unmarshal(reply["result"], &result) != nil {
		return line, nil
	}
	var content []map[string]json.RawMessage
	if json.Unmarshal(result["content"], &content) != nil {
		return line, nil
	}
	changed := false
	for _, item := range content {
		var kind, mediaType, data string
		_ = json.Unmarshal(item["type"], &kind)
		_ = json.Unmarshal(item["mimeType"], &mediaType)
		if kind != "image" || mediaType != "image/jpeg" {
			continue
		}
		if changed || json.Unmarshal(item["data"], &data) != nil || len(data) > base64.StdEncoding.EncodedLen(1<<20) {
			return nil, errors.New("browser screenshot exceeds its image bound")
		}
		decoded, err := base64.StdEncoding.DecodeString(data)
		if err != nil || len(decoded) > 1<<20 {
			return nil, errors.New("browser screenshot encoding is invalid")
		}
		config, err := jpeg.DecodeConfig(bytes.NewReader(decoded))
		if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > 1280 || config.Height > 720 {
			return nil, errors.New("browser screenshot dimensions are invalid")
		}
		image, err := jpeg.Decode(bytes.NewReader(decoded))
		if err != nil {
			return nil, errors.New("browser screenshot JPEG is invalid")
		}
		var encoded bytes.Buffer
		if jpeg.Encode(&encoded, image, &jpeg.Options{Quality: 75}) != nil || encoded.Len() > 1<<20 {
			return nil, errors.New("browser screenshot could not be normalized within its bound")
		}
		item["data"], _ = json.Marshal(base64.StdEncoding.EncodeToString(encoded.Bytes()))
		changed = true
	}
	if !changed {
		return line, nil
	}
	result["content"], _ = json.Marshal(content)
	reply["result"], _ = json.Marshal(result)
	return json.Marshal(reply)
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
		line, err := normalizeBrowserScreenshot(output.pending)
		if err != nil {
			return 0, err
		}
		framed := append(line, '\n')
		if written, err := output.writer.Write(framed); err != nil {
			return 0, err
		} else if written != len(framed) {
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
	var channels []protocol.Channel
	decoder := json.NewDecoder(io.LimitReader(file, 16385))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&channels); err != nil {
		return nil, errors.New("invalid browser App assignment")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil, errors.New("invalid browser App assignment trailer")
	}
	if _, err := browserWorkerArguments(channels); err != nil {
		return nil, err
	}
	return channels, nil
}

func browserWorkerArguments(channels []protocol.Channel) ([]string, error) {
	return browserWorkerArgumentsWithDesktop(channels, false)
}

func browserWorkerArgumentsWithDesktop(channels []protocol.Channel, desktop bool) ([]string, error) {
	if len(channels) == 0 || len(channels) > 8 {
		return nil, errors.New("browser requires between one and eight declared Apps")
	}
	arguments := []string{
		"/opt/kabiro/browser-mcp/entrypoint.js",
		"--isolated",
	}
	if desktop {
		arguments = append(arguments,
			"--chrome-arg=--window-size=1280,720",
			"--chrome-arg=--window-position=0,0",
			"--chrome-arg=--force-renderer-accessibility",
		)
	} else {
		arguments = append(arguments, "--headless")
	}
	arguments = append(arguments,
		"--executable-path=/opt/kabiro/chromium",
		"--proxy-server=http://127.0.0.1:3128", "--viewport=1280x720",
		"--chrome-arg=--proxy-bypass-list=<-loopback>", "--chrome-arg=--disable-quic",
		"--chrome-arg=--no-sandbox", "--chrome-arg=--test-type", "--chrome-arg=--disable-dev-shm-usage",
		"--chrome-arg=--disable-background-networking", "--chrome-arg=--disable-sync",
		"--chrome-arg=--disable-extensions", "--chrome-arg=--disable-default-apps",
		"--chrome-arg=--disable-component-update", "--chrome-arg=--disable-breakpad",
		"--chrome-arg=--no-first-run", "--chrome-arg=--no-default-browser-check",
		"--chrome-arg=--mute-audio", "--chrome-arg=--renderer-process-limit=2",
		"--chrome-arg=--disk-cache-size=16777216", "--chrome-arg=--media-cache-size=16777216",
		"--chrome-arg=--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess",
		"--no-usage-statistics", "--no-performance-crux", "--no-source-maps",
		"--no-javascript-evaluation", "--no-category-performance", "--no-category-memory",
		"--no-category-extensions", "--no-category-experimental-webmcp", "--no-category-experimental-third-party",
		"--no-category-pwa", "--no-category-network",
		"--experimental-structured-content",
		"--experimental-screencast", "--experimental-ffmpeg-path=/usr/local/bin/kabiro-recording-encoder",
		"--experimental-screencast-fps=15",
		"--screenshot-format=jpeg", "--screenshot-quality=75",
		"--screenshot-max-width=1280", "--screenshot-max-height=720",
	)
	seen := make(map[string]bool)
	for _, channel := range channels {
		if channel.Kind != "app" || !protocol.ChannelPattern.MatchString(channel.Name) ||
			protocol.ValidateTarget(channel.Target) != nil || seen[channel.Name] {
			return nil, errors.New("browser accepts only unique declared App channels")
		}
		seen[channel.Name] = true
		arguments = append(arguments, "--allowed-url-pattern=http://"+channel.Name+".kabiro.invalid/*")
		arguments = append(arguments, "--allowed-url-pattern="+strings.TrimSuffix(channel.Target, "/")+"/*")
	}
	return arguments, nil
}
