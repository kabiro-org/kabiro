package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"kabiro.dev/services/runtime-connector/connector"
)

func main() {
	preview := len(os.Args) == 2 && os.Args[1] == "--preview"
	if len(os.Args) != 1 && !preview {
		fmt.Fprintln(os.Stderr, "browser worker accepts no command arguments")
		os.Exit(1)
	}
	if err := connector.ProtectProcess(); err != nil {
		fmt.Fprintln(os.Stderr, "protect browser worker process failed")
		os.Exit(1)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	run := connector.RunBrowserWorker
	if preview {
		run = connector.RunPreviewDesktopWorker
	}
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
