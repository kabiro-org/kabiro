package workspacefiles

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path"
	"strings"

	"golang.org/x/sys/unix"
)

const maxWatchDirectories = 2048
const watchQueue = 64
const watchMask = unix.IN_CREATE | unix.IN_MODIFY | unix.IN_CLOSE_WRITE | unix.IN_DELETE |
	unix.IN_MOVED_FROM | unix.IN_MOVED_TO | unix.IN_MOVE_SELF | unix.IN_DELETE_SELF

type Change struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

type sourceWatch struct {
	source      *Source
	fd          int
	directories map[int]string
	paths       map[string]int
	changes     chan Change
}

// Watch observes the canonical source locally. It never scans file contents or
// polls repositories. Overflow and directory move events request reconciliation.
func (source *Source) Watch(ctx context.Context) (<-chan Change, error) {
	source.life.RLock()
	if source.root == nil {
		source.life.RUnlock()
		return nil, os.ErrClosed
	}
	source.watchers.Add(1)
	source.life.RUnlock()
	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		source.watchers.Done()
		return nil, err
	}
	watch := &sourceWatch{
		source:      source,
		fd:          fd,
		directories: make(map[int]string),
		paths:       make(map[string]int),
		changes:     make(chan Change, watchQueue),
	}
	if err := watch.addTree(ctx, ""); err != nil {
		_ = unix.Close(fd)
		source.watchers.Done()
		return nil, err
	}
	go watch.run(ctx)
	return watch.changes, nil
}

func isExcludedWatchSegment(part string) bool {
	switch part {
	case "node_modules", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__", ".cache", "coverage":
		return true
	default:
		return false
	}
}

