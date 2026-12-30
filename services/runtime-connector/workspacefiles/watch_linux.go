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

const watchMask = unix.IN_CREATE | unix.IN_MODIFY | unix.IN_CLOSE_WRITE | unix.IN_DELETE |
	unix.IN_MOVED_FROM | unix.IN_MOVED_TO | unix.IN_MOVE_SELF | unix.IN_DELETE_SELF

type Change struct {
	Path  string `json:"path"`
	Kind  string `json:"kind"`
	IsDir bool   `json:"isDir,omitempty"`
}

type sourceWatch struct {
	source      *Source
	file        *os.File
	raw         syscall.RawConn
	directories map[int]string
	changes     chan Change
}

func (s *Source) Watch(ctx context.Context) (<-chan Change, error) {
	if s.ctx.Err() != nil {
		return nil, os.ErrClosed
	}
	s.watchers.Add(1)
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
	w := &sourceWatch{source: s, file: f, raw: raw, directories: map[int]string{}, changes: make(chan Change, 64)}
	if err := w.addSubtree(ctx, "", false); err != nil {
		_ = f.Close()
		s.watchers.Done()
		return nil, err
	}
	go w.run(ctx)
	return w.changes, nil
}

func (w *sourceWatch) rmWatch(wd int) {
	_ = w.raw.Control(func(fd uintptr) { _, _ = unix.InotifyRmWatch(int(fd), uint32(wd)) })
	delete(w.directories, wd)
}

func ignorableWatchErr(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, ErrPath)
}

func (w *sourceWatch) addDirWatch(name string) error {
	f, st, err := w.source.descriptor(name)
	if err != nil {
		return err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return unix.ENOTDIR
	}
	if len(w.directories) >= 2048 {
		return ErrTooLarge
	}
	var wd int
	if cErr := w.raw.Control(func(fd uintptr) {
		wd, err = unix.InotifyAddWatch(int(fd), fmt.Sprintf("/proc/self/fd/%d", f.Fd()), watchMask)
	}); cErr != nil {
		return cErr
	}
	if err != nil {
		return err
	}
	for oldWd, dir := range w.directories {
		if dir == name && oldWd != wd {
			w.rmWatch(oldWd)
		}
	}
	w.directories[wd] = name
	return nil
}

func (w *sourceWatch) addSubtree(ctx context.Context, name string, emitAdded bool) error {
	if name != "" && strings.Count(name, "/") >= 64 {
		w.emit(Change{Kind: "resync"})
		return nil
	}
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
			if err := w.addSubtree(ctx, child, emitAdded); err != nil && !ignorableWatchErr(err) {
				return err
			}
		}
		if emitAdded {
			w.emit(Change{Path: child, Kind: "added", IsDir: entry.Kind == "directory"})
		}
	}
	return nil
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
		w.rmWatch(wd)
	}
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
				delete(w.directories, wd)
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
				if dir == "" && !w.reconcile(ctx) {
					return
				}
				for k, d := range w.directories {
					if dir != "" && (d == dir || strings.HasPrefix(d, dir+"/")) {
						w.rmWatch(k)
					}
				}
			case mask&unix.IN_ISDIR != 0 && mask&unix.IN_CREATE != 0:
				if err := w.addSubtree(ctx, res, true); err != nil && !ignorableWatchErr(err) {
					if ctx.Err() == nil {
						w.emit(Change{Kind: "resync"})
					}
					return
				}
			case mask&unix.IN_ISDIR != 0 && mask&unix.IN_DELETE != 0:
				for k, d := range w.directories {
					if res != "" && (d == res || strings.HasPrefix(d, res+"/")) {
						w.rmWatch(k)
					}
				}
			}
			w.emit(Change{Path: res, Kind: kind, IsDir: mask&unix.IN_ISDIR != 0})
		}
	}
}
