package skills

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestNativeSkillsAdmissionAtomicityAndIdempotency(t *testing.T) {
	a := protocol.Assignment{RuntimeAttemptID: "skills", WorkspaceFolder: "/workspace/project", Channels: []protocol.Channel{{Name: "agent", Kind: "agent"}}}
	validEmpty, _ := json.Marshal(skillManifest{Digest: strings.Repeat("a", 64), Files: []skillFileSpec{}})
	noAgent := a
	noAgent.Interactive = true
	noAgent.Channels = nil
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

func TestNativeSkillsReplacement(t *testing.T) {
	for _, clear := range []bool{false, true} {
		t.Run(fmt.Sprintf("clear=%v", clear), func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "admitted")
			sid := "kabiro-11111111-2222-3333-4444-555555555555"
			initial := skillManifest{Digest: strings.Repeat("a", 64), Files: []skillFileSpec{{Path: sid + "/SKILL.md", Body: base64.StdEncoding.EncodeToString([]byte("original"))}}}
			initialPayload, err := json.Marshal(initial)
			testutil.Must(t, err)
			testutil.Must(t, installSkillsToRoot(string(initialPayload), root))
			initialTarget, err := os.Readlink(root)
			testutil.Must(t, err)
			invalid, err := json.Marshal(skillManifest{Digest: strings.Repeat("b", 64), Replace: true, Files: []skillFileSpec{{Path: "../escape"}}})
			testutil.Must(t, err)
			testutil.Check(t, installSkillsToRoot(string(invalid), root) != nil, "reject invalid replacement")
			original, err := os.ReadFile(filepath.Join(root, sid, "SKILL.md"))
			testutil.Must(t, err)
			testutil.Check(t, string(original) == "original", "failed staging preserves current skills")
			updated := skillManifest{Digest: strings.Repeat("b", 64), Replace: true, Files: []skillFileSpec{}}
			if !clear {
				updated.Files = []skillFileSpec{{Path: sid + "/guide.md", Body: base64.StdEncoding.EncodeToString([]byte("updated"))}}
			}
			for _, manifest := range []skillManifest{initial, updated, updated} {
				payload, err := json.Marshal(manifest)
				testutil.Must(t, err)
				testutil.Must(t, installSkillsToRoot(string(payload), root))
			}
			target, err := os.Readlink(root)
			testutil.Must(t, err)
			testutil.Check(t, target != initialTarget && strings.HasPrefix(target, "admitted.v-"), "atomic symlink publication")
			_, err = os.Stat(filepath.Join(filepath.Dir(root), initialTarget))
			testutil.Check(t, errors.Is(err, os.ErrNotExist), "old version removed")
			_, err = os.Stat(filepath.Join(root, sid, "SKILL.md"))
			testutil.Check(t, errors.Is(err, os.ErrNotExist), "old files removed")
			payload, err := os.ReadFile(filepath.Join(root, ".manifest.json"))
			testutil.Must(t, err)
			var saved skillManifest
			testutil.Must(t, json.Unmarshal(payload, &saved))
			testutil.Check(t, saved.Digest == updated.Digest, "updated digest")
			if clear {
				entries, err := os.ReadDir(root)
				testutil.Must(t, err)
				testutil.Check(t, len(entries) == 1 && entries[0].Name() == ".manifest.json", "empty manifest clears all skills")
			} else {
				body, err := os.ReadFile(filepath.Join(root, sid, "guide.md"))
				testutil.Must(t, err)
				testutil.Check(t, string(body) == "updated", "replacement files")
			}
			entries, err := os.ReadDir(filepath.Dir(root))
			testutil.Must(t, err)
			testutil.Check(t, len(entries) == 2, "only admitted symlink and current version remain")
		})
	}
}

func TestNativeSkillsLegacyDirectoryMigration(t *testing.T) {
	root := filepath.Join(t.TempDir(), "admitted")
	testutil.Must(t, os.Mkdir(root, 0o755))
	testutil.Must(t, os.WriteFile(filepath.Join(root, ".manifest.json"), []byte(`{"digest":"`+strings.Repeat("a", 64)+`"}`), 0o644))
	payload, err := json.Marshal(skillManifest{Digest: strings.Repeat("b", 64), Replace: true, Files: []skillFileSpec{}})
	testutil.Must(t, err)
	testutil.Must(t, installSkillsToRoot(string(payload), root))
	_, err = os.Readlink(root)
	testutil.Must(t, err)
	entries, err := os.ReadDir(filepath.Dir(root))
	testutil.Must(t, err)
	testutil.Check(t, len(entries) == 2, "legacy directory removed after migration")
}

func TestNativeSkillsAtomicSymlinkSwap(t *testing.T) {
	root := filepath.Join(t.TempDir(), "admitted")
	install := func(digest string) {
		payload, err := json.Marshal(skillManifest{Digest: digest, Replace: true, Files: []skillFileSpec{}})
		testutil.Must(t, err)
		testutil.Must(t, installSkillsToRoot(string(payload), root))
	}
	install(strings.Repeat("a", 64))
	stop, done, failure := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
			}
			info, err := os.Lstat(root)
			if err != nil {
				failure <- err
				return
			}
			if info.Mode()&os.ModeSymlink == 0 {
				failure <- errors.New("admitted publication is not a symlink")
				return
			}
		}
	}()
	defer func() {
		close(stop)
		<-done
		select {
		case err := <-failure:
			testutil.Must(t, err)
		default:
		}
	}()
	for i := range 25 {
		install(fmt.Sprintf("%064x", i))
	}
	entries, err := os.ReadDir(filepath.Dir(root))
	testutil.Must(t, err)
	testutil.Check(t, len(entries) == 2, "obsolete versions and temporary links removed")
}
