//go:build !linux

package workspacefiles

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

const containerNonblocking = syscall.O_NONBLOCK

func fileStatIdentity(file *os.File, info os.FileInfo) (fileStatKey, bool) {
	var st unix.Stat_t
	if file == nil || info == nil || unix.Fstat(int(file.Fd()), &st) != nil {
		return fileStatKey{}, false
	}
	return statKeyFromUnix(st), true
}

// Host tests publish regular files. Linux also supports atomic directory renames.
func (m *ContainerManager) renameExclusive(source, destination string) error {
	if err := m.root.Link(source, destination); err != nil {
		return err
	}
	return m.root.Remove(source)
}

// Portable tests use an owned Root. Deployed execution still requires Linux admission.
func allowedContainerFilesystem(file *os.File) bool { return file != nil }
