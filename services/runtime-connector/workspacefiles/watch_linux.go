package workspacefiles

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	maxWatchDirectories = 2048
	watchQueue          = 64
	watchMask           = unix.IN_CREATE | unix.IN_MODIFY | unix.IN_CLOSE_WRITE | unix.IN_DELETE |
		unix.IN_MOVED_FROM | unix.IN_MOVED_TO | unix.IN_MOVE_SELF | unix.IN_DELETE_SELF
)

type Change struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

type sourceWatch struct {
	source      *Source
	file        *os.File
	raw         syscall.RawConn
	directories map[int]string
	paths       map[string]int
	changes     chan Change
}

func (s *Source) Watch(ctx context.Context) (<-chan Change, error) {
	s.life.RLock()
	if s.root == nil {
		s.life.RUnlock()
		return nil, os.ErrClosed
	}
	s.watchers.Add(1)
	s.life.RUnlock()
	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		s.watchers.Done()
		return nil, err
	}
	f := os.NewFile(uintptr(fd), "inotify")
	raw, err := f.SyscallConn()
	if err != nil {
		_ = f.Close()
		s.watchers.Done()
		return nil, err
	}
	w := &sourceWatch{source: s, file: f, raw: raw, directories: map[int]string{}, paths: map[string]int{}, changes: make(chan Change, watchQueue)}
	if err := w.addSubtree(ctx, "", false); err != nil {
		_ = f.Close()
		s.watchers.Done()
		return nil, err
	}
	go w.run(ctx)
	return w.changes, nil
}

func (w *sourceWatch) inotifyAdd(target string) (wd int, err error) {
	if cErr := w.raw.Control(func(fd uintptr) { wd, err = unix.InotifyAddWatch(int(fd), target, watchMask) }); cErr != nil {
		return 0, cErr
	}
	return wd, err
}

func (w *sourceWatch) inotifyRm(wd int) {
	_ = w.raw.Control(func(fd uintptr) { _, _ = unix.InotifyRmWatch(int(fd), uint32(wd)) })
}

func excludedWatchPath(name string) bool {
	if !validPath(name) {
		return true
	}
	for len(name) > 0 {
		part, rest, found := strings.Cut(name, "/")
		switch part {
		case "node_modules", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__", ".cache", "coverage":
			return true
		}
		if !found {
			break
		}
		name = rest
	}
	return false
}

func isIgnorableChildWatchError(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, ErrPath)
}

func (w *sourceWatch) addDirWatch(name string) error {
	w.source.life.RLock()
	defer w.source.life.RUnlock()
	f, st, err := w.source.descriptor(name)
	if err != nil {
		return err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return unix.ENOTDIR
	}
	if _, exists := w.paths[name]; !exists && len(w.directories) >= maxWatchDirectories {
		return ErrTooLarge
	}
	wd, err := w.inotifyAdd(fmt.Sprintf("/proc/self/fd/%d", f.Fd()))
	if err != nil {
		return err
	}
	if old, ok := w.directories[wd]; ok && old != name {
		delete(w.paths, old)
	}
	if oldWd, ok := w.paths[name]; ok && oldWd != wd {
		w.inotifyRm(oldWd)
		delete(w.directories, oldWd)
	}
	w.directories[wd], w.paths[name] = name, wd
	return nil
}

func (w *sourceWatch) addSubtree(ctx context.Context, name string, emitAdded bool) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err := w.addDirWatch(name); err != nil {
		return err
	}
	entries, err := w.source.List(name)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		child := path.Join(name, entry.Name)
		if excludedWatchPath(child) {
			continue
		}
		if entry.Kind == "directory" {
			if err := w.addSubtree(ctx, child, emitAdded); err != nil && !isIgnorableChildWatchError(err) {
				return err
			}
		}
		if emitAdded {
			w.emit(Change{Path: child, Kind: "added"})
		}
	}
	return nil
}

