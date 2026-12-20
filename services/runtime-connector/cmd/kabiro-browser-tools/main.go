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
	if len(argv) >= 2 && (argv[1] == modeNativeBrowser || argv[1] == modeBrowserWorker) {
		return argv[1], argv[2:], true
	}
	return "", nil, false
}

func main() {
	mode, args, ok := resolveMode(os.Args)
	if !ok {
		fmt.Fprintln(os.Stderr, "usage: kabiro-browser-tools <native-browser|browser-worker> [args...]")
		os.Exit(1)
	}
	argErr, protErr, run := "browser worker accepts no command arguments", "protect browser worker process failed", browser.RunBrowserWorker
	if mode == modeNativeBrowser {
		argErr, protErr, run = "native Browser accepts only its fixed Kabiro bootstrap", "native Browser control process could not be protected", browser.RunNativeBrowserGateway
	}
	if len(args) != 0 {
		fmt.Fprintln(os.Stderr, argErr)
		os.Exit(1)
	}
	if procutil.ProtectProcess() != nil {
		fmt.Fprintln(os.Stderr, protErr)
		os.Exit(1)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
