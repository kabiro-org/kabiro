package browser

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

const (
	browserRecordingFile      = "kabiro-review.webm"
	browserRecordingPath      = "/tmp/" + browserRecordingFile
	browserRecordingLimit     = 96 << 20
	browserRecordingChunk     = 48 << 10
	browserRecordingMaxChunk  = 512 << 10
	recordingFPS              = 15
	recordingMaxStillFrames   = 9
	recordingFrameBytes       = 1280 * 720 * 3 / 2
	recordingMaxRawFrameBytes = 8 << 20
	recordingFinishSyncWait   = 500 * time.Millisecond
)

type desktopRecorder interface {
	Start(context.Context) error
	Stop(context.Context) error
	PositionMS() (int64, bool)
}

type diffCueRecorder interface {
	DiffCues() []RecordingCue
}

type desktopX11Recorder struct {
	mu                sync.Mutex
	display, output   string
	grabber, encoder  *exec.Cmd
	grabR, encW       *os.File
	grabStderr        *procutil.BoundedWriter
	encodeStderr      *procutil.BoundedWriter
	done              chan error
	position          atomic.Int64
	stage             atomic.Int32
	diffCues          []RecordingCue
	diffMergeWindowMS int64
}

// prepareDesktopProcess drops from UID 0 to UID/GID 1000 with Setpgid/Pdeathsig.
var prepareDesktopProcess = prepareNativeBrowserProcess

func defaultDesktopRecorder(display, outputPath string) (desktopRecorder, error) {
	state, err := activeDesktopDisplay()
	if err != nil {
		return nil, err
	}
	if display == "" {
		display = state.Display
	}
	return newDesktopX11Recorder(display, outputPath), nil
}

func newDesktopX11Recorder(display, outputPath string) *desktopX11Recorder {
	if display == "" {
		display = desktopDisplay
	}
	if outputPath == "" {
		outputPath = browserRecordingPath
	}
	r := &desktopX11Recorder{display: display, output: outputPath}
	r.position.Store(-1)
	return r
}

func (r *desktopX11Recorder) PositionMS() (int64, bool) {
	v := r.position.Load()
	return v, v >= 0
}

func (r *desktopX11Recorder) recordDiff(posMS int64, region *RecordingRegion, ratio float64) {
	r.mu.Lock()
	appendDiffCue(&r.diffCues, &r.diffMergeWindowMS, posMS, region, ratio)
	r.mu.Unlock()
}

func (r *desktopX11Recorder) DiffCues() []RecordingCue {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.diffCues) == 0 {
		return nil
	}
	copied := make([]RecordingCue, len(r.diffCues))
	copy(copied, r.diffCues)
	return copied
}

func compactRawRecording(input io.Reader, output io.Writer, frameBytes int, onPosition func(int64)) error {
	return compactRawRecordingWithDiff(input, output, frameBytes, 0, 0, onPosition, nil)
}

func compactRawRecordingWithDiff(
	input io.Reader,
	output io.Writer,
	frameBytes, width, height int,
	onPosition func(int64),
	onDiff func(int64, *RecordingRegion, float64),
) error {
	if frameBytes <= 0 || frameBytes > recordingMaxRawFrameBytes {
		return errors.New("recording raw frame size exceeds its bound")
	}
	reader := bufio.NewReaderSize(input, 256<<10)
	previous, current := make([]byte, frameBytes), make([]byte, frameBytes)
	hasPrevious, repeated := false, 0
	var frames int64
	for {
		if _, err := io.ReadFull(reader, current); err != nil {
			if err == io.EOF || (errors.Is(err, io.ErrUnexpectedEOF) && frames > 0) {
				return nil
			}
			return err
		}
		changed := !hasPrevious
		if hasPrevious {
			if width > 0 && height > 0 {
				if region, ratio := diffYUV420Frame(previous, current, width, height); region != nil {
					changed = true
					if onDiff != nil {
						onDiff(frames*1000/recordingFPS, region, ratio)
					}
				} else {
					changed = !bytes.Equal(current, previous)
				}
			} else {
				changed = !bytes.Equal(current, previous)
			}
		}
		if changed {
			previous, current, hasPrevious, repeated = current, previous, true, 0
		}
		repeated++
		if repeated > recordingMaxStillFrames {
			continue
		}
		if _, err := output.Write(previous); err != nil {
			return err
		}
		frames++
		if onPosition != nil {
			onPosition(frames * 1000 / recordingFPS)
		}
	}
}

