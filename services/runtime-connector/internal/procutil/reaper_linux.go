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

type zombieCandidate struct{ startTime string }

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
		seen := map[int]zombieCandidate{}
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
	next := map[int]zombieCandidate{}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if !entry.IsDir() || err != nil || pid <= 1 {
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

func readProcStatSummary(p string) (byte, int, string, bool) {
	raw, err := os.ReadFile(p)
	if err != nil {
		return 0, 0, "", false
	}
	text := string(raw)
	closeIdx := strings.LastIndexByte(text, ')')
	if closeIdx < 0 || closeIdx+2 >= len(text) {
		return 0, 0, "", false
	}
	fields := strings.Fields(text[closeIdx+2:])
	if len(fields) < 20 || len(fields[0]) == 0 {
		return 0, 0, "", false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0, 0, "", false
	}
	return fields[0][0], ppid, fields[19], true
}
