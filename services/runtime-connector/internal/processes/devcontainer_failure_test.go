package processes

import (
	"strings"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func validAssignment() protocol.Assignment {
	return protocol.Assignment{
		Version:               protocol.AssignmentVersion,
		RuntimeAttemptID:      "runtime-test",
		Generation:            1,
		WorkspaceFolder:       "/workspace/outer",
		RemoteWorkspaceFolder: "/workspace/project",
		RepositoryURL:         "file:///kabiro/source/project.bundle",
		RepositoryIdentity:    "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision:              "main",
		ActorTemplatePath:     ".kabiro/actor-template.json",
		ControlURL:            "wss://kabiro.example.test/runtime/connect",
		Channels: []protocol.Channel{{
			Name:       "app",
			Kind:       "app",
			Target:     "http://127.0.0.1:4300",
			HealthPath: "/health",
		}},
	}
}

func TestProcessFailureDiagnosticMasksCredentialsAndBoundsLength(t *testing.T) {
	secret := "super-secret-token-value"
	raw := strings.Repeat("ERROR: failed ", 200) + "\nERROR: https://user:" + secret + "@git.example/repo.git Authorization: Bearer " + secret
	detail := ProcessFailureDiagnostic(raw, protocol.Assignment{
		RuntimeEnvironment: map[string]string{"API_TOKEN": secret},
	})
	if strings.Contains(detail, secret) {
		t.Fatalf("secret leaked into diagnostic: %s", detail)
	}
	if len(detail) > 1024 {
		t.Fatalf("diagnostic exceeded bound: %d", len(detail))
	}
}