func recordingEncoderThreads() int {
	return parseCgroupCPUThreads("/sys/fs/cgroup/cpu.max")
}

func parseCgroupCPUThreads(path string) int {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 2
	}
	fields := strings.Fields(string(raw))
	if len(fields) < 2 || fields[0] == "max" {
		return 2
	}
	quota, errQ := strconv.ParseInt(fields[0], 10, 64)
	period, errP := strconv.ParseInt(fields[1], 10, 64)
	if errQ != nil || errP != nil || quota <= 0 || period <= 0 {
		return 2
	}
	return min(max(int((quota+period-1)/period), 1), 2)
}

func desktopX11CaptureArgs(display string, cpus int) ([]string, []string) {
	threads := strconv.Itoa(min(max(cpus, 1), 2))
	return []string{
			"-nostdin", "-hide_banner", "-loglevel", "error", "-f", "x11grab", "-framerate", "15",
			"-video_size", desktopGeometry, "-draw_mouse", "1", "-i", display + ".0", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
		}, []string{
			"-hide_banner", "-loglevel", "error", "-y", "-filter_threads", threads, "-framerate", "15",
			"-f", "rawvideo", "-pix_fmt", "yuv420p", "-video_size", desktopGeometry, "-i", "pipe:0",
			"-an", "-vcodec", "libvpx", "-threads", threads, "-deadline", "realtime",
			"-cpu-used", "8", "-static-thresh", "1000", "-lag-in-frames", "0", "-crf", "30", "-b:v", "1200k",
			"-pix_fmt", "yuv420p", "-reserve_index_space", "50k", "-cues_to_front", "1", "-f", "webm", browserRecordingPath,
		}
}

func (r *desktopX11Recorder) Start(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.grabber != nil {
		return nil
	}
	grabArgs, encodeArgs := desktopX11CaptureArgs(r.display, recordingEncoderThreads())
	encodeArgs[len(encodeArgs)-1] = r.output
	grab := exec.CommandContext(ctx, "/usr/bin/ffmpeg", grabArgs...)
	if err := prepareDesktopProcess(grab); err != nil {
		return err
	}
	encode := exec.CommandContext(ctx, "/usr/bin/ffmpeg", encodeArgs...)
	if err := prepareDesktopProcess(encode); err != nil {
		return err
	}
	grab.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "DISPLAY=" + r.display}
	encode.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp"}
	grabR, grabW, err := os.Pipe()
	if err != nil {
		return err
	}
	encR, encW, err := os.Pipe()
	if err != nil {
		_ = errors.Join(grabR.Close(), grabW.Close())
		return err
	}
	grabStderr, encodeStderr := procutil.NewBoundedBuffer(4<<10), procutil.NewBoundedBuffer(4<<10)
	grab.Stdout, grab.Stderr, grab.WaitDelay = grabW, grabStderr, 3*time.Second
	encode.Stdin, encode.Stdout, encode.Stderr, encode.WaitDelay = encR, io.Discard, encodeStderr, 3*time.Second
	if err := encode.Start(); err != nil {
		_ = errors.Join(grabR.Close(), grabW.Close(), encR.Close(), encW.Close())
		return err
	}
	_ = encR.Close()
	if err := grab.Start(); err != nil {
		_ = errors.Join(grabR.Close(), grabW.Close(), encW.Close())
		procutil.StopAssignedProcess(encode)
		_ = encode.Wait()
		return err
	}
	_ = grabW.Close()
	r.position.Store(0)
	r.stage.Store(1)
	done := make(chan error, 1)
	r.grabber, r.encoder, r.grabR, r.encW = grab, encode, grabR, encW
	r.grabStderr, r.encodeStderr, r.done = grabStderr, encodeStderr, done
	compactDone := make(chan error, 1)
	go func() {
		compactErr := compactRawRecordingWithDiff(
			grabR, encW, recordingFrameBytes, recordingDesktopWidth, recordingDesktopHeight,
			r.position.Store, r.recordDiff,
		)
		_ = grabR.Close()
		_ = encW.Close()
		if compactErr != nil && encode.Process != nil {
			_ = encode.Process.Kill()
		}
		compactDone <- compactErr
	}()
	go func() {
		compactErr := <-compactDone
		r.stage.Store(2)
		_ = grab.Wait()
		r.stage.Store(3)
		encodeErr := encode.Wait()
		r.stage.Store(4)
		if encodeErr == nil {
			encodeErr = compactErr
		}
		if encodeErr != nil {
			var parts []string
			for _, p := range [2][2]string{{"grab", string(grabStderr.Bytes())}, {"encode", string(encodeStderr.Bytes())}} {
				if t := strings.TrimSpace(p[1]); t != "" {
					parts = append(parts, p[0]+": "+t)
				}
			}
			if len(parts) > 0 {
				encodeErr = fmt.Errorf("%w (%s)", encodeErr, strings.Join(parts, "; "))
			}
		}
		done <- encodeErr
	}()
	return nil
}

