package connector

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

const defaultPackageCacheDir = "/tmp/kabiro-cache"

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

func checkoutRootForAssignment(assignment protocol.Assignment) string {
	if assignment.CheckoutFolder != "" {
		return assignment.CheckoutFolder
	}
	return assignment.WorkspaceFolder
}

func writePreparationHash(path, hash string) {
	if path == "" {
		return
	}
	if err := procutil.WriteFileAtomic(path, []byte(hash+"\n"), 0600); err != nil {
		_ = os.WriteFile(path, []byte(hash+"\n"), 0600)
	}
}

// runPreparationIfNeeded skips preparation when $HOME/.kabiro-prep-hash already
// matches ComputePreparationHash(preparation.Command, lockfileHash). Otherwise
// it runs preparation and persists the hash on success.
func runPreparationIfNeeded(ctx context.Context, assignment protocol.Assignment, preparation *nativeProjectPreparation) (bool, error) {
	if preparation == nil || len(preparation.Command) == 0 {
		return true, nil
	}
	lockfileHash, err := workspacefiles.ComputeLockfileHash(checkoutRootForAssignment(assignment))
	if err != nil {
		return false, err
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
	var tail tailBuffer
	command.Stdout = io.MultiWriter(os.Stdout, &tail)
	command.Stderr = io.MultiWriter(os.Stderr, &tail)
	procutil.PrepareAssignedProcess(command)
	command.Cancel = func() error { procutil.StopAssignedProcess(command); return nil }
	if err := command.Run(); err != nil {
		snippet := strings.TrimSpace(tail.String())
		if snippet != "" {
			return false, errors.New("native Work preparation failed: " + snippet)
		}
		return false, errors.New("native Work preparation failed")
	}
	// Prune Kabiro's ephemeral /tmp cache after preparation so duplicate tarballs
	// (e.g. a 1 GB pnpm store copied across filesystems) are never serialized into
	// gVisor's rootfs/multitar.img on every Suspend/Restore.
	_ = os.RemoveAll(defaultPackageCacheDir)
	writePreparationHash(hashPath, prepHash)
	return false, nil
}

type tailBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	const limit = 800
	t.mu.Lock()
	defer t.mu.Unlock()
	_, _ = t.buf.Write(p)
	if t.buf.Len() > limit*2 {
		keep := append([]byte(nil), t.buf.Bytes()[t.buf.Len()-limit:]...)
		t.buf.Reset()
		_, _ = t.buf.Write(keep)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	b := t.buf.Bytes()
	if len(b) > 800 {
		b = b[len(b)-800:]
	}
	return string(b)
}
