//go:build linux

package workspacefiles

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestContainerFilesRejectFIFOWithoutBlocking(t *testing.T) {
	manager, root := ownedContainerFiles(t)
	if err := unix.Mkfifo(filepath.Join(root, "pipe"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Read(ContainerRequest{Path: "/pipe"}); err == nil {
		t.Fatal("FIFO was accepted as an ordinary file")
	}
}

func TestContainerFilesRejectIndirectProcAccess(t *testing.T) {
	manager, err := NewContainerManager("/")
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()
	root := t.TempDir()
	relative, err := filepath.Rel(root, "/proc/self/environ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(relative, filepath.Join(root, "indirect")); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Read(ContainerRequest{Path: filepath.Join(root, "indirect")}); err == nil {
		t.Fatal("proc filesystem was read through a symlink")
	}
}