func forceStopRecorder(grab, encode *exec.Cmd, grabR, encW *os.File, done <-chan error, timeout time.Duration) (error, bool) {
	for _, cmd := range []*exec.Cmd{grab, encode} {
		if cmd != nil && cmd.Process != nil {
			procutil.StopAssignedProcess(cmd)
			_ = cmd.Process.Kill()
		}
	}
	if grabR != nil {
		_ = grabR.Close()
	}
	if encW != nil {
		_ = encW.Close()
	}
	t := time.NewTimer(timeout)
	defer t.Stop()
	select {
	case err := <-done:
		return err, true
	case <-t.C:
		return nil, false
	}
}

func (r *desktopX11Recorder) Stop(ctx context.Context) error {
	r.mu.Lock()
	grab, encode, grabR, encW, done := r.grabber, r.encoder, r.grabR, r.encW, r.done
	grabStderr, encodeStderr := r.grabStderr, r.encodeStderr
	r.grabber, r.encoder, r.grabR, r.encW, r.done = nil, nil, nil, nil, nil
	r.grabStderr, r.encodeStderr = nil, nil
	r.mu.Unlock()
	if grab == nil {
		return nil
	}
	wait := func(d time.Duration) (bool, error) {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case err := <-done:
			return true, err
		case <-ctx.Done():
			if err, ok := forceStopRecorder(grab, encode, grabR, encW, done, 3*time.Second); ok && err != nil && ctx.Err() == nil {
				return true, err
			}
			return true, ctx.Err()
		case <-t.C:
			return false, nil
		}
	}
	if grab.Process != nil {
		_ = grab.Process.Signal(syscall.SIGINT)
	}
	if finished, err := wait(2 * time.Second); finished {
		return err
	}
	if grab.Process != nil {
		procutil.TerminateAssignedProcess(grab)
		_ = grab.Process.Signal(syscall.SIGTERM)
	}
	if finished, err := wait(3 * time.Second); finished {
		return err
	}
	if grab.Process != nil {
		procutil.StopAssignedProcess(grab)
		_ = grab.Process.Kill()
	}
	if finished, err := wait(20 * time.Second); finished {
		return err
	}
	if err, ok := forceStopRecorder(grab, encode, grabR, encW, done, 8*time.Second); !ok {
		gErr, eErr := "", ""
		if grabStderr != nil {
			gErr = strings.TrimSpace(string(grabStderr.Bytes()))
		}
		if encodeStderr != nil {
			eErr = strings.TrimSpace(string(encodeStderr.Bytes()))
		}
		return fmt.Errorf("recording encoder did not exit after kill (stage=%d pos=%dms grab=%q encode=%q)", r.stage.Load(), r.position.Load(), gErr, eErr)
	} else if err != nil {
		return fmt.Errorf("recording stop timed out: %w", err)
	}
	return errors.New("recording stop timed out")
}

