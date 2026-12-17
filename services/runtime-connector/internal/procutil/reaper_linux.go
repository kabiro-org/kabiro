//go:build linux

package procutil

import (
	"context"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type zombieCandidate struct {
	startTime string
}

// StartPID1ZombieReaper reaps orphaned grandchild processes reparented to PID 1
// in Linux/gVisor containers without racing Go's os/exec.Cmd.Wait() on direct
// children. Only processes that remain in state 'Z' with ppid == 1 across two
// consecutive observations with the same /proc/<pid>/stat start_time are reaped
// via Wait4(specificPID), so direct short-lived exec.Cmd calls are never stolen.
func StartPID1ZombieReaper(ctx context.Context) {
	if os.Getpid() != 1 {
		return
	}
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGCHLD)
	go func() {
		defer signal.Stop(ch)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		seen := make(map[int]zombieCandidate)
		for {
			select {
			case <-ctx.Done():
				return
			case <-ch:
				seen = reapAgedPID1Zombies(seen)
			case <-ticker.C:
				seen = reapAgedPID1Zombies(seen)
			}
		}
	}()
}

func reapAgedPID1Zombies(prev map[int]zombieCandidate) map[int]zombieCandidate {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return prev
	}
	next := make(map[int]zombieCandidate)
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 1 {
			continue
		}
		state, ppid, startTime, ok := readProcStatSummary(filepath.Join("/proc", entry.Name(), "stat"))
		if !ok || state != 'Z' || ppid != 1 {
			continue
		}
		if prior, exists := prev[pid]; exists && prior.startTime == startTime {
			var ws unix.WaitStatus
			_, _ = unix.Wait4(pid, &ws, unix.WNOHANG, nil)
			continue
		}
		next[pid] = zombieCandidate{startTime: startTime}
	}
	return next
}

// readProcStatSummary parses state, ppid, and start_time (field 22) from
// /proc/<pid>/stat, handling arbitrary comm names containing spaces or ')'.
func readProcStatSummary(path string) (byte, int, string, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, 0, "", false
	}
	text := string(raw)
	closeIdx := strings.LastIndexByte(text, ')')
	if closeIdx < 0 || closeIdx+2 >= len(text) {
		return 0, 0, "", false
	}
	fields := strings.Fields(text[closeIdx+2:])
	// fields[0]=state (field 3), fields[1]=ppid (field 4), fields[19]=starttime (field 22)
	if len(fields) < 20 || len(fields[0]) == 0 {
		return 0, 0, "", false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0, 0, "", false
	}
	return fields[0][0], ppid, fields[19], true
}
