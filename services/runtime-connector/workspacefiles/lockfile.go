package workspacefiles

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
)

// knownLockfiles lists the stack-agnostic dependency lockfiles hashed in fixed
// order to decide whether Project preparation needs to re-run after a SourceTag
// fork or warm in-place source update.
var knownLockfiles = []string{
	"Cargo.lock",
	"Gemfile.lock",
	"bun.lock",
	"bun.lockb",
	"go.sum",
	"package-lock.json",
	"pnpm-lock.yaml",
	"poetry.lock",
	"requirements.txt",
	"uv.lock",
	"yarn.lock",
}

// ComputeLockfileHash computes a deterministic SHA-256 hex digest over the
// contents of any present regular lockfiles in the checkout root. Symlinks
// escaping the checkout root are refused via os.OpenRoot.
func ComputeLockfileHash(checkoutDir string) (string, error) {
	root, err := os.OpenRoot(checkoutDir)
	if err != nil {
		return "", fmt.Errorf("open checkout for lockfile hash: %w", err)
	}
	defer root.Close()

	hasher := sha256.New()
	_, _ = io.WriteString(hasher, "kabiro-lockfile-v1\x00")
	for _, name := range knownLockfiles {
		file, openErr := root.Open(name)
		if openErr != nil {
			if errors.Is(openErr, os.ErrNotExist) {
				continue
			}
			return "", fmt.Errorf("open lockfile %q: %w", name, openErr)
		}
		info, statErr := file.Stat()
		if statErr != nil {
			_ = file.Close()
			return "", fmt.Errorf("stat lockfile %q: %w", name, statErr)
		}
		if !info.Mode().IsRegular() {
			_ = file.Close()
			continue
		}
		_, _ = fmt.Fprintf(hasher, "%s\x00%d\x00", name, info.Size())
		if _, copyErr := io.Copy(hasher, file); copyErr != nil {
			_ = file.Close()
			return "", fmt.Errorf("read lockfile %q: %w", name, copyErr)
		}
		_, _ = io.WriteString(hasher, "\x00")
		_ = file.Close()
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

// ComputePreparationHash combines a preparation command and a lockfile hash
// into one deterministic SHA-256 hex digest persisted to $HOME/.kabiro-prep-hash.
func ComputePreparationHash(command []string, lockfileHash string) string {
	hasher := sha256.New()
	_, _ = io.WriteString(hasher, "kabiro-prep-v1\x00")
	_, _ = fmt.Fprintf(hasher, "%d\x00", len(command))
	for _, arg := range command {
		_, _ = fmt.Fprintf(hasher, "%d:%s\x00", len(arg), arg)
	}
	_, _ = fmt.Fprintf(hasher, "%s\x00", lockfileHash)
	return hex.EncodeToString(hasher.Sum(nil))
}

// ComputePreparationHashForCheckout computes the deterministic SHA-256 hex
// digest over preparationCommand and all present lockfiles in checkoutDir.
func ComputePreparationHashForCheckout(checkoutDir string, preparationCommand []string) (string, error) {
	lockfileHash, err := ComputeLockfileHash(checkoutDir)
	if err != nil {
		return "", err
	}
	return ComputePreparationHash(preparationCommand, lockfileHash), nil
}
