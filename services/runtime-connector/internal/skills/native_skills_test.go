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
	"kabiro.dev/services/runtime-connector/internal/testutil"
	"kabiro.dev/services/runtime-connector/internal/trust"
)

func TestNativeSkillsAdmissionAtomicityAndIdempotency(t *testing.T) {
	baseAssign := func() protocol.Assignment {
		a := protocol.Assignment{RuntimeAttemptID: "owned-native-skills", Generation: 1, WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: trust.BootstrapStateDirectory, Channels: []protocol.Channel{{Name: "agent", Kind: "agent"}}}
		a.SetNativeActorUID("6ec64223-9bdd-49e2-85a0-0cfa1f9a13d1")
		return a
	}
	validEmpty, _ := json.Marshal(skillManifest{Digest: strings.Repeat("a", 64), Files: []skillFileSpec{}})
	for _, tc := range []struct {
		noAgent    bool
		data, want string
	}{
		{false, "{", "invalid admitted"}, {false, `"` + strings.Repeat("a", 7100000) + `"`, "invalid admitted"},
		{false, "{}", "invalid admitted"}, {true, string(validEmpty), "assigned Build"},
	} {
		a := baseAssign()
		if tc.noAgent {
			a.Channels = []protocol.Channel{{Kind: "ide"}}
		}
		err := InstallAdmittedSkills(t.Context(), a, tc.data)
		testutil.Check(t, err != nil && strings.Contains(err.Error(), tc.want), err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	testutil.Check(t, errors.Is(InstallAdmittedSkills(ctx, baseAssign(), "{}"), context.Canceled), "cancelled")

	root := filepath.Join(t.TempDir(), "admitted")
	digestA, digestB, digestC, skillID := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64), "kabiro-11111111-2222-3333-4444-555555555555"
	payload, err := json.Marshal(skillManifest{Digest: digestA, Files: []skillFileSpec{
		{Path: skillID + "/SKILL.md", Body: base64.StdEncoding.EncodeToString([]byte("# Skill"))},
		{Path: skillID + "/scripts/run.sh", Body: base64.StdEncoding.EncodeToString([]byte("#!/bin/sh\necho ok\n")), Executable: true},
	}})
	testutil.Must(t, err)
	testutil.Must(t, installSkillsToRoot(string(payload), root))
	testutil.Must(t, installSkillsToRoot(string(payload), root))
	info, err := os.Stat(filepath.Join(root, skillID+"/scripts/run.sh"))
	other, _ := json.Marshal(skillManifest{Digest: digestB, Files: []skillFileSpec{}})
	conflictErr := installSkillsToRoot(string(other), root)
	testutil.Check(t, err == nil && info.Mode().Perm()&0o111 != 0 && conflictErr != nil && strings.Contains(conflictErr.Error(), "already bound"), conflictErr)

	for _, bad := range []skillManifest{
		{Digest: "", Files: []skillFileSpec{}},
		{Digest: digestC, Files: []skillFileSpec{{Path: "../escape.txt"}}},
		{Digest: digestC, Files: []skillFileSpec{{Path: skillID + "/a"}, {Path: skillID + "/a"}}},
		{Digest: digestC, Files: []skillFileSpec{{Path: skillID + "/a", Body: "!!!"}}},
		{Digest: digestC, Files: []skillFileSpec{{Path: skillID + "/a"}, {Path: skillID + "/a/b"}}},
	} {
		dir := t.TempDir()
		raw, _ := json.Marshal(bad)
		err := installSkillsToRoot(string(raw), filepath.Join(dir, "admitted"))
		entries, _ := os.ReadDir(dir)
		testutil.Check(t, err != nil && len(entries) == 0, bad, len(entries))
	}
	symDir := t.TempDir()
	symRoot := filepath.Join(symDir, "sym")
	testutil.Must(t, os.Symlink(symDir, symRoot))
	testutil.Check(t, installSkillsToRoot(string(payload), symRoot) != nil, "symlink root")
}
