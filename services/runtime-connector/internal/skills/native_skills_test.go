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

	digestA := strings.Repeat("a", 64)
	digestB := strings.Repeat("b", 64)
	digestC := strings.Repeat("c", 64)
	skillID := "kabiro-11111111-2222-3333-4444-555555555555"

	payload, err := json.Marshal(skillManifest{
		Digest: digestA,
		Files: []skillFileSpec{
			{
				Path:       skillID + "/SKILL.md",
				Body:       base64.StdEncoding.EncodeToString([]byte("# Skill")),
				Executable: false,
			},
			{
				Path:       skillID + "/scripts/run.sh",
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
	if err := installSkillsToRoot(string(payload), root); err != nil {
		t.Fatalf("idempotent install failed: %v", err)
	}
	for _, check := range []struct {
		rel  string
		perm os.FileMode
	}{
		{"", 0o555},
		{".manifest.json", 0o444},
		{skillID + "/SKILL.md", 0o444},
		{skillID + "/scripts/run.sh", 0o555},
	} {
		info, statErr := os.Stat(filepath.Join(root, check.rel))
		if statErr != nil || info.Mode().Perm() != check.perm {
			t.Fatalf("expected %s perm %#o, got %v %v", check.rel, check.perm, info, statErr)
		}
	}

	other, _ := json.Marshal(skillManifest{Digest: digestB, Files: []skillFileSpec{}})
	if err := installSkillsToRoot(string(other), root); err == nil || !strings.Contains(err.Error(), "already bound") {
		t.Fatalf("expected conflict for differing digest, got %v", err)
	}

	for _, badCase := range []struct {
		name     string
		manifest skillManifest
	}{
		{"empty-digest", skillManifest{Digest: "", Files: []skillFileSpec{}}},
		{"traversal", skillManifest{Digest: digestC, Files: []skillFileSpec{{Path: "../escape.txt"}}}},
		{"duplicate", skillManifest{Digest: digestC, Files: []skillFileSpec{{Path: skillID + "/a"}, {Path: skillID + "/a"}}}},
		{"bad-base64", skillManifest{Digest: digestC, Files: []skillFileSpec{{Path: skillID + "/a", Body: "!!!"}}}},
		{"prefix-collision", skillManifest{Digest: digestC, Files: []skillFileSpec{{Path: skillID + "/a"}, {Path: skillID + "/a/b"}}}},
	} {
		t.Run(badCase.name, func(t *testing.T) {
			caseDir := t.TempDir()
			raw, _ := json.Marshal(badCase.manifest)
			if err := installSkillsToRoot(string(raw), filepath.Join(caseDir, "admitted")); err == nil {
				t.Fatalf("expected %s to be rejected", badCase.name)
			}
			entries, _ := os.ReadDir(caseDir)
			if len(entries) != 0 {
				t.Fatalf("expected zero leftover entries after failed %s, got %d", badCase.name, len(entries))
			}
		})
	}

	badRootDir := t.TempDir()
	symlinkRoot := filepath.Join(badRootDir, "sym")
	if err := os.Symlink(badRootDir, symlinkRoot); err != nil {
		t.Fatal(err)
	}
	if err := installSkillsToRoot(string(payload), symlinkRoot); err == nil {
		t.Fatal("expected symlink root to be rejected")
	}
	writableRoot := filepath.Join(badRootDir, "writable")
	if err := os.Mkdir(writableRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := installSkillsToRoot(string(payload), writableRoot); err == nil {
		t.Fatal("expected writable existing root to be rejected")
	}
}
