// Package workspacefiles provides source access without starting an execution runtime.
package workspacefiles

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"sync"
	"syscall"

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
	rootDir          *os.File
	rootDev          uint64
	rootUID, rootGID uint32
	life             sync.RWMutex
	writes           sync.Mutex
	ctx              context.Context
	cancel           context.CancelFunc
	watchers         sync.WaitGroup
}

func Open(checkout string) (*Source, error) {
	info, err := os.Lstat(checkout)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, ErrPath
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return nil, err
	}
	rootDir, err := root.Open(".")
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	var st unix.Stat_t
	if err := unix.Fstat(int(rootDir.Fd()), &st); err != nil {
		_ = rootDir.Close()
		_ = root.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Source{root: root, rootDir: rootDir, rootDev: uint64(st.Dev), rootUID: st.Uid, rootGID: st.Gid, ctx: ctx, cancel: cancel}, nil
}

func (s *Source) Close() error {
	s.life.Lock()
	if s.root == nil {
		s.life.Unlock()
		s.watchers.Wait()
		return nil
	}
	s.cancel()
	_ = s.rootDir.Close()
	err := s.root.Close()
	s.root, s.rootDir = nil, nil
	s.life.Unlock()
	s.watchers.Wait()
	return err
}

func parentPath(name string) string {
	if p := path.Dir(name); p != "." {
		return p
	}
	return ""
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
	for _, part := range strings.Split(name, "/") {
		if part == ".git" || strings.HasPrefix(part, savePrefix) {
			return false
		}
	}
	return true
}

func (s *Source) checkStat(st unix.Stat_t) error {
	kind := st.Mode & unix.S_IFMT
	if uint64(st.Dev) != s.rootDev || (kind != unix.S_IFDIR && (kind != unix.S_IFREG || st.Nlink != 1)) {
		return ErrPath
	}
	return nil
}

