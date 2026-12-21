package workspacefiles

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

const (
	MaxFileBytes        = 32 << 20
	maxPathBytes        = 4096
	maxDirectoryEntries = 10_000
	savePrefix          = ".kabiro-save-"
)

var (
	ErrPath     = errors.New("source path is not accessible")
	ErrConflict = errors.New("source changed; keep the editor buffer and reload or resolve the conflict")
	ErrTooLarge = errors.New("source operation exceeds its size limit")
)

type Metadata struct {
	Name  string `json:"name,omitempty"`
	Kind  string `json:"kind"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
	Ctime int64  `json:"ctime"`
}

type File struct {
	Metadata
	Content []byte `json:"content,omitempty"`
	Version string `json:"version"`
}

type Source struct {
	root             *os.Root
	rootUID, rootGID uint32
	life             sync.RWMutex
	writes           sync.Mutex
	ctx              context.Context
	cancel           context.CancelFunc
	watchers         sync.WaitGroup
}

func Open(checkout string) (*Source, error) {
	var st unix.Stat_t
	if err := unix.Lstat(checkout, &st); err != nil {
		return nil, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return nil, ErrPath
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Source{root: root, rootUID: st.Uid, rootGID: st.Gid, ctx: ctx, cancel: cancel}, nil
}

func (s *Source) Close() error {
	s.life.Lock()
	if s.root == nil {
		s.life.Unlock()
		s.watchers.Wait()
		return nil
	}
	s.cancel()
	err := s.root.Close()
	s.root = nil
	s.life.Unlock()
	s.watchers.Wait()
	return err
}

func validPath(name string) bool {
	if len(name) > maxPathBytes || strings.ContainsAny(name, "\x00\\") || strings.HasPrefix(name, "/") {
		return false
	}
	if name == "" {
		return true
	}
	if path.Clean(name) != name || name == "." || name == ".." || strings.HasPrefix(name, "../") {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == ".git" || strings.HasPrefix(part, savePrefix) {
			return false
		}
	}
	return true
}

func isPlainMode(mode uint32) bool {
	k := mode & unix.S_IFMT
	return k == unix.S_IFDIR || k == unix.S_IFREG
}

func isPlainEntry(d fs.DirEntry) bool {
	typ := d.Type()
	return typ&fs.ModeSymlink == 0 && (d.IsDir() || typ.IsRegular())
}

func mapRootErr(err error) error {
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || (err != nil && strings.Contains(err.Error(), "escapes from parent")) {
		return ErrPath
	}
	return err
}

func versionOf(st unix.Stat_t) string {
	return fmt.Sprintf("v1:%d:%d:%d", st.Mtim.Nano(), st.Size, st.Ino)
}

func metadata(st unix.Stat_t) Metadata {
	kind := "file"
	if uint32(st.Mode)&unix.S_IFMT == unix.S_IFDIR {
		kind = "directory"
	}
	return Metadata{Kind: kind, Size: st.Size, Mtime: st.Mtim.Nano() / 1e6, Ctime: st.Ctim.Nano() / 1e6}
}

func excludedWatchPath(name string) bool {
	if !validPath(name) {
		return true
	}
	for part := range strings.SplitSeq(name, "/") {
		switch part {
		case "node_modules", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__", ".cache", "coverage":
			return true
		}
	}
	return false
}

func (s *Source) descriptor(name string) (*os.File, unix.Stat_t, error) {
	if s.root == nil {
		return nil, unix.Stat_t{}, os.ErrClosed
	}
	if !validPath(name) {
		return nil, unix.Stat_t{}, ErrPath
	}
	rel := name
	if rel == "" {
		rel = "."
	}
	file, err := s.root.OpenFile(rel, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, unix.Stat_t{}, mapRootErr(err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &st); err != nil || !isPlainMode(uint32(st.Mode)) {
		_ = file.Close()
		if err != nil {
			return nil, st, err
		}
		return nil, st, ErrPath
	}
	return file, st, nil
}

func (s *Source) statPath(name string) (unix.Stat_t, error) {
	f, st, err := s.descriptor(name)
	if err == nil {
		_ = f.Close()
	}
	return st, err
}

func (s *Source) withWriteLock(fn func() error) error {
	s.life.RLock()
	defer s.life.RUnlock()
	if s.root == nil {
		return os.ErrClosed
	}
	s.writes.Lock()
	defer s.writes.Unlock()
	return fn()
}

func (s *Source) Stat(name string) (Metadata, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	st, err := s.statPath(name)
	if err != nil {
		return Metadata{}, err
	}
	return metadata(st), nil
}

func (s *Source) openRegular(name string) (*os.File, unix.Stat_t, error) {
	f, st, err := s.descriptor(name)
	if err != nil {
		return nil, unix.Stat_t{}, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		_ = f.Close()
		return nil, unix.Stat_t{}, unix.EISDIR
	}
	if st.Size > MaxFileBytes {
		_ = f.Close()
		return nil, unix.Stat_t{}, ErrTooLarge
	}
	return f, st, nil
}

func (s *Source) OpenRead(name string) (*os.File, Metadata, string, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	f, st, err := s.openRegular(name)
	if err != nil {
		return nil, Metadata{}, "", err
	}
	return f, metadata(st), versionOf(st), nil
}

func (s *Source) readBytes(name string) ([]byte, unix.Stat_t, error) {
	f, st, err := s.openRegular(name)
	if err != nil {
		return nil, unix.Stat_t{}, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return nil, unix.Stat_t{}, err
	}
	if len(data) > MaxFileBytes {
		return nil, unix.Stat_t{}, ErrTooLarge
	}
	return data, st, nil
}

func (s *Source) List(name string) ([]Metadata, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	f, st, err := s.descriptor(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return nil, unix.ENOTDIR
	}
	entries, err := f.ReadDir(maxDirectoryEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(entries) > maxDirectoryEntries {
		return nil, ErrTooLarge
	}
	res := make([]Metadata, 0, len(entries))
	for _, entry := range entries {
		en := entry.Name()
		var child unix.Stat_t
		if !validPath(path.Join(name, en)) || unix.Fstatat(int(f.Fd()), en, &child, unix.AT_SYMLINK_NOFOLLOW) != nil || !isPlainMode(uint32(child.Mode)) {
			continue
		}
		item := metadata(child)
		item.Name = en
		res = append(res, item)
	}
	return res, nil
}

func (s *Source) WriteStream(name string, body io.Reader, observed string) (File, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	if s.root == nil {
		return File{}, os.ErrClosed
	}
	if name == "" || !validPath(name) {
		return File{}, ErrPath
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return File{}, err
	}
	parent := path.Dir(name)
	if parent == "." {
		parent = ""
	}
	tmp := path.Join(parent, savePrefix+hex.EncodeToString(rnd[:]))
	out, err := s.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return File{}, mapRootErr(err)
	}
	keepTmp := false
	defer func() {
		if !keepTmp {
			_ = s.root.Remove(tmp)
		}
	}()
	defer out.Close()
	if n, err := io.Copy(out, io.LimitReader(body, MaxFileBytes+1)); err != nil {
		return File{}, err
	} else if n > MaxFileBytes {
		return File{}, ErrTooLarge
	}

	s.writes.Lock()
	defer s.writes.Unlock()
	mode := os.FileMode(0644)
	if observed != "" {
		f, st, err := s.openRegular(name)
		if err != nil {
			if errors.Is(err, unix.ENOENT) {
				return File{}, ErrConflict
			}
			return File{}, err
		}
		_ = f.Close()
		if versionOf(st) != observed {
			return File{}, ErrConflict
		}
		mode = os.FileMode(st.Mode & 0777)
	}
	if err := out.Chmod(mode); err != nil {
		return File{}, err
	}
	if os.Geteuid() == 0 && (s.rootUID != 0 || s.rootGID != 0) {
		if err := out.Chown(int(s.rootUID), int(s.rootGID)); err != nil {
			return File{}, err
		}
	}
	if observed != "" {
		if err := s.root.Rename(tmp, name); err != nil {
			return File{}, mapRootErr(err)
		}
	} else {
		if err := s.root.Link(tmp, name); err != nil {
			if errors.Is(err, os.ErrExist) {
				if cur, st, rErr := s.readBytes(name); rErr == nil {
					if written, tErr := s.root.ReadFile(tmp); tErr == nil && bytes.Equal(cur, written) {
						return File{Metadata: metadata(st), Version: versionOf(st)}, nil
					}
				}
				return File{}, ErrConflict
			}
			return File{}, mapRootErr(err)
		}
		_ = s.root.Remove(tmp)
	}
	keepTmp = true
	var wst unix.Stat_t
	if err := unix.Fstat(int(out.Fd()), &wst); err != nil {
		return File{}, err
	}
	return File{Metadata: metadata(wst), Version: versionOf(wst)}, nil
}

func (s *Source) Mkdir(name string) error {
	return s.withWriteLock(func() error {
		if name == "" || !validPath(name) {
			return ErrPath
		}
		if err := s.root.Mkdir(name, 0755); err != nil {
			if !errors.Is(err, os.ErrExist) {
				return mapRootErr(err)
			}
			if st, sErr := s.statPath(name); sErr != nil {
				return sErr
			} else if st.Mode&unix.S_IFMT != unix.S_IFDIR {
				return ErrConflict
			}
		} else if os.Geteuid() == 0 && (s.rootUID != 0 || s.rootGID != 0) {
			return mapRootErr(s.root.Lchown(name, int(s.rootUID), int(s.rootGID)))
		}
		return nil
	})
}

func (s *Source) Rename(name, dst string, overwrite bool) error {
	return s.withWriteLock(func() error {
		if name == "" || dst == "" || !validPath(name) || !validPath(dst) {
			return ErrPath
		}
		if _, err := s.statPath(name); err != nil {
			return err
		}
		if name == dst {
			return nil
		}
		if !overwrite {
			if _, err := s.statPath(dst); err == nil {
				return ErrConflict
			} else if !errors.Is(err, unix.ENOENT) {
				return err
			}
		}
		if err := s.root.Rename(name, dst); err != nil {
			if errors.Is(err, unix.EEXIST) || errors.Is(err, unix.ENOTEMPTY) {
				return ErrConflict
			}
			return mapRootErr(err)
		}
		return nil
	})
}

func (s *Source) Delete(name string, recursive bool) error {
	return s.withWriteLock(func() error {
		if name == "" || !validPath(name) {
			return ErrPath
		}
		if recursive {
			if _, err := s.statPath(name); err != nil {
				return err
			}
			count := 0
			if err := fs.WalkDir(s.root.FS(), name, func(p string, d fs.DirEntry, wErr error) error {
				if wErr != nil {
					return mapRootErr(wErr)
				}
				if !validPath(p) || !isPlainEntry(d) {
					return ErrPath
				}
				if count++; count > maxDirectoryEntries || strings.Count(p, "/") > 64 {
					return ErrTooLarge
				}
				return nil
			}); err != nil {
				return err
			}
			return mapRootErr(s.root.RemoveAll(name))
		}
		if err := s.root.Remove(name); err != nil {
			if errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST) {
				return ErrConflict
			}
			return mapRootErr(err)
		}
		return nil
	})
}
