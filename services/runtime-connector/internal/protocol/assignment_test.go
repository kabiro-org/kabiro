package protocol

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kabiro-org/kabiro/services/runtime-connector/internal/procutil"
)

func validAssignment() Assignment {
	return Assignment{
		Version:               AssignmentVersion,
		RuntimeAttemptID:      "runtime-test",
		Generation:            1,
		WorkspaceFolder:       "/workspace/outer",
		RemoteWorkspaceFolder: "/workspace/project",
		RepositoryURL:         "file:///factory/source/project.bundle",
		RepositoryIdentity:    "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision:              "main",
		ActorTemplatePath:     ".devcontainer/devcontainer.json",
		ControlURL:            "wss://kabiro.example.test/runtime/connect",
		Channels: []Channel{{
			Name:       "app",
			Kind:       "app",
			Target:     "http://127.0.0.1:4300",
			HealthPath: "/health",
		}},
	}
}

func TestAssignmentRejectsRetiredPreparationWireFields(t *testing.T) {
	for _, field := range []string{"preparedImage", "deferRuntimeProcesses", "prebuild", "composeProjectName"} {
		t.Run(field, func(t *testing.T) {
			encoded, err := json.Marshal(validAssignment())
			if err != nil {
				t.Fatal(err)
			}
			var document map[string]any
			if err := json.Unmarshal(encoded, &document); err != nil {
				t.Fatal(err)
			}
			document[field] = nil
			encoded, err = json.Marshal(document)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "assignment.json")
			if err := os.WriteFile(path, encoded, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadAssignment(path); err == nil || !strings.Contains(err.Error(), "unknown field") {
				t.Fatalf("retired preparation field still belongs to the assignment contract: %v", err)
			}
		})
	}
}

func TestAssignmentValidation(t *testing.T) {
	assignment := validAssignment()
	if err := assignment.Validate(); err != nil {
		t.Fatalf("valid assignment failed: %v", err)
	}
	assignment.CheckoutFolder = "/workspace"
	if err := assignment.Validate(); err != nil {
		t.Fatalf("container cwd beneath a known checkout root failed: %v", err)
	}

	tests := []struct {
		name   string
		mutate func(*Assignment)
	}{
		{"traversing Dev Container path", func(value *Assignment) { value.ActorTemplatePath = "../devcontainer.json" }},
		{"remote target", func(value *Assignment) { value.Channels[0].Target = "http://example.com:4300" }},
		{"relative checkout root", func(value *Assignment) { value.CheckoutFolder = "workspace" }},
		{"unclean checkout root", func(value *Assignment) { value.CheckoutFolder = "/workspace/other/.." }},
		{"checkout root excludes cwd", func(value *Assignment) { value.CheckoutFolder = "/another-checkout" }},
		{"control URL credentials", func(value *Assignment) { value.ControlURL = "wss://token@kabiro.example.test/connect" }},
		{"duplicate channel", func(value *Assignment) { value.Channels = append(value.Channels, value.Channels[0]) }},
		{"missing generation", func(value *Assignment) { value.Generation = 0 }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			candidate := validAssignment()
			test.mutate(&candidate)
			if err := candidate.Validate(); err == nil {
				t.Fatal("invalid assignment passed validation")
			}
		})
	}
}

func TestAssignmentRepositoryUsesPrivateLinuxHostWithoutAllowingPublicHTTP(t *testing.T) {
	for _, value := range []string{
		"http://192.168.139.2:3001/factory/project.git",
		"http://[fd00::2]:3001/factory/project.git",
	} {
		assignment := validAssignment()
		assignment.RepositoryURL = value
		if err := assignment.Validate(); err != nil {
			t.Fatalf("Linux-hosted Factory repository rejected: %v", err)
		}
	}
	for _, value := range []string{
		"http://8.8.8.8/project.git",
		"http://169.254.169.254/project.git",
		"http://example.com/project.git",
		"http://secret@192.168.139.2/project.git",
		"http://[invalid/project.git",
	} {
		t.Run(value, func(t *testing.T) {
			assignment := validAssignment()
			assignment.RepositoryURL = value
			if err := assignment.Validate(); err == nil {
				t.Fatal("unsafe repository assignment admitted")
			}
		})
	}
}

func TestProtectProcess(t *testing.T) {
	if err := procutil.ProtectProcess(); err != nil {
		t.Fatalf("protect process: %v", err)
	}
}

func TestAgentChannelAndProcessEnvironment(t *testing.T) {
	assignment := validAssignment()
	assignment.Channels = append(assignment.Channels, Channel{
		Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096", HealthPath: "/global/health",
	})
	assignment.Processes = []Process{{
		Name: "agent", Command: []string{"opencode", "serve"}, Env: map[string]string{"KABIRO_MODEL_TOKEN": "token"},
	}}
	if err := assignment.Validate(); err != nil {
		t.Fatalf("agent assignment failed: %v", err)
	}
	assignment.Processes[0].Env["INVALID NAME"] = "value"
	if err := assignment.Validate(); err == nil {
		t.Fatal("invalid process environment passed validation")
	}
}

func TestAssignmentControlURLRequiresTLSOutsideLocalEndpoints(t *testing.T) {
	for _, accepted := range []string{
		"wss://kabiro.example.test/internal/runtime-connect",
		"ws://127.0.0.1:3000/internal/runtime-connect",
		"ws://localhost:3000/internal/runtime-connect",
		"ws://[::1]:3000/internal/runtime-connect",
		"ws://factory.portable.svc:3000/internal/runtime-connect",
		"ws://host.orb.internal:3000/internal/runtime-connect",
		"ws://192.168.139.2:3000/internal/runtime-connect",
	} {
		assignment := validAssignment()
		assignment.ControlURL = accepted
		if err := assignment.Validate(); err != nil {
			t.Fatalf("%s was rejected: %v", accepted, err)
		}
	}
	for _, rejected := range []string{
		"ws://kabiro.example.test/internal/runtime-connect",
		"ws://203.0.113.10:3000/internal/runtime-connect",
		"ws://unassigned.invalid:8080/",
		"ws://unassigned.invalid/other",
		"ws://unassigned.invalid/",
	} {
		assignment := validAssignment()
		assignment.ControlURL = rejected
		if err := assignment.Validate(); err == nil {
			t.Fatalf("%s would send the Bearer capability over plain HTTP", rejected)
		}
	}
}
