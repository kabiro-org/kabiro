//go:build !linux

package procutil

import "context"

// StartPID1ZombieReaper is a no-op outside Linux container PID 1 execution.
func StartPID1ZombieReaper(_ context.Context) {}
