//go:build linux

package browser

import (
	"errors"
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/unix"
)

func prepareNativeBrowserProcess(command *exec.Cmd) error {
	if os.Geteuid() != 0 || os.Getegid() != 0 {
		return errors.New("native Browser control requires its private root process")
	}
	command.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true, Pdeathsig: syscall.SIGKILL,
		Credential: &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}},
	}
	return nil
}

func restrictNativeBrowserWorker() error {
	if os.Geteuid() != 1000 || os.Getegid() != 1000 {
		return errors.New("browser tools require the unprivileged Browser identity")
	}
	// Apply to every Go thread before exec can select another thread. This is
	// inherited by MCP, Chromium and its helpers, not a container-runtime flag.
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 {
		return errors.New("browser privilege escalation could not be disabled")
	}
	// Bound total threads per UID 1000 across agent-browser, Chromium,
	// and FFmpeg without starving multi-CPU headless sessions.
	if unix.Setrlimit(unix.RLIMIT_NPROC, &unix.Rlimit{Cur: 1024, Max: 1024}) != nil {
		return errors.New("browser process count could not be bounded")
	}
	return nil
}
