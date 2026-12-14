//go:build linux

package workspacefiles

import (
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

const containerNonblocking = unix.O_NONBLOCK

func fileStatIdentity(file *os.File, info os.FileInfo) (fileStatKey, bool) {
	if info != nil {
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			return fileStatKey{
				dev: uint64(st.Dev), ino: uint64(st.Ino), size: st.Size,
				mtimeNano: st.Mtim.Nano(), ctimeNano: st.Ctim.Nano(),
			}, true
		}
	}
	var st unix.Stat_t
	if file == nil || unix.Fstat(int(file.Fd()), &st) != nil {
		return fileStatKey{}, false
	}
	return statKeyFromUnix(st), true
}

func (m *ContainerManager) renameExclusive(source, destination string) error {
	from, err := m.openDirectory(filepath.Dir(source))
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := m.openDirectory(filepath.Dir(destination))
	if err != nil {
		return err
	}
	defer to.Close()
	return unix.Renameat2(int(from.Fd()), filepath.Base(source), int(to.Fd()), filepath.Base(destination), unix.RENAME_NOREPLACE)
}

func allowedContainerFilesystem(file *os.File) bool {
	var info unix.Statfs_t
	if unix.Fstatfs(int(file.Fd()), &info) != nil {
		return false
	}
	return info.Type != unix.PROC_SUPER_MAGIC && info.Type != unix.SYSFS_MAGIC && info.Type != unix.DEVPTS_SUPER_MAGIC
}
