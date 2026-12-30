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
	"strings"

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
	Digest  string          `json:"digest"`
	Files   []skillFileSpec `json:"files"`
	Replace bool            `json:"replace,omitempty"`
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
	oldTarget := ""
	legacyDirectory := false
	if info, err := os.Stat(root); err == nil {
		if !info.Mode().IsDir() {
			return errors.New("admitted skill root is not a directory")
		}
		savedRaw, err := os.ReadFile(filepath.Join(root, ".manifest.json"))
		if err != nil {
			return fmt.Errorf("read admitted skill manifest: %w", err)
		}
		var saved struct{ Digest string }
		if json.Unmarshal(savedRaw, &saved) == nil && saved.Digest == manifest.Digest {
			return nil
		}
		if !manifest.Replace {
			return errors.New("runtime is already bound to another admitted skill set")
		}
		if target, err := os.Readlink(root); err == nil {
			if filepath.Base(target) != target || !strings.HasPrefix(target, filepath.Base(root)+".v-") {
				return errors.New("admitted skill root has an unmanaged target")
			}
			oldTarget = filepath.Join(filepath.Dir(root), target)
		} else {
			legacyDirectory = true
		}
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
	tempDir, err := os.MkdirTemp(filepath.Dir(root), filepath.Base(root)+".v-"+manifest.Digest[:16]+"-")
	if err != nil {
		return err
	}
	committed := false
	tmpLink := tempDir + ".link"
	defer func() {
		_ = os.Remove(tmpLink)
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
	if err := os.Symlink(filepath.Base(tempDir), tmpLink); err != nil {
		return err
	}
	// New installs always use a symlink. A legacy real directory needs a one-time
	// migration because POSIX rename cannot replace a directory with a symlink.
	if legacyDirectory {
		oldTarget, err = os.MkdirTemp(filepath.Dir(root), filepath.Base(root)+".legacy-")
		if err != nil {
			return err
		}
		if err := os.Remove(oldTarget); err != nil {
			return err
		}
		if err := os.Rename(root, oldTarget); err != nil {
			return err
		}
	}
	if err := os.Rename(tmpLink, root); err != nil {
		if legacyDirectory {
			return errors.Join(err, os.Rename(oldTarget, root))
		}
		return err
	}
	committed = true
	if oldTarget != "" {
		return os.RemoveAll(oldTarget)
	}
	return nil
}
