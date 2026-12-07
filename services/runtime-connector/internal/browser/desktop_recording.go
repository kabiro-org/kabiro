package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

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
	if err := prepareNativeBrowserProcess(grab); err != nil {
		return err
	}
	encode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder", encodeArgs...)
	if err := prepareNativeBrowserProcess(encode); err != nil {
		return err
	}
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
	encode := r.encoder
	done := r.done
	r.grabber = nil
	r.encoder = nil
	r.done = nil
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
		if encode != nil && encode.Process != nil {
			_ = encode.Process.Kill()
		}
		return <-done
	case <-ctx.Done():
		if grab.Process != nil {
			_ = grab.Process.Kill()
		}
		if encode != nil && encode.Process != nil {
			_ = encode.Process.Kill()
		}
		if waitErr := <-done; waitErr != nil && ctx.Err() == nil {
			return waitErr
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

// prepareDesktopProcess defaults to prepareNativeBrowserProcess so every
// desktop subprocess drops from UID 0 to UID/GID 1000 with Setpgid/Pdeathsig.
// Overridden only by unit tests running on non-root / non-Linux hosts.
var prepareDesktopProcess = prepareNativeBrowserProcess

type cappedWriter struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := w.limit - w.buf.Len()
	if remaining <= 0 {
		w.truncated = true
		return len(p), nil
	}
	if len(p) > remaining {
		_, _ = w.buf.Write(p[:remaining])
		w.truncated = true
		return len(p), nil
	}
	_, _ = w.buf.Write(p)
	return len(p), nil
}

func (w *cappedWriter) Bytes() []byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return bytes.Clone(w.buf.Bytes())
}

func (w *cappedWriter) Len() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Len()
}

func (w *cappedWriter) Truncated() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.truncated
}

func createDisposableSandboxDir() (string, error) {
	dir, err := os.MkdirTemp("", "kabiro-qa-sandbox-")
	if err != nil {
		return "", errors.New("disposable sandbox directory could not be created")
	}
	if err := os.Chmod(dir, 0700); err != nil {
		_ = os.RemoveAll(dir)
		return "", errors.New("disposable sandbox directory permissions failed")
	}
	if os.Geteuid() == 0 {
		if err := os.Chown(dir, 1000, 1000); err != nil {
			_ = os.RemoveAll(dir)
			return "", errors.New("disposable sandbox directory ownership failed")
		}
	}
	return dir, nil
}

// runDisposableShell executes a verification command inside an isolated
// throwaway sandbox directory (zero Workspace write or git push authority)
// and appends real timestamped output into the session's asciicast v2 replay.
func runDisposableShell(ctx context.Context, cast *terminalCastRecorder, raw json.RawMessage) (string, error) {
	return runDisposableShellInDir(ctx, cast, "", raw)
}

func runDisposableShellInDir(ctx context.Context, cast *terminalCastRecorder, sandboxDir string, raw json.RawMessage) (string, error) {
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

	if sandboxDir == "" {
		var err error
		sandboxDir, err = createDisposableSandboxDir()
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(sandboxDir)
	} else {
		info, err := os.Lstat(sandboxDir)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("disposable sandbox directory is invalid")
		}
	}
	if cast != nil {
		_ = cast.WriteOutput(time.Now(), fmt.Sprintf("\x1b[1;36m$ %s\x1b[0m\r\n", args.Command))
	}

	cmd := exec.CommandContext(runCtx, "/bin/sh", "-c", args.Command)
	if err := prepareDesktopProcess(cmd); err != nil {
		return "", err
	}
	cmd.Cancel = func() error {
		procutil.StopAssignedProcess(cmd)
		return nil
	}
	cmd.WaitDelay = 2 * time.Second
	cmd.Dir = sandboxDir
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + sandboxDir,
		"TMPDIR=" + sandboxDir,
		"HTTP_PROXY=http://127.0.0.1:3128",
		"NO_PROXY=127.0.0.1,localhost",
		"CI=1",
	}
	out := &cappedWriter{limit: desktopShellMaxBytes}
	cmd.Stdout = out
	cmd.Stderr = out
	runErr := cmd.Run()
	output := out.Bytes()
	if out.Truncated() {
		output = append(output, []byte("\n[output truncated]\n")...)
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
