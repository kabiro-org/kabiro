package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"kabiro.dev/services/runtime-connector/connector"
)

// takeConnectorToken reads the inherited token and removes it from the process
// environment so no child process (Project preparation, Git, process manager)
// inherits it. Children that need a token receive it explicitly.
func takeConnectorToken() string {
	token := os.Getenv("KABIRO_CONNECTOR_TOKEN")
	_ = os.Unsetenv("KABIRO_CONNECTOR_TOKEN")
	return token
}

func main() {
	_ = takeConnectorToken()
	if err := connector.ProtectProcess(); err != nil {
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
		if err := connector.RunSSHGateway(ctx, os.Stdin, os.Stdout); err != nil {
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
