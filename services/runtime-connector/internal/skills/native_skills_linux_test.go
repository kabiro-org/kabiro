package skills

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/trust"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestNativeSkillsCommandCancelsDescendants(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	pidFile := filepath.Join(t.TempDir(), "descendant")
	cmd := nativeSkillsCommand(ctx, "")
	cmd.Path, cmd.Args = "/bin/sh", []string{"sh", "-c", `sleep 60 & printf '%s' "$!" > "$1"; wait`, "sh", pidFile}
	out := newNativeSkillsOutput()
	cmd.Stdout, cmd.Stderr = out, out
	must(t, cmd.Start())
	var desc int
	t.Cleanup(func() {
		cancel()
		if desc != 0 {
			_ = syscall.Kill(desc, syscall.SIGKILL)
		}
		if cmd.ProcessState == nil {
			_ = cmd.Wait()
		}
	})
	for until := time.Now().Add(2 * time.Second); time.Now().Before(until); time.Sleep(time.Millisecond) {
		data, _ := os.ReadFile(pidFile)
		if desc, _ = strconv.Atoi(string(data)); desc > 0 {
			break
		}
	}
	cancel()
	start := time.Now()
	if err := cmd.Wait(); err == nil || time.Since(start) > 3*time.Second || desc == 0 {
		t.Fatalf("installer group was not cancelled/reaped within its bound: desc=%d err=%v", desc, err)
	}
	for until := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
		data, err := os.ReadFile("/proc/" + strconv.Itoa(desc) + "/stat")
		if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) {
			return
		}
		must(t, err)
		if fields := strings.Fields(string(data)[strings.LastIndexByte(string(data), ')')+1:]); len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X") {
			return
		}
		if time.Now().After(until) {
			t.Fatal("cancelled installer left its owned descendant running")
		}
	}
}

func TestNativeSkillsOwnedControlFixture(t *testing.T) {
	if os.Getenv("KABIRO_NATIVE_SKILLS_PROOF") != "1" {
		t.Skip("requires the explicitly owned native skills component fixture")
	}
	if os.Getpid() != 1 || os.Geteuid() != 0 || os.Getegid() != 0 {
		t.Fatal("proof requires root control PID1")
	}
	a := nativeSkillsAssignment()
	for p, mode := range map[string]os.FileMode{"/run/ate/identity": 0755, trust.BootstrapStateDirectory: 0700, nativeSkillsControlDirectory: 0755} {
		must(t, os.MkdirAll(p, mode))
		must(t, os.Chmod(p, mode))
	}
	must(t, os.WriteFile("/run/ate/identity/uid", []byte(a.NativeActorUID()+"\n"), 0444))
	content := []byte("#!/bin/sh\nprintf 'owned skill\\n'\n")
	digest := sha256.Sum256(content)
	rel := "kabiro-6ec64223-9bdd-49e2-85a0-0cfa1f9a13d1/scripts/check.sh"
	files := []struct {
		Path       string `json:"path"`
		Body       []byte `json:"body"`
		Digest     string `json:"digest"`
		Executable bool   `json:"executable"`
	}{{rel, content, hex.EncodeToString(digest[:]), true}}
	encFiles, _ := json.Marshal(files)
	sum := sha256.Sum256(encFiles)
	manifest, _ := json.Marshal(struct {
		Digest string `json:"digest"`
		Files  any    `json:"files"`
	}{hex.EncodeToString(sum[:]), files})
	install := func() error { return InstallAdmittedSkills(t.Context(), a, string(manifest)) }
	must(t, os.Chmod(nativeSkillsControlDirectory, 0777))
	if err := install(); err == nil || !strings.Contains(err.Error(), "not protected") {
		t.Fatalf("uninitialized volume was not refused: %v", err)
	}
	must(t, os.Chmod(nativeSkillsControlDirectory, 0755))
	a.SetNativeActorUID("559d9659-2148-4df2-8263-0af82e2c979d")
	if err := install(); err == nil || !strings.Contains(err.Error(), "identity changed") {
		t.Fatalf("wrong Actor was not refused: %v", err)
	}
	a = nativeSkillsAssignment()
	must(t, install())
	must(t, install())
	work := "/run/kabiro-skills"
	target := filepath.Join(work, "admitted", rel)
	asWork := func(script string) error {
		cmd := exec.Command("/bin/sh", "-ec", script)
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}}
		_, err := cmd.CombinedOutput()
		return err
	}
	must(t, asWork("test -r "+target+" && test -r "+work+"/admitted/.manifest.json && "+target))
	for _, script := range []string{
		"printf changed >> " + target, "printf changed > " + work + "/admitted/.manifest.json",
		"rm " + work + "/admitted/.manifest.json", "mv " + work + "/admitted " + work + "/replaced",
		"mkdir " + work + "/unadmitted", "ln -s /tmp " + work + "/admitted-link",
		"ln -s /tmp " + work + "/admitted/injected", "chmod 0777 " + work, "chmod 0777 " + target, "chown 1000:1000 " + target,
	} {
		if asWork(script) == nil {
			t.Fatalf("UID1000 modified sealed Skill storage: %s", script)
		}
	}
	must(t, install())
	if data, err := os.ReadFile(filepath.Join(nativeSkillsControlDirectory, "admitted/.manifest.json")); err != nil || string(data) != string(manifest) {
		t.Fatalf("immutable manifest changed: %v", err)
	}
	must(t, os.Chmod(filepath.Join(nativeSkillsControlDirectory, "admitted", rel), 0777))
	if err := install(); err == nil || !strings.Contains(err.Error(), "changed") {
		t.Fatalf("permission corruption was not refused: %v", err)
	}
}
