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
		directory, _, err := source.descriptor(parentPath(name))
		if err != nil {
			return err
		}
		defer directory.Close()
		if err := source.root.Mkdir(name, 0755); err != nil {
			if !errors.Is(err, os.ErrExist) {
				return err
			}
			existing, stat, err := source.descriptor(name)
			if err != nil {
				return err
			}
			existing.Close()
			if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
				return ErrConflict
			}
		}
		return directory.Sync()
	})
}

func (source *Source) Rename(name, destination string, overwrite bool) error {
	return source.withWriteLock(func() error {
		if name == "" || destination == "" || !validPath(name) || !validPath(destination) {
			return ErrPath
		}
		original, _, err := source.descriptor(name)
		if err != nil {
			return err
		}
		defer original.Close()
		if name == destination {
			return nil
		}
		from, _, err := source.descriptor(parentPath(name))
		if err != nil {
			return err
		}
		defer from.Close()
		to, _, err := source.descriptor(parentPath(destination))
		if err != nil {
			return err
		}
		defer to.Close()
		// Do not replace a protected link, special file or nested mount either.
		existing, _, err := source.descriptor(destination)
		if err == nil {
			existing.Close()
			if !overwrite {
				return ErrConflict
			}
		} else if !errors.Is(err, unix.ENOENT) {
			return err
		}
		if overwrite {
			err = source.root.Rename(name, destination)
		} else {
			err = unix.Renameat2(int(from.Fd()), path.Base(name), int(to.Fd()), path.Base(destination), unix.RENAME_NOREPLACE)
		}
		if err != nil {
			if errors.Is(err, unix.EEXIST) || errors.Is(err, unix.ENOTEMPTY) {
				return ErrConflict
			}
			return err
		}
		if err := from.Sync(); err != nil {
			return err
		}
		if parentPath(name) == parentPath(destination) {
			return nil
		}
		return to.Sync()
	})
}

type removal struct {
	name string
	stat unix.Stat_t
}

// Bound and validate the whole tree before deleting anything. A protected child
// rejects the operation rather than silently removing Git metadata or links.
func (source *Source) planRemoval(name string, recursive bool, depth int, entries *[]removal) error {
	if depth > 64 || len(*entries) >= maxDirectoryEntries {
		return ErrTooLarge
	}
	file, stat, err := source.descriptor(name)
	if err != nil {
		return err
	}
	defer file.Close()
	if stat.Mode&unix.S_IFMT == unix.S_IFDIR && recursive {
		children, err := readDirBounded(file)
		if err != nil {
			return err
		}
		if len(children)+len(*entries) > maxDirectoryEntries {
			return ErrTooLarge
		}
		for _, child := range children {
			if err := source.planRemoval(path.Join(name, child.Name()), true, depth+1, entries); err != nil {
				return err
			}
		}
	}
	if len(*entries) >= maxDirectoryEntries {
		return ErrTooLarge
	}
	*entries = append(*entries, removal{name: name, stat: stat})
	return nil
}

func (source *Source) Delete(name string, recursive bool) error {
	return source.withWriteLock(func() (retErr error) {
		if name == "" || !validPath(name) {
			return ErrPath
		}
		entries := make([]removal, 0)
		if err := source.planRemoval(name, recursive, 0, &entries); err != nil {
			return err
		}
		dirtyParents := make(map[string]struct{})
		defer func() {
			for dirPath := range dirtyParents {
				dir, _, err := source.descriptor(dirPath)
				if err != nil {
					if !errors.Is(err, unix.ENOENT) && retErr == nil {
						retErr = err
					}
					continue
				}
				err = dir.Sync()
				dir.Close()
				if err != nil && retErr == nil {
					retErr = err
				}
			}
		}()

		for _, entry := range entries {
			current, stat, err := source.descriptor(entry.name)
			if err != nil {
				return err
			}
			current.Close()
			if stat.Ino != entry.stat.Ino || stat.Dev != entry.stat.Dev || stat.Mode != entry.stat.Mode {
				return ErrConflict
			}
			if err := source.root.Remove(entry.name); err != nil {
				if errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST) {
					return ErrConflict
				}
				return err
			}
			dirtyParents[parentPath(entry.name)] = struct{}{}
			if stat.Mode&unix.S_IFMT == unix.S_IFDIR {
				delete(dirtyParents, entry.name)
			}
		}
		return nil
	})
}