func excludedWatchPath(name string) bool {
	if !validPath(name) {
		return true
	}
	for len(name) > 0 {
		part, rest, found := strings.Cut(name, "/")
		if isExcludedWatchSegment(part) {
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

func (watch *sourceWatch) addDirWatch(name string) error {
	watch.source.life.RLock()
	defer watch.source.life.RUnlock()
	file, stat, err := watch.source.descriptor(name)
	if err != nil {
		return err
	}
	defer file.Close()
	if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
		return unix.ENOTDIR
	}
	if _, exists := watch.paths[name]; !exists && len(watch.directories) >= maxWatchDirectories {
		return ErrTooLarge
	}
	wd, err := unix.InotifyAddWatch(watch.fd, fmt.Sprintf("/proc/self/fd/%d", file.Fd()), watchMask)
	if err != nil {
		return err
	}
	if oldName, exists := watch.directories[wd]; exists && oldName != name {
		delete(watch.paths, oldName)
	}
	if oldWd, exists := watch.paths[name]; exists && oldWd != wd {
		_, _ = unix.InotifyRmWatch(watch.fd, uint32(oldWd))
		delete(watch.directories, oldWd)
	}
	watch.directories[wd] = name
	watch.paths[name] = wd
	return nil
}

func (watch *sourceWatch) addTree(ctx context.Context, name string) error {
	return watch.addSubtree(ctx, name, false)
}

func (watch *sourceWatch) addSubtree(ctx context.Context, name string, emitAdded bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := watch.addDirWatch(name); err != nil {
		return err
	}
	entries, err := watch.source.List(name)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		child := path.Join(name, entry.Name)
		if excludedWatchPath(child) {
			continue
		}
		if entry.Kind == "directory" {
			if err := watch.addSubtree(ctx, child, emitAdded); err != nil && !isIgnorableChildWatchError(err) {
				return err
			}
		}
		if emitAdded {
			watch.emit(Change{Path: child, Kind: "added"})
		}
	}
	return nil
}

func (watch *sourceWatch) forgetWatch(wd int) {
	if dir, ok := watch.directories[wd]; ok {
		delete(watch.directories, wd)
		if watch.paths[dir] == wd {
			delete(watch.paths, dir)
		}
	}
}

func (watch *sourceWatch) removeSubtreeWatches(prefix string) {
	if prefix == "" {
		return
	}
	childPrefix := prefix + "/"
	for wd, dir := range watch.directories {
		if dir == prefix || strings.HasPrefix(dir, childPrefix) {
			_, _ = unix.InotifyRmWatch(watch.fd, uint32(wd))
			watch.forgetWatch(wd)
		}
	}
}

func (watch *sourceWatch) emit(change Change) {
	select {
	case watch.changes <- change:
	default:
		// A slow reader gets one explicit resync, not an unbounded backlog or
		// an apparently complete stream with silently dropped changes.
		for len(watch.changes) > 0 {
			select {
			case <-watch.changes:
			default:
			}
		}
		watch.changes <- Change{Kind: "resync"}
	}
}

func (watch *sourceWatch) reconcile(ctx context.Context) error {
	for wd := range watch.directories {
		_, _ = unix.InotifyRmWatch(watch.fd, uint32(wd))
	}
	clear(watch.directories)
	clear(watch.paths)
	if err := watch.addTree(ctx, ""); err != nil {
		return err
	}
	watch.emit(Change{Kind: "resync"})
	return nil
}

func (watch *sourceWatch) run(ctx context.Context) {
	defer watch.source.watchers.Done()
	defer close(watch.changes)
	defer func() { _ = unix.Close(watch.fd) }()
	var wakePipe [2]int
	hasWakePipe := unix.Pipe2(wakePipe[:], unix.O_CLOEXEC|unix.O_NONBLOCK) == nil
	stopWake := make(chan struct{})
	if hasWakePipe {
		defer func() { _ = unix.Close(wakePipe[0]) }()
		go func() {
			defer func() { _ = unix.Close(wakePipe[1]) }()
			select {
			case <-ctx.Done():
			case <-watch.source.closed:
			case <-stopWake:
			}
		}()
		defer close(stopWake)
	}
	reconcileOrAbort := func() bool {
		if watch.reconcile(ctx) != nil {
			watch.emit(Change{Kind: "resync"})
			return false
		}
		return true
	}
	buffer := make([]byte, 64<<10)
	for {
		select {
		case <-ctx.Done():
			return
		case <-watch.source.closed:
			return
		default:
		}
		var err error
		if hasWakePipe {
			fds := []unix.PollFd{
				{Fd: int32(watch.fd), Events: unix.POLLIN},
				{Fd: int32(wakePipe[0]), Events: unix.POLLIN},
			}
			_, err = unix.Poll(fds, -1)
			if err == nil && fds[1].Revents&(unix.POLLIN|unix.POLLHUP|unix.POLLERR) != 0 {
				return
			}
		} else {
			_, err = unix.Poll([]unix.PollFd{{Fd: int32(watch.fd), Events: unix.POLLIN}}, 100)
		}
		if err != nil {
			if errors.Is(err, unix.EINTR) {
				continue
			}
			watch.emit(Change{Kind: "resync"})
			return
		}
		count, err := unix.Read(watch.fd, buffer)
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			watch.emit(Change{Kind: "resync"})
			return
		}
		for offset := 0; offset+unix.SizeofInotifyEvent <= count; {
			wd := int(int32(binary.NativeEndian.Uint32(buffer[offset:])))
			mask := binary.NativeEndian.Uint32(buffer[offset+4:])
			length := int(binary.NativeEndian.Uint32(buffer[offset+12:]))
			end := offset + unix.SizeofInotifyEvent + length
			if end > count {
				watch.emit(Change{Kind: "resync"})
				return
			}
			name := strings.TrimRight(string(buffer[offset+unix.SizeofInotifyEvent:end]), "\x00")
			offset = end
			if mask&unix.IN_Q_OVERFLOW != 0 {
				if !reconcileOrAbort() {
					return
				}
				continue
			}
			if mask&unix.IN_IGNORED != 0 {
				watch.forgetWatch(wd)
				continue
			}
			directory, known := watch.directories[wd]
			if !known {
				continue
			}
			resource := path.Join(directory, name)
			if resource == "." {
				resource = ""
			}
			if excludedWatchPath(resource) {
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
				if !reconcileOrAbort() {
					return
				}
			case mask&unix.IN_DELETE_SELF != 0:
				if directory == "" {
					if !reconcileOrAbort() {
						return
					}
				} else {
					watch.removeSubtreeWatches(directory)
				}
			case mask&unix.IN_ISDIR != 0 && mask&unix.IN_CREATE != 0:
				if err := watch.addSubtree(ctx, resource, true); err != nil && !isIgnorableChildWatchError(err) {
					if ctx.Err() != nil {
						return
					}
					watch.emit(Change{Kind: "resync"})
					return
				}
			case mask&unix.IN_ISDIR != 0 && mask&unix.IN_DELETE != 0:
				watch.removeSubtreeWatches(resource)
			}
			watch.emit(Change{Path: resource, Kind: kind})
		}
	}
}
