package skills

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	ControlDirectory             = "/var/lib/kabiro/skills"
	nativeSkillsControlDirectory = ControlDirectory
	nativeSkillsRoot             = ControlDirectory + "/admitted"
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

func installSkillsToRoot(data string, root string) error {
	if len(data) > 7_100_000 {
		return errors.New("admitted skill manifest is too large")
	}
	var manifest skillManifest
	if err := json.Unmarshal([]byte(data), &manifest); err != nil || manifest.Files == nil || len(manifest.Files) > 1100 || !skillDigestPattern.MatchString(manifest.Digest) {
		return errors.New("invalid admitted skill manifest")
	}
	seen := make(map[string]struct{}, len(manifest.Files))
	decoded := make([][]byte, len(manifest.Files))
	for i, file := range manifest.Files {
		if !skillFilePathPattern.MatchString(file.Path) {
			return errors.New("invalid admitted skill file")
		}
		for _, part := range strings.Split(file.Path, "/") {
			if part == "." || part == ".." {
				return errors.New("invalid admitted skill file")
			}
		}
		if _, dup := seen[file.Path]; dup {
			return errors.New("invalid admitted skill file")
		}
		seen[file.Path] = struct{}{}
		raw, err := base64.StdEncoding.DecodeString(file.Body)
		if err != nil {
			return errors.New("invalid admitted skill file")
		}
		decoded[i] = raw
	}

	if info, err := os.Lstat(root); err == nil {
		if info.Mode() != fs.ModeDir|0o555 {
			return errors.New("admitted skill package changed: storage owner or permissions")
		}
		savedRaw, err := os.ReadFile(filepath.Join(root, ".manifest.json"))
		if err != nil {
			return fmt.Errorf("read admitted skill manifest: %w", err)
		}
		var saved struct {
			Digest string `json:"digest"`
		}
		if err := json.Unmarshal(savedRaw, &saved); err != nil || saved.Digest != manifest.Digest {
			return errors.New("runtime is already bound to another admitted skill set")
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	tempDir, err := os.MkdirTemp(filepath.Dir(root), filepath.Base(root)+".pending-")
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = unsealAndRemove(tempDir)
		}
	}()

	for i, file := range manifest.Files {
		target := filepath.Join(tempDir, filepath.FromSlash(file.Path))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		mode := fs.FileMode(0o444)
		if file.Executable {
			mode = 0o555
		}
		if err := writeFileExclusive(target, decoded[i], mode); err != nil {
			return err
		}
		if err := os.Chmod(target, mode); err != nil {
			return err
		}
	}
	manifestPath := filepath.Join(tempDir, ".manifest.json")
	if err := writeFileExclusive(manifestPath, []byte(data), 0o444); err != nil {
		return err
	}
	if err := os.Chmod(manifestPath, 0o444); err != nil {
		return err
	}
	if err := sealDirectory(tempDir); err != nil {
		return err
	}
	if err := os.Rename(tempDir, root); err != nil {
		return err
	}
	committed = true
	return nil
}

func writeFileExclusive(path string, data []byte, mode fs.FileMode) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}

func sealDirectory(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() {
			if err := sealDirectory(filepath.Join(dir, entry.Name())); err != nil {
				return err
			}
		}
	}
	return os.Chmod(dir, 0o555)
}

func unsealAndRemove(dir string) error {
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, _ error) error {
		if d != nil && d.IsDir() {
			_ = os.Chmod(path, 0o755)
		}
		return nil
	})
	return os.RemoveAll(dir)
}
