package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"kabiro.dev/services/runtime-connector/connector"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/sshgateway"
)

func main() {
	_ = os.Unsetenv("KABIRO_CONNECTOR_TOKEN")
	if err := procutil.ProtectProcess(); err != nil {
		fail("protect Connector process: " + err.Error())
	}
	if len(os.Args) < 2 {
		fail("usage: kabiro-runtime-connector <native-parent|native-project|native-source|ssh-gateway>")
	}
	switch os.Args[1] {
	case "native-project":
		if len(os.Args) != 2 {
			fail("native Project entry accepts only its Kabiro configuration")
		}
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSubstrateProject(ctx); err != nil {
			fail(err.Error())
		}
	case "native-parent":
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSubstrateParent(ctx); err != nil {
			fail(err.Error())
		}
	case "native-source":
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSubstrateSource(ctx); err != nil {
			fail(err.Error())
		}
	case "ssh-gateway":
		if len(os.Args) != 2 {
			fail("ssh-gateway accepts only its fixed stdin configuration")
		}
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := sshgateway.Run(ctx, os.Stdin, os.Stdout); err != nil {
			fail(err.Error())
		}
	default:
		fail("mode must be a native entrypoint or ssh-gateway")
	}
}

func fail(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}
