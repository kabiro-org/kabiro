package browser

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	browserRecordingFile        = "kabiro-review.webm"
	browserRecordingPath        = "/tmp/" + browserRecordingFile
	browserRecordingIndexedFile = "kabiro-review-indexed.webm"
	browserRecordingPosFile     = "kabiro-recording-position.txt"
	browserRecordingLimit       = 96 << 20
	browserRecordingChunk       = 48 << 10
)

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

func (worker *nativeBrowserWorker) recordingDirectory() string {
	if worker.recordingDir != "" {
		return worker.recordingDir
	}
	return "/tmp"
}

type browserRecordingFinalization struct {
	done chan struct{}
	data string
	err  error
}

// Recording media tools (ffmpeg/ffprobe) operate on fixed paths inside the
// isolated Browser. This function is process I/O, not an Actor lifecycle or
// runtime provider.
type browserRecordingCommand func(context.Context, string, ...string) ([]byte, error)

// Presentation positions exclude idle frames and encoder delay.
func readBrowserRecordingPosition(dir string) *int64 {
	file, err := os.Open(filepath.Join(dir, browserRecordingPosFile))
	if err != nil {
		return nil
	}
	defer file.Close()
	var buf [32]byte
	n, err := file.Read(buf[:])
	if err != nil && !errors.Is(err, io.EOF) {
		return nil
	}
	value, err := strconv.ParseInt(strings.TrimSpace(string(buf[:n])), 10, 64)
	if err != nil || value < 0 {
		return nil
	}
	return &value
}

// Recording is internal to Kabiro, never an agent-selected file/tool. Calls
// retain the browser's exact owner, lease, serialization and Stop boundary.
func (worker *nativeBrowserWorker) recordBrowser(scope RuntimeRequest, action string) (string, error) {
	if !sameBrowserScope(worker.scope, scope) {
		return "", errors.New("recording browser is unavailable")
	}
	// Recording requests are calls, not newer heartbeat authority.
	if err := worker.renewAuthority(scope, false); err != nil {
		return "", err
	}
	if action == "browser-recording-finish" {
		// Start finalization once; short status polls must not replay it or
		// prevent ordinary authority renewal while the encoder drains.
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
		select {
		case <-finish.done:
			return finish.data, finish.err
		default:
			return `{"state":"pending"}`, nil
		}
	}
	return worker.runRecordingOperation(scope, action)
}

func (worker *nativeBrowserWorker) runRecordingOperation(scope RuntimeRequest, action string) (string, error) {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if worker.closed || worker.ctx.Err() != nil || worker.process == nil || worker.pageID == 0 {
		return "", errors.New("recording browser authority ended")
	}
	recordingDir := worker.recordingDirectory()
	recordingPath := filepath.Join(recordingDir, browserRecordingFile)
	indexedPath := filepath.Join(recordingDir, browserRecordingIndexedFile)
	switch action {
	case "browser-recording-start":
		if worker.recordingStarted.IsZero() {
			if worker.newRecorder == nil {
				return "", errors.New("virtual desktop recorder is unavailable")
			}
			recorder, err := worker.newRecorder("", recordingPath)
			if err != nil {
				return "", err
			}
			if err := recorder.Start(worker.ctx); err != nil {
				return "", err
			}
			worker.desktopRecorder = recorder
			worker.recordingStarted = time.Now()
		}
		data, _ := json.Marshal(map[string]any{"startedAt": worker.recordingStarted})
		return string(data), nil
	case "browser-recording-finish":
		if worker.recordingStarted.IsZero() {
			return "", errors.New("recording was not started")
		}
		if worker.recordingEnded.IsZero() {
			if worker.desktopRecorder == nil {
				return "", errors.New("recording was not started")
			}
			if err := worker.desktopRecorder.Stop(worker.ctx); err != nil {
				return "", err
			}
			worker.desktopRecorder = nil
			worker.recordingEnded = time.Now()
		}
		bounded, cancel := context.WithTimeout(worker.ctx, 15*time.Second)
		defer cancel()
		rawInfo, rawErr := os.Stat(recordingPath)
		if rawErr != nil || rawInfo.Size() <= 0 || rawInfo.Size() > browserRecordingLimit {
			return "", errors.New("recording file exceeds its bound or is unavailable")
		}
		// Finalize a seekable index by remuxing without re-encoding.
		// Serve indexedPath directly rather than renaming over UID 1000's raw file
		// in sticky /tmp (which fails with EPERM when CAP_FOWNER is dropped).
		if !worker.recordingIndexed {
			if _, err := worker.command(bounded, "/usr/bin/ffmpeg",
				"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", recordingPath,
				"-map", "0:v:0", "-c:v", "copy", "-an", indexedPath); err != nil {
				return "", errors.New("recording index publication unavailable")
			}
			worker.recordingIndexed = true
		}
		info, err := os.Stat(indexedPath)
		if err != nil || info.Size() <= 0 || info.Size() > browserRecordingLimit {
			return "", errors.New("recording file exceeds its bound or is unavailable")
		}
		size := info.Size()
		worker.recordingBytes = size
		duration, probeErr := worker.command(bounded, "/usr/bin/ffprobe", "-v", "error",
			"-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", indexedPath)
		seconds, parsedDuration := strconv.ParseFloat(strings.TrimSpace(string(duration)), 64)
		if probeErr != nil || parsedDuration != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 ||
			seconds > worker.recordingEnded.Sub(worker.recordingStarted).Seconds()*2+2 {
			return "", errors.New("recording duration/index unavailable")
		}
		position := readBrowserRecordingPosition(recordingDir)
		if position == nil || math.Abs(seconds*1000-float64(*position)) > 100 {
			return "", errors.New("recording presentation timeline unavailable")
		}
		data, _ := json.Marshal(map[string]any{
			"bytes": size, "durationMs": int64(seconds * 1000), "note": "Unchanged frames shortened.",
		})
		return string(data), nil
	case "browser-recording-chunk":
		var args struct {
			Offset int64 `json:"offset"`
		}
		if json.Unmarshal(scope.Call.Arguments, &args) != nil || args.Offset < 0 ||
			args.Offset%browserRecordingChunk != 0 || args.Offset >= worker.recordingBytes ||
			worker.recordingEnded.IsZero() || worker.recordingBytes == 0 {
			return "", errors.New("invalid recording chunk")
		}
		file, err := os.Open(indexedPath)
		if err != nil {
			return "", err
		}
		defer file.Close()
		buf := make([]byte, browserRecordingChunk)
		n, err := file.ReadAt(buf, args.Offset)
		if err != nil && !errors.Is(err, io.EOF) {
			return "", err
		}
		data, _ := json.Marshal(map[string]any{
			"offset": args.Offset,
			"data":   base64.StdEncoding.EncodeToString(buf[:n]),
		})
		return string(data), nil
	}
	return "", errors.New("unsupported recording operation")
}
