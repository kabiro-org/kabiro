package procutil

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// CommandIDPattern matches lowercase hyphenated UUIDs used for command, terminal
// and container file transfer identities.
var CommandIDPattern = protocol.UUIDPattern

// DefaultShell returns the configured absolute $SHELL when present on disk,
// falling back to /bin/bash and finally /bin/sh.
func DefaultShell() string {
	if shell := os.Getenv("SHELL"); filepath.IsAbs(shell) {
		if _, err := os.Stat(shell); err == nil {
			return shell
		}
	}
	for _, candidate := range []string{"/bin/bash", "/bin/sh"} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "/bin/sh"
}

// WriteFileAtomic writes data to a temporary file in path's directory, sets mode,
// fsyncs, closes, and atomically renames it onto path.
func WriteFileAtomic(path string, data []byte, mode os.FileMode) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".kabiro-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := file.Name()
	success := false
	defer func() {
		if !success {
			_ = file.Close()
			_ = os.Remove(tmpPath)
		}
	}()
	if err := file.Chmod(mode); err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	success = true
	return nil
}

func OwnedCommand(ctx context.Context, name string, arguments ...string) *exec.Cmd {
	command := exec.CommandContext(ctx, name, arguments...)
	PrepareAssignedProcess(command)
	command.Cancel = func() error { StopAssignedProcess(command); return nil }
	command.WaitDelay = 2 * time.Second
	// This owns the local CLI and inherited pipes. Cancellation does not confirm
	// the outcome of work already dispatched to Docker or a remote service.
	return command
}
