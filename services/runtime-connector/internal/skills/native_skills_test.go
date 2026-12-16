package skills

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/trust"
)

func nativeSkillsAssignment() protocol.Assignment {
	assignment := protocol.Assignment{
		RuntimeAttemptID: "owned-native-skills", Generation: 1,
		WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: trust.BootstrapStateDirectory,
		Channels: []protocol.Channel{{Name: "agent", Kind: "agent"}},
	}
	assignment.SetNativeActorUID("6ec64223-9bdd-49e2-85a0-0cfa1f9a13d1")
	return assignment
}

func TestNativeSkillsAdmissionRejectsUnassignedAndNonNativeControl(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*protocol.Assignment)
		data   string
		want   string
	}{
		{"invalid-json", nil, "{", "invalid admitted"},
		{"oversize", nil, `"` + strings.Repeat("a", 7100000) + `"`, "invalid admitted"},
		{"no-agent", func(a *protocol.Assignment) { a.Channels = []protocol.Channel{{Kind: "ide"}} }, "{}", "assigned Build"},
		{"serialized-only", func(a *protocol.Assignment) { a.SetNativeActorUID("") }, "{}", "native control identity"},
		{"invalid-actor", func(a *protocol.Assignment) { a.SetNativeActorUID("owned") }, "{}", "native control identity"},
		{"missing-attempt", func(a *protocol.Assignment) { a.RuntimeAttemptID = "" }, "{}", "native control identity"},
		{"missing-generation", func(a *protocol.Assignment) { a.Generation = 0 }, "{}", "native control identity"},
		{"project-state", func(a *protocol.Assignment) { a.ConnectorStateDir = "/workspace/state" }, "{}", "native control identity"},
		{"project-checkout", func(a *protocol.Assignment) { a.WorkspaceFolder = "/workspace/project" }, "{}", "native control identity"},
		{"not-native-pid1", nil, "{}", "control"},
	} {
		t.Run(test.name, func(t *testing.T) {
			assignment := nativeSkillsAssignment()
			if test.change != nil {
				test.change(&assignment)
			}
			if err := InstallAdmittedSkills(t.Context(), assignment, test.data); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("admission returned %v, want %q", err, test.want)
			}
		})
	}
}

func TestNativeSkillsCancelledAdmission(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := InstallAdmittedSkills(ctx, nativeSkillsAssignment(), "{}"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled admission: %v", err)
	}
}

func TestInstallSkillsToRootAtomicityIdempotencyAndSealing(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "admitted")
	t.Cleanup(func() { _ = unsealAndRemove(root) })

	payload, err := json.Marshal(skillManifest{
		Digest: "digest-a",
		Files: []skillFileSpec{
			{
				Path:       "kabiro-11111111-2222-3333-4444-555555555555/SKILL.md",
				Body:       base64.StdEncoding.EncodeToString([]byte("# Skill")),
				Executable: false,
			},
			{
				Path:       "kabiro-11111111-2222-3333-4444-555555555555/scripts/run.sh",
				Body:       base64.StdEncoding.EncodeToString([]byte("#!/bin/sh\necho ok\n")),
				Executable: true,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := installSkillsToRoot(string(payload), root); err != nil {
		t.Fatalf("first install failed: %v", err)
	}
	// Idempotent replay with same digest succeeds.
	if err := installSkillsToRoot(string(payload), root); err != nil {
		t.Fatalf("idempotent install failed: %v", err)
	}
	// Sealed permissions verified.
	info, err := os.Stat(filepath.Join(root, "kabiro-11111111-2222-3333-4444-555555555555/scripts/run.sh"))
	if err != nil || info.Mode().Perm() != 0o555 {
		t.Fatalf("expected 0555 executable script, got %v %v", info, err)
	}
	// Different digest rejected.
	other, _ := json.Marshal(skillManifest{Digest: "digest-b", Files: []skillFileSpec{}})
	if err := installSkillsToRoot(string(other), root); err == nil || !strings.Contains(err.Error(), "already bound") {
		t.Fatalf("expected conflict for differing digest, got %v", err)
	}
	// Traversal paths rejected.
	bad, _ := json.Marshal(skillManifest{
		Digest: "digest-c",
		Files:  []skillFileSpec{{Path: "../escape.txt", Body: "", Executable: false}},
	})
	if err := installSkillsToRoot(string(bad), filepath.Join(parent, "bad")); err == nil {
		t.Fatal("expected traversal path to be rejected")
	}
}
