package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestConnectorTokenIsRemovedFromChildEnvironments(t *testing.T) {
	t.Setenv("KABIRO_CONNECTOR_TOKEN", "owned-parent-capability")
	if token := takeConnectorToken(); token != "owned-parent-capability" {
		t.Fatalf("token was not returned: %q", token)
	}
	if _, present := os.LookupEnv("KABIRO_CONNECTOR_TOKEN"); present {
		t.Fatal("token remained in the process environment")
	}
	output, err := exec.Command("env").Output()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(output), "KABIRO_CONNECTOR_TOKEN") {
		t.Fatal("a child process inherited the token")
	}
}

func TestConnectorRejectsRetiredExecutionModesBeforeReadingAssignments(t *testing.T) {
	for _, mode := range []string{"child", "parent", "reserve", "prepared-child", "prepared-control", "native-source-preserve", "native-source-preserve-reconcile", "native-bootstrap-mode", "source-host", "source-service", "source-materialize", "source-initialize", "opencode-manifest", "unknown"} {
		t.Run(mode, func(t *testing.T) {
			child := exec.Command(os.Args[0], "-test.run=^TestRetiredConnectorModeSubprocess$")
			child.Env = append(os.Environ(), "KABIRO_RETIRED_MODE_TEST="+mode)
			output, err := child.CombinedOutput()
			exit, ok := err.(*exec.ExitError)
			if !ok || exit.ExitCode() != 1 || strings.TrimSpace(string(output)) != "mode must be a native entrypoint or ssh-gateway" {
				t.Fatalf("retired mode reached assignment, token or preparation handling: %v: %s", err, output)
			}
		})
	}
}

func TestRetiredConnectorModeSubprocess(t *testing.T) {
	mode := os.Getenv("KABIRO_RETIRED_MODE_TEST")
	if mode == "" {
		t.Skip("owned CLI subprocess")
	}
	os.Args = []string{os.Args[0], mode, "--assignment", "/owned-test-assignment-does-not-exist"}
	main()
}
