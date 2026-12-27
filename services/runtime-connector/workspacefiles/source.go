package workspacefiles

import (
	"context"
	"crypto/rand"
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
	maxDirectoryEntries = 10_000
	savePrefix          = ".kabiro-save-"
)

var (
	ErrPath          = errors.New("source path is not accessible")
	ErrConflict      = errors.New("source changed; keep the editor buffer and reload or resolve the conflict")
	ErrTooLarge      = errors.New("source operation exceeds its size limit")
	excludedDirNames = []string{"node_modules", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__", ".cache", "coverage"}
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
	dir      string
	root     *os.Root
	writes   sync.Mutex
	ctx      context.Context
	cancel   context.CancelFunc
	watchers sync.WaitGroup
}

func Open(checkout string) (*Source, error) {
	var st unix.Stat_t
	if err := unix.Lstat(checkout, &st); err != nil {
		return nil, err
	}
	if uint32(st.Mode)&unix.S_IFMT != unix.S_IFDIR {
		return nil, ErrPath
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Source{dir: checkout, root: root, ctx: ctx, cancel: cancel}, nil
}

func (s *Source) Close() error { s.cancel(); err := s.root.Close(); s.watchers.Wait(); return err }

func validPath(name string) bool {
	if len(name) > 4096 || strings.ContainsAny(name, "\x00\\") || strings.HasPrefix(name, "/") {
		return false
	}
	if name != "" && (path.Clean(name) != name || name == "." || name == ".." || strings.HasPrefix(name, "../")) {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == ".git" || strings.HasPrefix(part, savePrefix) {
			return false
		}
	}
	return true
}

func isPlainMode(m uint32) bool { k := m & unix.S_IFMT; return k == unix.S_IFDIR || k == unix.S_IFREG }
func isPlainEntry(d fs.DirEntry) bool {
	return d.Type()&fs.ModeSymlink == 0 && (d.IsDir() || d.Type().IsRegular())
}
func versionOf(st unix.Stat_t) string {
	return fmt.Sprintf("v1:%d:%d:%d", st.Mtim.Nano(), st.Size, st.Ino)
}

func mapRootErr(err error) error {
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || (err != nil && strings.Contains(err.Error(), "escapes from parent")) {
		return ErrPath
	}
	if errors.Is(err, unix.EEXIST) || errors.Is(err, unix.ENOTEMPTY) {
		return ErrConflict
	}
	return err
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

func (s *Source) Stat(name string) (Metadata, error) {
	st, err := s.statPath(name)
	return metadata(st), err
}

func (s *Source) OpenRead(name string) (*os.File, Metadata, string, error) {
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
	return f, metadata(st), versionOf(st), nil
}

func (s *Source) List(name string) ([]Metadata, error) {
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
	if name == "" || !validPath(name) {
		return File{}, ErrPath
	}
	parent := path.Dir(name)
	if parent == "." {
		parent = ""
	}
	tmp := path.Join(parent, savePrefix+rand.Text())
	out, err := s.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return File{}, mapRootErr(err)
	}
	keepTmp := false
	defer func() {
		_ = out.Close()
		if !keepTmp {
			_ = s.root.Remove(tmp)
		}
	}()
	if n, err := io.Copy(out, io.LimitReader(body, MaxFileBytes+1)); err != nil {
		return File{}, err
	} else if n > MaxFileBytes {
		return File{}, ErrTooLarge
	}
	s.writes.Lock()
	defer s.writes.Unlock()
	mode := os.FileMode(0644)
	if observed != "" {
		st, err := s.statPath(name)
		if errors.Is(err, unix.ENOENT) || (err == nil && st.Mode&unix.S_IFMT == unix.S_IFREG && versionOf(st) != observed) {
			return File{}, ErrConflict
		}
		if err != nil {
			return File{}, err
		}
		if st.Mode&unix.S_IFMT != unix.S_IFREG {
			return File{}, unix.EISDIR
		}
		mode = os.FileMode(st.Mode & 0777)
	}
	if err := out.Chmod(mode); err != nil {
		return File{}, err
	}
	if observed != "" {
		if err := s.root.Rename(tmp, name); err != nil {
			return File{}, mapRootErr(err)
		}
	} else {
		if err := s.root.Link(tmp, name); err != nil {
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
	s.writes.Lock()
	defer s.writes.Unlock()
	if name == "" || !validPath(name) {
		return ErrPath
	}
	err := s.root.Mkdir(name, 0755)
	if errors.Is(err, os.ErrExist) {
		st, sErr := s.statPath(name)
		if sErr != nil {
			return sErr
		}
		if st.Mode&unix.S_IFMT != unix.S_IFDIR {
			return ErrConflict
		}
		return nil
	}
	return mapRootErr(err)
}

func (s *Source) Rename(name, dst string, overwrite bool) error {
	s.writes.Lock()
	defer s.writes.Unlock()
	if name == "" || dst == "" || !validPath(name) || !validPath(dst) {
		return ErrPath
	}
	if _, err := s.statPath(name); err != nil || name == dst {
		return err
	}
	if !overwrite {
		if _, err := s.statPath(dst); err == nil {
			return ErrConflict
		} else if !errors.Is(err, unix.ENOENT) {
			return err
		}
	}
	return mapRootErr(s.root.Rename(name, dst))
}

func (s *Source) Delete(name string, recursive bool) error {
	s.writes.Lock()
	defer s.writes.Unlock()
	if name == "" || !validPath(name) {
		return ErrPath
	}
	if recursive {
		if _, err := s.statPath(name); err != nil {
			return err
		}
		return mapRootErr(s.root.RemoveAll(name))
	}
	return mapRootErr(s.root.Remove(name))
}
