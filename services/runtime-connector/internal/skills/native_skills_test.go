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

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestNativeSkillsAdmissionAtomicityAndIdempotency(t *testing.T) {
	a := protocol.Assignment{RuntimeAttemptID: "skills", Generation: 1, WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: procutil.BootstrapStateDirectory, Channels: []protocol.Channel{{Name: "agent", Kind: "agent"}}}
	validEmpty, _ := json.Marshal(skillManifest{Digest: strings.Repeat("a", 64), Files: []skillFileSpec{}})
	noAgent := a
	noAgent.Channels = []protocol.Channel{{Kind: "ide"}}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	testutil.Check(t, InstallAdmittedSkills(t.Context(), a, "{") != nil && InstallAdmittedSkills(t.Context(), noAgent, string(validEmpty)) != nil && errors.Is(InstallAdmittedSkills(ctx, a, "{}"), context.Canceled), "guard")

	root, dA, dB, sid := filepath.Join(t.TempDir(), "admitted"), strings.Repeat("a", 64), strings.Repeat("b", 64), "kabiro-11111111-2222-3333-4444-555555555555"
	payload, _ := json.Marshal(skillManifest{Digest: dA, Files: []skillFileSpec{
		{Path: sid + "/SKILL.md", Body: base64.StdEncoding.EncodeToString([]byte("# Skill"))},
		{Path: sid + "/scripts/run.sh", Body: base64.StdEncoding.EncodeToString([]byte("#!/bin/sh\n")), Executable: true},
	}})
	testutil.Must(t, installSkillsToRoot(string(payload), root))
	testutil.Must(t, installSkillsToRoot(string(payload), root))
	info, err := os.Stat(filepath.Join(root, sid+"/scripts/run.sh"))
	other, _ := json.Marshal(skillManifest{Digest: dB, Files: []skillFileSpec{}})
	testutil.Check(t, err == nil && info.Mode().Perm()&0o111 != 0 && installSkillsToRoot(string(other), root) != nil, "idempotent/conflict")

	for _, bad := range []skillManifest{{Digest: "", Files: []skillFileSpec{}}, {Digest: dB, Files: []skillFileSpec{{Path: "../esc"}}}, {Digest: dB, Files: []skillFileSpec{{Path: sid + "/a", Body: "!!!"}}}} {
		dir := t.TempDir()
		raw, _ := json.Marshal(bad)
		err := installSkillsToRoot(string(raw), filepath.Join(dir, "admitted"))
		entries, _ := os.ReadDir(dir)
		testutil.Check(t, err != nil && len(entries) == 0, bad)
	}
}
