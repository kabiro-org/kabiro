package connector

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type nativeProjectPreparation struct {
	Command []string `json:"command"`
}

func preparationHashFile() string {
	home := os.Getenv("HOME")
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".kabiro-prep-hash")
}

func checkoutRootForAssignment(assignment Assignment) string {
	if assignment.CheckoutFolder != "" {
		return assignment.CheckoutFolder
	}
	return assignment.WorkspaceFolder
}

func writePreparationHash(path, hash string) {
	if path == "" {
		return
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".kabiro-prep-hash-*")
	if err != nil {
		_ = os.WriteFile(path, []byte(hash+"\n"), 0600)
		return
	}
	tmpName := tmp.Name()
	if _, err := tmp.WriteString(hash + "\n"); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return
	}
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
	}
}

// runPreparationIfNeeded skips preparation when $HOME/.kabiro-prep-hash already
// matches ComputePreparationHash(preparation.Command, lockfileHash). Otherwise
// it runs preparation and persists the hash on success.
func runPreparationIfNeeded(ctx context.Context, assignment Assignment, preparation *nativeProjectPreparation, knownLockfileHash string) (bool, error) {
	if preparation == nil || len(preparation.Command) == 0 {
		return true, nil
	}
	lockfileHash := knownLockfileHash
	if lockfileHash == "" {
		var err error
		lockfileHash, err = workspacefiles.ComputeLockfileHash(checkoutRootForAssignment(assignment))
		if err != nil {
			return false, err
		}
	}
	prepHash := workspacefiles.ComputePreparationHash(preparation.Command, lockfileHash)
	hashPath := preparationHashFile()
	if hashPath != "" {
		if saved, err := os.ReadFile(hashPath); err == nil && strings.TrimSpace(string(saved)) == prepHash {
			return true, nil
		}
	}
	argv := preparation.Command
	command := exec.CommandContext(ctx, argv[0], argv[1:]...)
	command.Dir, command.Env = assignment.WorkspaceFolder, os.Environ()
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	PrepareAssignedProcess(command)
	command.Cancel = func() error { StopAssignedProcess(command); return nil }
	if err := command.Run(); err != nil {
		return false, errors.New("native Work preparation failed")
	}
	writePreparationHash(hashPath, prepHash)
	return false, nil
}
