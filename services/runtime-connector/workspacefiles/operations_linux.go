package workspacefiles

import (
	"errors"
	"os"
	"path"

	"golang.org/x/sys/unix"
)

func parentPath(name string) string {
	parent := path.Dir(name)
	if parent == "." {
		return ""
	}
	return parent
}

func (source *Source) withWriteLock(fn func() error) error {
	source.life.RLock()
	defer source.life.RUnlock()
	source.writes.Lock()
	defer source.writes.Unlock()
	return fn()
}

func (source *Source) Mkdir(name string) error {
	return source.withWriteLock(func() error {
		if name == "" || !validPath(name) {
			return ErrPath
		}
		if _, err := source.statPath(parentPath(name)); err != nil {
			return err
		}
		if err := source.root.Mkdir(name, 0755); err != nil {
			if !errors.Is(err, os.ErrExist) {
				return mapRootErr(err)
			}
			stat, statErr := source.statPath(name)
			if statErr != nil {
				return statErr
			}
			if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
				return ErrConflict
			}
		} else if os.Geteuid() == 0 && (source.rootUID != 0 || source.rootGID != 0) {
			if err := source.root.Lchown(name, int(source.rootUID), int(source.rootGID)); err != nil {
				return mapRootErr(err)
			}
		}
		return nil
	})
}

func (source *Source) Rename(name, destination string, overwrite bool) error {
	return source.withWriteLock(func() error {
		if name == "" || destination == "" || !validPath(name) || !validPath(destination) {
			return ErrPath
		}
		if _, err := source.statPath(name); err != nil {
			return err
		}
		if name == destination {
			return nil
		}
		if _, err := source.statPath(parentPath(destination)); err != nil {
			return err
		}
		// Do not replace a protected link, special file or nested mount either.
		if _, err := source.statPath(destination); err == nil {
			if !overwrite {
				return ErrConflict
			}
		} else if !errors.Is(err, unix.ENOENT) {
			return err
		}
		if err := source.root.Rename(name, destination); err != nil {
			if errors.Is(err, unix.EEXIST) || errors.Is(err, unix.ENOTEMPTY) {
				return ErrConflict
			}
			return mapRootErr(err)
		}
		return nil
	})
}

// Bound and validate the whole tree before deleting anything. A protected child
// rejects the operation rather than silently removing Git metadata or links.
func (source *Source) validateRemoval(name string, depth int, count *int) error {
	if depth > 64 || *count >= maxDirectoryEntries {
		return ErrTooLarge
	}
	file, stat, err := source.descriptor(name)
	if err != nil {
		return err
	}
	*count++
	if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
		file.Close()
		return nil
	}
	children, err := readDirBounded(file)
	file.Close()
	if err != nil {
		return err
	}
	if len(children)+*count > maxDirectoryEntries {
		return ErrTooLarge
	}
	for _, child := range children {
		if err := source.validateRemoval(path.Join(name, child.Name()), depth+1, count); err != nil {
			return err
		}
	}
	return nil
}

func (source *Source) Delete(name string, recursive bool) error {
	return source.withWriteLock(func() error {
		if name == "" || !validPath(name) {
			return ErrPath
		}
		if recursive {
			count := 0
			if err := source.validateRemoval(name, 0, &count); err != nil {
				return err
			}
			return mapRootErr(source.root.RemoveAll(name))
		}
		if _, err := source.statPath(name); err != nil {
			return err
		}
		if err := source.root.Remove(name); err != nil {
			if errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST) {
				return ErrConflict
			}
			return mapRootErr(err)
		}
		return nil
	})
}
