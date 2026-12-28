package skills

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	ControlDirectory = "/run/kabiro-skills"
	nativeSkillsRoot = ControlDirectory + "/admitted"
)

var (
	skillFilePathPattern = regexp.MustCompile(`^kabiro-[a-f0-9-]{36}/[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$`)
	skillDigestPattern   = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type skillFileSpec struct {
	Path       string `json:"path"`
	Body       string `json:"body"`
	Executable bool   `json:"executable"`
}

type skillManifest struct {
	Digest string          `json:"digest"`
	Files  []skillFileSpec `json:"files"`
}

func InstallAdmittedSkills(ctx context.Context, a protocol.Assignment, data string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !slices.ContainsFunc(a.Channels, func(ch protocol.Channel) bool { return ch.Kind == "agent" }) {
		return errors.New("skill packages require an assigned Build runtime")
	}
	return installSkillsToRoot(data, nativeSkillsRoot)
}

func installSkillsToRoot(data, root string) error {
	var manifest skillManifest
	if len(data) > 7_100_000 || json.Unmarshal([]byte(data), &manifest) != nil || manifest.Files == nil || len(manifest.Files) > 1100 || !skillDigestPattern.MatchString(manifest.Digest) {
		return errors.New("invalid admitted skill manifest")
	}
	if info, err := os.Lstat(root); err == nil {
		if !info.Mode().IsDir() {
			return errors.New("admitted skill root is not a directory")
		}
		savedRaw, err := os.ReadFile(filepath.Join(root, ".manifest.json"))
		if err != nil {
			return fmt.Errorf("read admitted skill manifest: %w", err)
		}
		var saved struct{ Digest string }
		if json.Unmarshal(savedRaw, &saved) != nil || saved.Digest != manifest.Digest {
			return errors.New("runtime is already bound to another admitted skill set")
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	seen, decoded := make(map[string]struct{}, len(manifest.Files)), make([][]byte, len(manifest.Files))
	for i, f := range manifest.Files {
		raw, err := base64.StdEncoding.DecodeString(f.Body)
		if !skillFilePathPattern.MatchString(f.Path) || err != nil {
			return errors.New("invalid admitted skill file")
		}
		if _, dup := seen[f.Path]; dup {
			return errors.New("invalid admitted skill file")
		}
		seen[f.Path], decoded[i] = struct{}{}, raw
	}
	tempDir, err := os.MkdirTemp(filepath.Dir(root), filepath.Base(root)+".pending-")
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.RemoveAll(tempDir)
		}
	}()
	for i, f := range manifest.Files {
		target := filepath.Join(tempDir, filepath.FromSlash(f.Path))
		mode := fs.FileMode(0o644)
		if f.Executable {
			mode = 0o755
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(target, decoded[i], mode); err != nil {
			return err
		}
	}
	digestBytes, err := json.Marshal(struct {
		Digest string `json:"digest"`
	}{Digest: manifest.Digest})
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(tempDir, ".manifest.json"), digestBytes, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tempDir, root); err != nil {
		return err
	}
	committed = true
	return nil
}
