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
		seen := map[int]string{}
		for {
			select {
			case <-ctx.Done():
				return
			case <-ch:
			case <-ticker.C:
			}
			entries, err := os.ReadDir("/proc")
			if err != nil {
				continue
			}
			next := map[int]string{}
			for _, e := range entries {
				pid, err := strconv.Atoi(e.Name())
				if !e.IsDir() || err != nil || pid <= 1 {
					continue
				}
				state, ppid, startTime, ok := readProcStatSummary(filepath.Join("/proc", e.Name(), "stat"))
				if !ok || state != 'Z' || ppid != 1 {
					continue
				}
				if seen[pid] == startTime {
					var ws unix.WaitStatus
					_, _ = unix.Wait4(pid, &ws, unix.WNOHANG, nil)
				} else {
					next[pid] = startTime
				}
			}
			seen = next
		}
	}()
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
