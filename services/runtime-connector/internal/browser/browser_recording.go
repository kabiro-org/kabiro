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
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	browserRecordingFile        = "kabiro-review.webm"
	browserRecordingPath        = "/tmp/" + browserRecordingFile
	browserRecordingIndexedFile = "kabiro-review-indexed.webm"
	browserRecordingPosFile     = "kabiro-recording-position.txt"
	browserRecordingProgFile    = "kabiro-recording-progress.txt"
	browserRecordingLimit       = 96 << 20
	browserRecordingChunk       = 48 << 10
)

var recordingProgressOutTimePattern = regexp.MustCompile(`(?m)^out_time_us=(\d+)`)

func (runtime *browserRuntime) recordingDirectory() string {
	if runtime.recordingDir != "" {
		return runtime.recordingDir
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

// Upstream queues copies of its last frame for an unchanged interval at Stop.
// Keep draining while the actual encoder advances, but retain the short
// no-progress bound and the same revocable runtime context.
func stopBrowserRecording(runtime *browserRuntime, stallLimit time.Duration) (json.RawMessage, error) {
	ctx, cancel := context.WithCancel(runtime.ctx)
	defer cancel()
	type reply struct {
		data json.RawMessage
		err  error
	}
	done := make(chan reply, 1)
	go func() {
		data, err := runtime.rpc(ctx, "tools/call", map[string]any{
			"name": "screencast_stop", "arguments": map[string]any{"pageId": runtime.pageID},
		})
		done <- reply{data, err}
	}()
	lastProgress := time.Now()
	lastPosition := int64(-1)
	recordingDir := runtime.recordingDirectory()
	ticker := time.NewTicker(min(time.Second, stallLimit/3))
	defer ticker.Stop()
	for {
		select {
		case result := <-done:
			return result.data, result.err
		case <-ctx.Done():
			cancel()
			<-done
			return nil, errors.New("recording browser authority ended")
		case <-ticker.C:
			position := readBrowserRecordingPosition(recordingDir, true)
			if position != nil && *position > lastPosition {
				lastPosition = *position
				lastProgress = time.Now()
			}
			if time.Since(lastProgress) >= stallLimit {
				cancel()
				<-done
				return nil, errors.New("recording encoder stopped making progress")
			}
		}
	}
}

// Presentation positions exclude idle frames and encoder delay; output progress
// is only a liveness signal while draining, never a scenario/feedback position.
func readBrowserRecordingPosition(dir string, encoder bool) *int64 {
	if !encoder {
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
	file, err := os.Open(filepath.Join(dir, browserRecordingProgFile))
	if err != nil {
		return nil
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() <= 0 {
		return nil
	}
	size := info.Size()
	length := min(size, int64(4096))
	buf := make([]byte, length)
	n, err := file.ReadAt(buf, size-length)
	if (err != nil && !errors.Is(err, io.EOF)) || n <= 0 {
		return nil
	}
	matches := recordingProgressOutTimePattern.FindAllSubmatch(buf[:n], -1)
	if len(matches) == 0 {
		return nil
	}
	micros, err := strconv.ParseInt(string(matches[len(matches)-1][1]), 10, 64)
	if err != nil || micros < 0 {
		return nil
	}
	ms := micros / 1000
	return &ms
}

// Recording is internal to Kabiro, never an agent-selected file/tool. Calls
// retain the browser's exact owner, lease, serialization and Stop boundary.
func recordBrowser(runtime *browserRuntime, scope browserRuntimeRequest, action string, command browserRecordingCommand) (string, error) {
	if !sameBrowserScope(runtime.scope, scope) {
		return "", errors.New("recording browser is unavailable")
	}
	// Recording requests are calls, not newer heartbeat authority.
	if err := runtime.renewAuthority(scope, false); err != nil {
		return "", err
	}
	if action == "browser-recording-finish" {
		// Upstream encodes the final unchanged interval only when stopped.
		// Start that one RPC once; short status requests must not replay it or
		// prevent ordinary authority renewal while the encoder drains.
		runtime.recordingMu.Lock()
		finish := runtime.recordingFinish
		if finish == nil {
			finish = &browserRecordingFinalization{done: make(chan struct{})}
			runtime.recordingFinish = finish
			go func() {
				finish.data, finish.err = runBrowserRecordingOperation(runtime, scope, action, command)
				close(finish.done)
			}()
		}
		runtime.recordingMu.Unlock()
		select {
		case <-finish.done:
			return finish.data, finish.err
		default:
			return `{"state":"pending"}`, nil
		}
	}
	return runBrowserRecordingOperation(runtime, scope, action, command)
}

func runBrowserRecordingOperation(runtime *browserRuntime, scope browserRuntimeRequest, action string, command browserRecordingCommand) (string, error) {
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if runtime.closed || runtime.ctx.Err() != nil || runtime.command == nil || runtime.pageID == 0 {
		return "", errors.New("recording browser authority ended")
	}
	bounded, cancel := context.WithTimeout(runtime.ctx, 15*time.Second)
	defer cancel()
	recordingDir := runtime.recordingDirectory()
	recordingPath := filepath.Join(recordingDir, browserRecordingFile)
	indexedPath := filepath.Join(recordingDir, browserRecordingIndexedFile)
	tool := func(name string, args map[string]any) error {
		args["pageId"] = runtime.pageID
		var raw json.RawMessage
		var err error
		if name == "screencast_stop" {
			raw, err = stopBrowserRecording(runtime, 15*time.Second)
		} else {
			raw, err = runtime.rpc(bounded, "tools/call", map[string]any{"name": name, "arguments": args})
		}
		if err != nil {
			// A lost RPC invalidates protocol synchronization, not just video.
			runtime.cancel()
			return err
		}
		var result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		}
		if json.Unmarshal(raw, &result) != nil || result.IsError {
			return errors.New("recording encoder outcome unavailable")
		}
		for _, part := range result.Content {
			if strings.Contains(part.Text, "Error:") {
				return errors.New("recording encoder did not confirm capture")
			}
		}
		return nil
	}
	switch action {
	case "browser-recording-start":
		if runtime.recordingStarted.IsZero() {
			if desktopDisplayActive() {
				recorder := newDesktopX11Recorder(desktopDisplay, recordingPath)
				if err := recorder.Start(runtime.ctx); err != nil {
					return "", err
				}
				runtime.desktopRecorder = recorder
			} else if err := tool("screencast_start", map[string]any{"filePath": recordingPath}); err != nil {
				return "", err
			}
			runtime.recordingStarted = time.Now()
		}
		data, _ := json.Marshal(map[string]any{"startedAt": runtime.recordingStarted})
		return string(data), nil
	case "browser-recording-finish":
		if runtime.recordingStarted.IsZero() {
			return "", errors.New("recording was not started")
		}
		if runtime.recordingEnded.IsZero() {
			if runtime.desktopRecorder != nil {
				if err := runtime.desktopRecorder.Stop(runtime.ctx); err != nil {
					return "", err
				}
			} else if err := tool("screencast_stop", map[string]any{}); err != nil {
				return "", err
			}
			runtime.recordingEnded = time.Now()
		}
		// Indexing and file probes keep their original short I/O deadline.
		indexContext, endIndex := context.WithTimeout(runtime.ctx, 15*time.Second)
		defer endIndex()
		bounded = indexContext
		rawInfo, rawErr := os.Stat(recordingPath)
		if rawErr != nil || rawInfo.Size() <= 0 || rawInfo.Size() > browserRecordingLimit {
			return "", errors.New("recording file exceeds its bound or is unavailable")
		}
		// Upstream streams WebM through a pipe. Finalize a seekable index by
		// remuxing, without re-encoding or repeating any browser action.
		if !runtime.recordingIndexed {
			if _, err := command(bounded, "/usr/bin/ffmpeg",
				"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", recordingPath,
				"-map", "0:v:0", "-c:v", "copy", "-an", indexedPath); err != nil {
				return "", errors.New("recording index publication unavailable")
			}
			if err := os.Rename(indexedPath, recordingPath); err != nil {
				return "", errors.New("recording index publication unavailable")
			}
			runtime.recordingIndexed = true
		}
		info, err := os.Stat(recordingPath)
		if err != nil || info.Size() <= 0 || info.Size() > browserRecordingLimit {
			return "", errors.New("recording file exceeds its bound or is unavailable")
		}
		size := info.Size()
		runtime.recordingBytes = size
		duration, probeErr := command(bounded, "/usr/bin/ffprobe", "-v", "error",
			"-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", recordingPath)
		seconds, parsedDuration := strconv.ParseFloat(strings.TrimSpace(string(duration)), 64)
		if probeErr != nil || parsedDuration != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 ||
			seconds > runtime.recordingEnded.Sub(runtime.recordingStarted).Seconds()*2+2 {
			return "", errors.New("recording duration/index unavailable")
		}
		position := readBrowserRecordingPosition(recordingDir, false)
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
			args.Offset%browserRecordingChunk != 0 || args.Offset >= runtime.recordingBytes ||
			runtime.recordingEnded.IsZero() || runtime.recordingBytes == 0 {
			return "", errors.New("invalid recording chunk")
		}
		file, err := os.Open(recordingPath)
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