func createDisposableSandboxDir() (string, error) {
	dir, err := os.MkdirTemp("", "kabiro-qa-sandbox-")
	if err != nil || os.Chmod(dir, 0700) != nil || (os.Geteuid() == 0 && os.Chown(dir, 1000, 1000) != nil) {
		if dir != "" {
			_ = os.RemoveAll(dir)
		}
		return "", errors.New("disposable sandbox directory setup failed")
	}
	return dir, nil
}

func runDisposableShellInDir(ctx context.Context, sandboxDir string, raw json.RawMessage) (string, error) {
	var args struct {
		Command, Cwd string
		TimeoutMs    int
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
		if sandboxDir, err = createDisposableSandboxDir(); err != nil {
			return "", err
		}
		defer os.RemoveAll(sandboxDir)
	} else if info, err := os.Lstat(sandboxDir); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("disposable sandbox directory is invalid")
	}
	cmd := exec.CommandContext(runCtx, "/bin/sh", "-c", args.Command)
	if err := prepareDesktopProcess(cmd); err != nil {
		return "", err
	}
	cmd.Cancel = func() error { procutil.StopAssignedProcess(cmd); return nil }
	cmd.WaitDelay, cmd.Dir = 2*time.Second, sandboxDir
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + sandboxDir, "TMPDIR=" + sandboxDir,
		"HTTP_PROXY=http://127.0.0.1:3128", "NO_PROXY=127.0.0.1,localhost", "CI=1",
	}
	out := procutil.NewBoundedBuffer(desktopShellMaxBytes)
	cmd.Stdout, cmd.Stderr = out, out
	runErr := cmd.Run()
	output := out.Bytes()
	if out.Truncated() {
		output = append(output, []byte("\n[output truncated]\n")...)
	}
	exitCode := 0
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) {
		exitCode = exitErr.ExitCode()
	} else if runErr != nil {
		exitCode = 1
	}
	payload, _ := json.Marshal(map[string]any{"exitCode": exitCode, "output": string(output)})
	return string(payload), nil
}

type browserRecordingFinalization struct {
	done chan struct{}
	data string
	err  error
}

func (worker *nativeBrowserWorker) recordingDirectory() string {
	if worker.recordingDir != "" {
		return worker.recordingDir
	}
	return "/tmp"
}

func statRecording(path string) (int64, error) {
	if info, err := os.Stat(path); err == nil && info.Size() > 0 && info.Size() <= browserRecordingLimit {
		return info.Size(), nil
	}
	return 0, errors.New("recording file exceeds its bound or is unavailable")
}

func (worker *nativeBrowserWorker) recordBrowser(scope RuntimeRequest, action string) (string, error) {
	if worker.ctx.Err() != nil {
		return "", errors.New("recording browser authority ended")
	}
	if action == "browser-recording-finish" {
		worker.stateMu.Lock()
		finish := worker.recordingFinish
		if finish == nil {
			finish = &browserRecordingFinalization{done: make(chan struct{})}
			worker.recordingFinish = finish
			go func() {
				finish.data, finish.err = worker.runRecordingOperation(scope, action)
				close(finish.done)
			}()
		}
		worker.stateMu.Unlock()
		wait := worker.recordingFinishWait
		if wait <= 0 {
			wait = recordingFinishSyncWait
		}
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-finish.done:
			return finish.data, finish.err
		case <-worker.ctx.Done():
			return "", errors.New("recording browser authority ended")
		case <-timer.C:
			return `{"state":"pending"}`, nil
		}
	}
	if action == "browser-recording-chunk" {
		return worker.readRecordingChunk(scope)
	}
	return worker.runRecordingOperation(scope, action)
}