func (s *Source) checkDirEntry(d fs.DirEntry) (bool, error) {
	if typ := d.Type(); typ&fs.ModeSymlink != 0 || (!d.IsDir() && !typ.IsRegular()) {
		return false, nil
	}
	info, err := d.Info()
	if err != nil {
		return false, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && uint64(st.Dev) == s.rootDev && (d.IsDir() || st.Nlink == 1), nil
}

func mapRootErr(err error) error {
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || (err != nil && strings.Contains(err.Error(), "escapes from parent")) {
		return ErrPath
	}
	return err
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
	var file *os.File
	fd, err := unix.Openat2(int(s.rootDir.Fd()), rel, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_NONBLOCK | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	})
	if err == nil {
		file = os.NewFile(uintptr(fd), rel)
	} else if errors.Is(err, unix.ENOSYS) {
		file, err = s.root.OpenFile(rel, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	}
	if err != nil {
		return nil, unix.Stat_t{}, mapRootErr(err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &st); err != nil {
		file.Close()
		return nil, st, err
	}
	if err := s.checkStat(st); err != nil {
		file.Close()
		return nil, st, err
	}
	return file, st, nil
}

func (s *Source) statPath(name string) (unix.Stat_t, error) {
	f, st, err := s.descriptor(name)
	if err != nil {
		return unix.Stat_t{}, err
	}
	f.Close()
	return st, nil
}

func metadata(st unix.Stat_t) Metadata {
	kind := "file"
	if st.Mode&unix.S_IFMT == unix.S_IFDIR {
		kind = "directory"
	}
	return Metadata{Kind: kind, Size: st.Size, Mtime: st.Mtim.Nano() / 1e6, Ctime: st.Ctim.Nano() / 1e6}
}

func (s *Source) withWriteLock(fn func() error) error {
	s.life.RLock()
	defer s.life.RUnlock()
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

func (s *Source) Read(name string) (File, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	f, _, err := s.read(name)
	return f, err
}

// OpenRead opens a regular file beneath root, computes its streaming SHA-256 version,
// and rewinds the descriptor to offset 0 so callers can stream up to MaxFileBytes without buffering.
func (s *Source) OpenRead(name string) (*os.File, Metadata, string, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	f, st, err := s.descriptor(name)
	if err != nil {
		return nil, Metadata{}, "", err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		_ = f.Close()
		return nil, Metadata{}, "", unix.EISDIR
	}
	if st.Size > MaxFileBytes {
		_ = f.Close()
		return nil, Metadata{}, "", ErrTooLarge
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		_ = f.Close()
		return nil, Metadata{}, "", err
	}
	if n > MaxFileBytes {
		_ = f.Close()
		return nil, Metadata{}, "", ErrTooLarge
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		_ = f.Close()
		return nil, Metadata{}, "", err
	}
	meta := metadata(st)
	meta.Size = n
	return f, meta, hex.EncodeToString(h.Sum(nil)), nil
}

func (s *Source) readBytes(name string) ([]byte, unix.Stat_t, error) {
	f, st, err := s.descriptor(name)
	if err != nil {
		return nil, unix.Stat_t{}, err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, unix.Stat_t{}, unix.EISDIR
	}
	if st.Size > MaxFileBytes {
		return nil, unix.Stat_t{}, ErrTooLarge
	}
	var buf bytes.Buffer
	buf.Grow(int(st.Size) + 1)
	if _, err := io.Copy(&buf, io.LimitReader(f, MaxFileBytes+1)); err != nil {
		return nil, unix.Stat_t{}, err
	}
	if buf.Len() > MaxFileBytes {
		return nil, unix.Stat_t{}, ErrTooLarge
	}
	return buf.Bytes(), st, nil
}

func (s *Source) read(name string) (File, unix.Stat_t, error) {
	content, st, err := s.readBytes(name)
	if err != nil {
		return File{}, unix.Stat_t{}, err
	}
	sum := sha256.Sum256(content)
	return File{Metadata: metadata(st), Content: content, Version: hex.EncodeToString(sum[:])}, st, nil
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
		if !validPath(path.Join(name, en)) || unix.Fstatat(int(f.Fd()), en, &child, unix.AT_SYMLINK_NOFOLLOW) != nil || s.checkStat(child) != nil {
			continue
		}
		item := metadata(child)
		item.Name = en
		res = append(res, item)
	}
	return res, nil
}

func (s *Source) readVersion(name string) (Metadata, unix.Stat_t, string, error) {
	f, st, err := s.descriptor(name)
	if err != nil {
		return Metadata{}, unix.Stat_t{}, "", err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return Metadata{}, unix.Stat_t{}, "", unix.EISDIR
	}
	if st.Size > MaxFileBytes {
		return Metadata{}, unix.Stat_t{}, "", ErrTooLarge
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return Metadata{}, unix.Stat_t{}, "", err
	}
	if n > MaxFileBytes {
		return Metadata{}, unix.Stat_t{}, "", ErrTooLarge
	}
	return metadata(st), st, hex.EncodeToString(h.Sum(nil)), nil
}

func (s *Source) Write(name string, content []byte, observed string) (File, error) {
	if len(content) > MaxFileBytes {
		return File{}, ErrTooLarge
	}
	return s.WriteStream(name, bytes.NewReader(content), observed)
}

func (s *Source) WriteStream(name string, body io.Reader, observed string) (File, error) {
	s.life.RLock()
	defer s.life.RUnlock()
	if name == "" || !validPath(name) {
		return File{}, ErrPath
	}
	parent := parentPath(name)
	if _, err := s.statPath(parent); err != nil {
		return File{}, err
	}
	var rnd [16]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return File{}, err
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
	// Stream upload and compute SHA-256 outside s.writes.Lock() so concurrent uploads never block each other.
	h := sha256.New()
	n, err := io.Copy(out, io.TeeReader(io.LimitReader(body, MaxFileBytes+1), h))
	if err != nil {
		return File{}, err
	}
	if n > MaxFileBytes {
		return File{}, ErrTooLarge
	}
	reqVer := hex.EncodeToString(h.Sum(nil))

	s.writes.Lock()
	defer s.writes.Unlock()
	if _, err := s.statPath(parent); err != nil {
		return File{}, err
	}
	mode := os.FileMode(0644)
	if observed != "" {
		curMeta, st, curVer, err := s.readVersion(name)
		if err == nil {
			if curVer == reqVer {
				return File{Metadata: curMeta, Version: curVer}, nil
			}
			if curVer != observed {
				return File{}, ErrConflict
			}
			mode = os.FileMode(st.Mode & 0777)
		} else if errors.Is(err, unix.ENOENT) {
			return File{}, ErrConflict
		} else {
			return File{}, err
		}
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
				meta, _, existingVer, rErr := s.readVersion(name)
				if rErr != nil {
					return File{}, rErr
				}
				if existingVer == reqVer {
					return File{Metadata: meta, Version: existingVer}, nil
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
	return File{Metadata: metadata(wst), Version: reqVer}, nil
}

func (s *Source) Mkdir(name string) error {
	return s.withWriteLock(func() error {
		if name == "" || !validPath(name) {
			return ErrPath
		}
		if _, err := s.statPath(parentPath(name)); err != nil {
			return err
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
		if _, err := s.statPath(parentPath(dst)); err != nil {
			return err
		}
		if _, err := s.statPath(dst); err == nil {
			if !overwrite {
				return ErrConflict
			}
		} else if !errors.Is(err, unix.ENOENT) {
			return err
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
		if _, err := s.statPath(name); err != nil {
			return err
		}
		if recursive {
			count := 0
			if err := fs.WalkDir(s.root.FS(), name, func(p string, d fs.DirEntry, wErr error) error {
				if wErr != nil {
					return mapRootErr(wErr)
				}
				if !validPath(p) {
					return ErrPath
				}
				if count++; count > maxDirectoryEntries || strings.Count(p, "/") > 64 {
					return ErrTooLarge
				}
				if ok, err := s.checkDirEntry(d); err != nil {
					return err
				} else if !ok {
					return ErrPath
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
