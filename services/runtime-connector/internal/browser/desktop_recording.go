package browser

import (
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

type desktopRecorder interface {
	Start(context.Context) error
	Stop(context.Context) error
}

// desktopX11Recorder captures the full Xvnc desktop (:99, with visible cursor)
// as PNG frames piped directly into /usr/local/bin/kabiro-recording-encoder so
// idle-frame compaction and scenario presentation timestamps stay exact.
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
	if err := prepareDesktopProcess(grab); err != nil {
		return err
	}
	encode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder", encodeArgs...)
	if err := prepareDesktopProcess(encode); err != nil {
		return err
	}
	grab.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + r.display}
	encode.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp"}

	pr, pw, err := os.Pipe()
	if err != nil {
		return err
	}
	grabStderr := procutil.NewBoundedBuffer(4 << 10)
	encodeStderr := procutil.NewBoundedBuffer(4 << 10)
	grab.Stdout = pw
	grab.Stderr = grabStderr
	grab.WaitDelay = 3 * time.Second
	encode.Stdin = pr
	encode.Stdout = io.Discard
	encode.Stderr = encodeStderr
	encode.WaitDelay = 3 * time.Second

	if err := encode.Start(); err != nil {
		_ = pr.Close()
		_ = pw.Close()
		return err
	}
	_ = pr.Close()
	if err := grab.Start(); err != nil {
		_ = pw.Close()
		procutil.StopAssignedProcess(encode)
		_ = encode.Wait()
		return err
	}
	_ = pw.Close()
	r.grabber = grab
	r.encoder = encode
	r.done = make(chan error, 1)
	go func() {
		_ = grab.Wait()
		encodeErr := encode.Wait()
		if encodeErr != nil {
			parts := make([]string, 0, 2)
			if text := strings.TrimSpace(string(grabStderr.Bytes())); text != "" {
				parts = append(parts, "grab: "+text)
			}
			if text := strings.TrimSpace(string(encodeStderr.Bytes())); text != "" {
				parts = append(parts, "encode: "+text)
			}
			if len(parts) > 0 {
				encodeErr = fmt.Errorf("%w (%s)", encodeErr, strings.Join(parts, "; "))
			}
		}
		r.done <- encodeErr
	}()
	return nil
}

func forceStopDesktopProcess(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	procutil.StopAssignedProcess(cmd)
	_ = cmd.Process.Kill()
}

func forceStopRecorder(grab, encode *exec.Cmd, done <-chan error, timeout time.Duration) (error, bool) {
	forceStopDesktopProcess(grab)
	forceStopDesktopProcess(encode)
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-done:
		return err, true
	case <-timer.C:
		return nil, false
	}
}

func (r *desktopX11Recorder) Stop(ctx context.Context) error {
	r.mu.Lock()
	grab, encode, done := r.grabber, r.encoder, r.done
	r.grabber, r.encoder, r.done = nil, nil, nil
	r.mu.Unlock()
	if grab == nil {
		return nil
	}
	if grab.Process != nil {
		_ = grab.Process.Signal(syscall.SIGINT)
	}
	onCancel := func() error {
		if waitErr, ok := forceStopRecorder(grab, encode, done, 3*time.Second); ok && waitErr != nil && ctx.Err() == nil {
			return waitErr
		}
		return ctx.Err()
	}
	// If ffmpeg x11grab does not stop on SIGINT within 2s, escalate to SIGTERM
	// so the encoder sees EOF promptly and still flushes a valid WebM trailer.
	sigintTimer := time.NewTimer(2 * time.Second)
	select {
	case err := <-done:
		sigintTimer.Stop()
		return err
	case <-sigintTimer.C:
		if grab.Process != nil {
			procutil.TerminateAssignedProcess(grab)
			_ = grab.Process.Signal(syscall.SIGTERM)
		}
	case <-ctx.Done():
		sigintTimer.Stop()
		return onCancel()
	}
	sigtermTimer := time.NewTimer(18 * time.Second)
	defer sigtermTimer.Stop()
	select {
	case err := <-done:
		return err
	case <-sigtermTimer.C:
		err, ok := forceStopRecorder(grab, encode, done, 4*time.Second)
		if !ok {
			return errors.New("recording encoder did not exit after kill")
		}
		if err != nil {
			return fmt.Errorf("recording stop timed out: %w", err)
		}
		return errors.New("recording stop timed out")
	case <-ctx.Done():
		return onCancel()
	}
}

// prepareDesktopProcess defaults to prepareNativeBrowserProcess so every
// desktop subprocess drops from UID 0 to UID/GID 1000 with Setpgid/Pdeathsig.
// Overridden only by unit tests running on non-root / non-Linux hosts.
var prepareDesktopProcess = prepareNativeBrowserProcess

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

// runDisposableShellInDir executes a verification command inside an isolated
// throwaway sandbox directory (zero Workspace write or git push authority).
func runDisposableShellInDir(ctx context.Context, sandboxDir string, raw json.RawMessage) (string, error) {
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
	out := procutil.NewBoundedBuffer(desktopShellMaxBytes)
	cmd.Stdout = out
	cmd.Stderr = out
	runErr := cmd.Run()
	output := out.Bytes()
	if out.Truncated() {
		output = append(output, []byte("\n[output truncated]\n")...)
	}
	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
	}
	payload, _ := json.Marshal(map[string]any{
		"exitCode": exitCode,
		"output":   string(output),
	})
	return string(payload), nil
}
