package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/procutil"
)

const (
	modeNativeBrowser = "native-browser"
	modeBrowserWorker = "browser-worker"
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
	}
	if len(argv) < 2 {
		return "", nil, false
	}
	switch argv[1] {
	case modeNativeBrowser, modeBrowserWorker:
		return argv[1], argv[2:], true
	default:
		return "", nil, false
	}
}

func main() {
	mode, args, ok := resolveMode(os.Args)
	if !ok {
		fmt.Fprintln(os.Stderr, "usage: kabiro-browser-tools <native-browser|browser-worker> [args...]")
		os.Exit(1)
	}
	var code int
	switch mode {
	case modeNativeBrowser:
		code = runNativeBrowser(args)
	case modeBrowserWorker:
		code = runBrowserWorker(args)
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