func (worker *nativeBrowserWorker) readRecordingChunk(scope RuntimeRequest) (string, error) {
	var args struct{ Offset, Length int64 }
	if json.Unmarshal(scope.Call.Arguments, &args) != nil || args.Length < 0 || args.Length > browserRecordingMaxChunk {
		return "", errors.New("invalid recording chunk")
	}
	chunkSize := int64(browserRecordingChunk)
	if args.Length > 0 {
		chunkSize = args.Length
	}
	worker.recordingMu.RLock()
	if worker.closed || worker.ctx.Err() != nil || worker.recordingFile == nil || worker.recordingBytes == 0 ||
		args.Offset < 0 || args.Offset >= worker.recordingBytes {
		worker.recordingMu.RUnlock()
		return "", errors.New("invalid recording chunk")
	}
	buf := make([]byte, min(chunkSize, worker.recordingBytes-args.Offset))
	n, err := worker.recordingFile.ReadAt(buf, args.Offset)
	worker.recordingMu.RUnlock()
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	data, _ := json.Marshal(map[string]any{"offset": args.Offset, "data": base64.StdEncoding.EncodeToString(buf[:n])})
	return string(data), nil
}

func (worker *nativeBrowserWorker) runRecordingOperation(scope RuntimeRequest, action string) (string, error) {
	if action == "browser-recording-chunk" {
		return worker.readRecordingChunk(scope)
	}
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if worker.closed || worker.ctx.Err() != nil || worker.process == nil || worker.pageID == 0 {
		return "", errors.New("recording browser authority ended")
	}
	recordingPath := filepath.Join(worker.recordingDirectory(), browserRecordingFile)
	switch action {
	case "browser-recording-start":
		if worker.recordingStarted.IsZero() {
			if worker.newRecorder == nil {
				return "", errors.New("virtual desktop recorder is unavailable")
			}
			recorder, err := worker.newRecorder("", recordingPath)
			if err == nil {
				err = recorder.Start(worker.ctx)
			}
			if err != nil {
				return "", err
			}
			worker.desktopRecorder, worker.recordingStarted = recorder, time.Now()
		}
		data, _ := json.Marshal(map[string]any{"startedAt": worker.recordingStarted})
		return string(data), nil
	case "browser-recording-finish":
		if worker.recordingStarted.IsZero() {
			return "", errors.New("recording was not started")
		}
		if worker.recordingEnded.IsZero() {
			if worker.desktopRecorder == nil {
				return "", errors.New("recording stop failed")
			}
			if err := worker.desktopRecorder.Stop(worker.ctx); err != nil {
				return "", fmt.Errorf("recording stop failed: %w", err)
			}
			if pos, ok := worker.desktopRecorder.PositionMS(); ok {
				worker.recordingPosMS = &pos
			}
			if dr, ok := worker.desktopRecorder.(diffCueRecorder); ok {
				worker.recordingDiffCues = dr.DiffCues()
			}
			worker.desktopRecorder, worker.recordingEnded = nil, time.Now()
		}
		size, err := statRecording(recordingPath)
		if err != nil {
			return "", err
		}
		maxDurationMS := int64((worker.recordingEnded.Sub(worker.recordingStarted).Seconds()*2 + 2) * 1000)
		if worker.recordingPosMS == nil || *worker.recordingPosMS <= 0 || *worker.recordingPosMS > maxDurationMS {
			return "", errors.New("recording presentation timeline unavailable")
		}
		worker.recordingMu.Lock()
		if worker.recordingFile == nil {
			file, openErr := os.Open(recordingPath)
			if openErr != nil {
				worker.recordingMu.Unlock()
				return "", openErr
			}
			worker.recordingFile = file
		}
		worker.recordingBytes = size
		worker.recordingMu.Unlock()
		durationMs := *worker.recordingPosMS
		manifest := map[string]any{"bytes": size, "durationMs": durationMs, "note": "Unchanged frames shortened."}
		if cues := mergeRecordingCues(worker.recordingCues, worker.recordingDiffCues, durationMs); len(cues) > 0 {
			manifest["cues"] = cues
		}
		data, _ := json.Marshal(manifest)
		return string(data), nil
	}
	return "", errors.New("unsupported recording operation")
}