func (w *sourceWatch) forgetWatch(wd int) {
	if dir, ok := w.directories[wd]; ok {
		delete(w.directories, wd)
		if w.paths[dir] == wd {
			delete(w.paths, dir)
		}
	}
}

func (w *sourceWatch) removeSubtreeWatches(prefix string) {
	if prefix == "" {
		return
	}
	for wd, dir := range w.directories {
		if dir == prefix || strings.HasPrefix(dir, prefix+"/") {
			w.inotifyRm(wd)
			w.forgetWatch(wd)
		}
	}
}

func (w *sourceWatch) emit(change Change) {
	select {
	case w.changes <- change:
	default:
		for len(w.changes) > 0 {
			select {
			case <-w.changes:
			default:
			}
		}
		w.changes <- Change{Kind: "resync"}
	}
}

func (w *sourceWatch) reconcile(ctx context.Context) bool {
	for wd := range w.directories {
		w.inotifyRm(wd)
	}
	clear(w.directories)
	clear(w.paths)
	err := w.addSubtree(ctx, "", false)
	w.emit(Change{Kind: "resync"})
	return err == nil
}

func (w *sourceWatch) run(ctx context.Context) {
	defer w.source.watchers.Done()
	defer close(w.changes)
	closeFile := sync.OnceFunc(func() { _ = w.file.Close() })
	defer closeFile()
	defer context.AfterFunc(ctx, closeFile)()
	defer context.AfterFunc(w.source.ctx, closeFile)()

	buf := make([]byte, 64<<10)
	for {
		n, err := w.file.Read(buf)
		if err != nil {
			if ctx.Err() == nil && w.source.ctx.Err() == nil {
				w.emit(Change{Kind: "resync"})
			}
			return
		}
		for off := 0; off+unix.SizeofInotifyEvent <= n; {
			wd := int(int32(binary.NativeEndian.Uint32(buf[off:])))
			mask := binary.NativeEndian.Uint32(buf[off+4:])
			end := off + unix.SizeofInotifyEvent + int(binary.NativeEndian.Uint32(buf[off+12:]))
			if end > n {
				w.emit(Change{Kind: "resync"})
				return
			}
			name := strings.TrimRight(string(buf[off+unix.SizeofInotifyEvent:end]), "\x00")
			off = end
			if mask&unix.IN_Q_OVERFLOW != 0 {
				if !w.reconcile(ctx) {
					return
				}
				continue
			}
			if mask&unix.IN_IGNORED != 0 {
				w.forgetWatch(wd)
				continue
			}
			dir, known := w.directories[wd]
			if !known {
				continue
			}
			res := path.Join(dir, name)
			if res == "." {
				res = ""
			}
			if excludedWatchPath(res) {
				continue
			}
			kind := "updated"
			if mask&(unix.IN_CREATE|unix.IN_MOVED_TO) != 0 {
				kind = "added"
			} else if mask&(unix.IN_DELETE|unix.IN_MOVED_FROM|unix.IN_DELETE_SELF) != 0 {
				kind = "deleted"
			}
			switch {
			case mask&unix.IN_MOVE_SELF != 0 || (mask&unix.IN_ISDIR != 0 && mask&(unix.IN_MOVED_FROM|unix.IN_MOVED_TO) != 0):
				if !w.reconcile(ctx) {
					return
				}
			case mask&unix.IN_DELETE_SELF != 0:
				if dir == "" {
					if !w.reconcile(ctx) {
						return
					}
				} else {
					w.removeSubtreeWatches(dir)
				}
			case mask&unix.IN_ISDIR != 0 && mask&unix.IN_CREATE != 0:
				if err := w.addSubtree(ctx, res, true); err != nil && !isIgnorableChildWatchError(err) {
					if ctx.Err() == nil {
						w.emit(Change{Kind: "resync"})
					}
					return
				}
			case mask&unix.IN_ISDIR != 0 && mask&unix.IN_DELETE != 0:
				w.removeSubtreeWatches(res)
			}
			w.emit(Change{Path: res, Kind: kind})
		}
	}
}
