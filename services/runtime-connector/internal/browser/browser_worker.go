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

const (
	browserSocketPath = "/kabiro/browser/app.sock"
	browserAppsPath   = "/kabiro/browser/config/apps.json"
)

const browserMCPVersion = "1.13.0"

var commonChromeFlags = []string{
	"--no-sandbox", "--test-type", "--disable-dev-shm-usage",
	"--window-size=1280,720", "--window-position=0,0",
	"--renderer-process-limit=2",
	"--proxy-bypass-list=<-loopback>", "--disable-quic",
	"--disable-background-networking", "--disable-sync", "--disable-extensions",
	"--disable-default-apps", "--disable-component-update", "--disable-breakpad",
	"--no-first-run", "--no-default-browser-check", "--mute-audio",
	"--disk-cache-size=16777216", "--media-cache-size=16777216",
	"--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess",
}

func startLoopbackBridge() (func(), error) {
	bridge, transport := newBrowserLoopbackBridge(browserSocketPath)
	listener, err := net.Listen("tcp", "127.0.0.1:3128")
	if err != nil {
		transport.CloseIdleConnections()
		return nil, errors.New("browser loopback bridge unavailable")
	}
	server := &http.Server{
		Handler: bridge, ReadHeaderTimeout: 3 * time.Second,
		IdleTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	go func() { _ = server.Serve(listener) }()
	return func() { server.Close(); transport.CloseIdleConnections() }, nil
}

func startWorkerDesktop(ctx context.Context, withAgent bool) ([]protocol.Channel, desktopSessionState, func(), func(), error) {
	if err := restrictNativeBrowserWorker(); err != nil {
		return nil, desktopSessionState{}, nil, nil, err
	}
	channels, err := readBrowserApps()
	if err != nil {
		return nil, desktopSessionState{}, nil, nil, err
	}
	desktopState, stopDesktop, err := startVirtualDesktopMode(ctx, withAgent)
	if err != nil {
		return nil, desktopSessionState{}, nil, nil, err
	}
	stopBridge, err := startLoopbackBridge()
	if err != nil {
		stopDesktop()
		return nil, desktopSessionState{}, nil, nil, err
	}
	return channels, desktopState, stopBridge, stopDesktop, nil
}

// RunBrowserWorker is the fixed entrypoint of the isolated browser/desktop worker.
func RunBrowserWorker(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	channels, desktopState, stopBridge, stopDesktop, err := startWorkerDesktop(ctx, true)
	if err != nil {
		return err
	}
	defer stopDesktop()
	defer stopBridge()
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
		stopBridge()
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
	channels, desktopState, stopBridge, stopDesktop, err := startWorkerDesktop(ctx, false)
	if err != nil {
		return err
	}
	defer stopDesktop()
	defer stopBridge()
	primaryApp := channels[0].Name
	for _, ch := range channels {
		if ch.Name == "app" {
			primaryApp = ch.Name
			break
		}
	}
	chromeArgs := append(append([]string{}, commonChromeFlags...),
		"--no-zygote", "--start-maximized", "--disable-gpu", "--in-process-gpu",
		"--proxy-server=http://127.0.0.1:3128",
		"--user-data-dir=/tmp/kabiro-preview-profile",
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
	stopBridge()
	if chrome.Process != nil {
		procutil.TerminateAssignedProcess(chrome)
	}
	return nil
}

func decodeBoundedJPEG(encoded string, maxBytes int) ([]byte, error) {
	if len(encoded) > base64.StdEncoding.EncodedLen(maxBytes) {
		return nil, errors.New("browser screenshot exceeds its image bound")
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(decoded) > maxBytes {
		return nil, errors.New("browser screenshot encoding is invalid")
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(decoded))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 1280 || cfg.Height > 720 {
		return nil, errors.New("browser screenshot dimensions are invalid")
	}
	return decoded, nil
}

// Re-encode inline Chromium JPEGs with Go's interleaved baseline encoder so
// model image readers never render separate-scan JPEGs as green stripes.
func normalizeBrowserScreenshot(line []byte) ([]byte, error) {
	var reply, result map[string]json.RawMessage
	var content []map[string]json.RawMessage
	if json.Unmarshal(line, &reply) != nil || json.Unmarshal(reply["result"], &result) != nil || json.Unmarshal(result["content"], &content) != nil {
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
		if changed || json.Unmarshal(item["data"], &data) != nil {
			return nil, errors.New("browser screenshot exceeds its image bound")
		}
		decoded, err := decodeBoundedJPEG(data, 1<<20)
		if err != nil {
			return nil, err
		}
		img, err := jpeg.Decode(bytes.NewReader(decoded))
		if err != nil {
			return nil, errors.New("browser screenshot JPEG is invalid")
		}
		var encoded bytes.Buffer
		if jpeg.Encode(&encoded, img, &jpeg.Options{Quality: 75}) != nil || encoded.Len() > 1<<20 {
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
		"--no-usage-statistics", "--no-performance-crux", "--no-source-maps",
		"--no-javascript-evaluation", "--no-category-performance", "--no-category-memory",
		"--no-category-extensions", "--no-category-experimental-webmcp", "--no-category-experimental-third-party",
		"--no-category-pwa", "--no-category-network", "--experimental-structured-content",
		"--screenshot-format=jpeg", "--screenshot-quality=75",
		"--screenshot-max-width=1280", "--screenshot-max-height=720",
	}
	for _, flag := range commonChromeFlags {
		args = append(args, "--chrome-arg="+flag)
	}
	seen := make(map[string]bool)
	for _, ch := range channels {
		if ch.Kind != "app" || !protocol.ChannelPattern.MatchString(ch.Name) ||
			protocol.ValidateTarget(ch.Target) != nil || seen[ch.Name] {
			return nil, errors.New("browser accepts only unique declared App channels")
		}
		seen[ch.Name] = true
		args = append(args,
			"--allowed-url-pattern=http://"+ch.Name+".kabiro.invalid/*",
			"--allowed-url-pattern="+strings.TrimSuffix(ch.Target, "/")+"/*",
		)
	}
	return args, nil
}
