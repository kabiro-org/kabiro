package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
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
	inheritedToken := takeConnectorToken()
	if err := connector.ProtectProcess(); err != nil {
		fail("protect Connector process: " + err.Error())
	}
	if len(os.Args) < 2 {
		fail("usage: kabiro-runtime-connector <native entrypoint|child>")
	}
	if os.Args[1] == "opencode-manifest" {
		if len(os.Args) != 2 {
			fail("OpenCode manifest accepts no arguments")
		}
		manifest, err := connector.OpenCodeArtifactsManifest(connector.OpenCodeArtifactsRoot)
		if err != nil {
			fail("OpenCode artifact manifest is unavailable")
		}
		if _, err := os.Stdout.Write(manifest); err != nil {
			fail("OpenCode artifact manifest output failed")
		}
		return
	}
	if os.Args[1] == "native-input-stop-worker" {
		if len(os.Args) != 2 {
			fail("native input Stop worker accepts only its fixed stdin assignment")
		}
		if err := connector.RunNativeInputStopWorker(); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "native-project" {
		if len(os.Args) != 2 {
			fail("native Project entry accepts only its Kabiro configuration")
		}
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSubstrateProject(ctx); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "native-parent" {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSubstrateParent(ctx); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "native-source" {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSubstrateSource(ctx); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "source-host" || os.Args[1] == "source-service" {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		var err error
		if os.Args[1] == "source-host" {
			err = connector.RunSourceHost(ctx)
		} else {
			err = connector.RunSourceService(ctx)
		}
		if err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "source-materialize" {
		if len(os.Args) != 4 {
			fail("source-materialize requires confirmed bundle and private destination")
		}
		if err := connector.RunSourceMaterialize(os.Args[2], os.Args[3]); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "source-initialize" {
		if len(os.Args) != 2 {
			fail("source-initialize accepts only its fixed stdin assignment")
		}
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSourceInitialize(ctx, os.Stdin); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] == "ssh-gateway" {
		if len(os.Args) != 2 {
			fail("ssh-gateway accepts only its fixed stdin configuration")
		}
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := connector.RunSSHGateway(ctx, os.Stdin, os.Stdout); err != nil {
			fail(err.Error())
		}
		return
	}
	if os.Args[1] != "child" {
		fail("mode must be a native entrypoint or child")
	}
	flags := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	assignmentPath := flags.String("assignment", "", "path to the runtime assignment")
	tokenPath := flags.String("token-file", "", "path to a short-lived Kabiro connector token")
	tokenStdin := flags.Bool("token-stdin", false, "read a short-lived Kabiro connector token from stdin")
	if err := flags.Parse(os.Args[2:]); err != nil {
		fail(err.Error())
	}
	if *assignmentPath == "" {
		fail("--assignment is required")
	}
	assignment, err := connector.ReadAssignment(*assignmentPath)
	if err != nil {
		fail(err.Error())
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	token := inheritedToken
	if *tokenPath != "" {
		content, readErr := os.ReadFile(*tokenPath)
		if readErr != nil {
			fail("read connector token: " + readErr.Error())
		}
		token = string(content)
		if removeErr := os.Remove(*tokenPath); removeErr != nil {
			fail("remove connector token: " + removeErr.Error())
		}
	}
	if *tokenStdin {
		content, readErr := io.ReadAll(io.LimitReader(os.Stdin, 2*1024*1024+1))
		if readErr != nil {
			fail("read connector token: " + readErr.Error())
		}
		var credentials struct {
			Token       string            `json:"token"`
			Environment map[string]string `json:"environment"`
		}
		if len(content) > 2*1024*1024 || json.Unmarshal(content, &credentials) != nil || credentials.Token == "" {
			fail("Invalid Connector child credentials")
		}
		if err := connector.ValidateRuntimeValues(credentials.Environment); err != nil {
			fail(err.Error())
		}
		token = credentials.Token
		assignment.RuntimeEnvironment = credentials.Environment
	}
	err = connector.RunChild(ctx, assignment, token)
	if err != nil {
		fail(err.Error())
	}
}

func fail(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}
