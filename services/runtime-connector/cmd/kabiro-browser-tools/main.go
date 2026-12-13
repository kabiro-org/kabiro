package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/procutil"
)

const (
	modeNativeBrowser    = "native-browser"
	modeBrowserWorker    = "browser-worker"
	modeRecordingEncoder = "recording-encoder"
)

func resolveMode(argv []string) (string, []string, bool) {
	if len(argv) == 0 {
		return "", nil, false
	}
	switch filepath.Base(argv[0]) {
	case "kabiro-native-browser":
		return modeNativeBrowser, argv[1:], true
	case "kabiro-browser-worker":
		return modeBrowserWorker, argv[1:], true
	case "kabiro-recording-encoder":
		return modeRecordingEncoder, argv[1:], true
	}
	if len(argv) < 2 {
		return "", nil, false
	}
	switch argv[1] {
	case modeNativeBrowser, modeBrowserWorker, modeRecordingEncoder:
		return argv[1], argv[2:], true
	default:
		return "", nil, false
	}
}

func main() {
	mode, args, ok := resolveMode(os.Args)
	if !ok {
		fmt.Fprintln(os.Stderr, "usage: kabiro-browser-tools <native-browser|browser-worker|recording-encoder> [args...]")
		os.Exit(1)
	}
	var code int
	switch mode {
	case modeNativeBrowser:
		code = runNativeBrowser(args)
	case modeBrowserWorker:
		code = runBrowserWorker(args)
	case modeRecordingEncoder:
		code = runRecordingEncoder(args)
	default:
		code = 1
	}
	if code != 0 {
		os.Exit(code)
	}
}

func runNativeBrowser(args []string) int {
	if len(args) != 0 {
		fmt.Fprintln(os.Stderr, "native Browser accepts only its fixed Kabiro bootstrap")
		return 1
	}
	if procutil.ProtectProcess() != nil {
		fmt.Fprintln(os.Stderr, "native Browser control process could not be protected")
		return 1
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	if err := browser.RunNativeBrowserGateway(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func runBrowserWorker(args []string) int {
	preview := len(args) == 1 && args[0] == "--preview"
	if len(args) != 0 && !preview {
		fmt.Fprintln(os.Stderr, "browser worker accepts no command arguments")
		return 1
	}
	if err := procutil.ProtectProcess(); err != nil {
		fmt.Fprintln(os.Stderr, "protect browser worker process failed")
		return 1
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	run := browser.RunBrowserWorker
	if preview {
		run = browser.RunPreviewDesktopWorker
	}
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

// Keep the pinned encoder unchanged. This fixed adapter sizes worker threads
// dynamically from available container CPUs and measures the actual child
// process. Measurements live only in the ephemeral browser filesystem.
func runRecordingEncoder(rawArgs []string) int {
	args, recording := recordingArguments(rawArgs, runtime.NumCPU())
	command := exec.Command("/usr/bin/ffmpeg", args...)
	command.Env = []string{"PATH=/usr/bin:/bin", "HOME=/tmp"}
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	started := time.Now()
	var err error
	if recording {
		var inputErr error
		input, pipeErr := command.StdinPipe()
		if pipeErr != nil || publishPosition(0) != nil {
			return 1
		}
		if err = command.Start(); err == nil {
			drained := make(chan error, 1)
			go func() {
				failure := compactRecording(os.Stdin, input, publishPosition)
				_ = input.Close()
				if failure != nil {
					_ = command.Process.Kill()
				}
				drained <- failure
			}()
			err = command.Wait()
			// A failed child may end before consuming input. Do not wait on a
			// blocked upstream pipe after FFmpeg has already exited.
			if err == nil {
				inputErr = <-drained
			}
		}
		if inputErr != nil {
			err = inputErr
		}
	} else {
		command.Stdin = os.Stdin
		err = command.Run()
	}
	status := 1
	if command.ProcessState != nil {
		status = command.ProcessState.ExitCode()
		if len(rawArgs) > 0 {
			peak := int64(0)
			if usage, ok := command.ProcessState.SysUsage().(*syscall.Rusage); ok {
				peak = usage.Maxrss
				if runtime.GOOS == "linux" {
					peak *= 1024
				}
			}
			data, _ := json.Marshal(map[string]any{
				"encoderUserMicros":   command.ProcessState.UserTime().Microseconds(),
				"encoderSystemMicros": command.ProcessState.SystemTime().Microseconds(),
				"encoderPeakRSSBytes": peak, "encoderWallMs": time.Since(started).Milliseconds(),
				"encoderExitCode": status,
			})
			_ = os.WriteFile("/tmp/kabiro-recording-usage.json", data, 0600)
		}
	}
	if err == nil {
		status = 0
	}
	if status < 0 || (err != nil && status == 0) {
		status = 1
	}
	return status
}
