package workspacefiles

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const (
	MaxFileBytes        = 32 << 20
	maxDirectoryEntries = 10_000
	savePrefix          = ".kabiro-save-"
)

var (
	ErrPath          = errors.New("source path is not accessible")
	ErrReadOnly      = errors.New("companion repository is read-only")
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
	dir         string
	root        *os.Root
	parent      *os.Root
	writes      sync.Mutex
	ctx         context.Context
	cancel      context.CancelFunc
	watchers    sync.WaitGroup
	companionMu sync.Mutex
	companions  map[string]companionRoot
	watchMu     sync.Mutex
	watchHub    *sourceWatchHub
}

type companionRoot struct {
	root *os.Root
	info fs.FileInfo
}

func IsCompanionPath(name string) bool { return name == "@repos" || strings.HasPrefix(name, "@repos/") }

func Open(checkout string) (*Source, error) {
	var st unix.Stat_t
	if err := unix.Lstat(checkout, &st); err != nil {
		return nil, err
	}
	if uint32(st.Mode)&unix.S_IFMT != unix.S_IFDIR {
		return nil, ErrPath
	}
	parent, err := os.OpenRoot(filepath.Dir(checkout))
	if err != nil {
		return nil, err
	}
	root, err := parent.OpenRoot(filepath.Base(checkout))
	if err != nil {
		_ = parent.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	// Best-effort cleanup of any detached trash left by a prior crash.
	_ = parent.RemoveAll(".kabiro-trash")
	return &Source{dir: checkout, root: root, parent: parent, ctx: ctx, cancel: cancel}, nil
}

func (s *Source) Close() error {
	s.watchMu.Lock()
	s.cancel()
	s.watchMu.Unlock()
	s.watchers.Wait()
	s.companionMu.Lock()
	for alias, c := range s.companions {
		_ = c.root.Close()
		delete(s.companions, alias)
	}
	s.companionMu.Unlock()
	err := s.root.Close()
	err = errors.Join(err, s.parent.Close())
	return err
}

// Open through the parent root as well as checking Lstat: alias replacement must
// never turn the virtual namespace into a symlink outside the Actor's repos.
func (s *Source) companionDescriptor(name string) (*os.File, unix.Stat_t, error) {
	s.companionMu.Lock()
	defer s.companionMu.Unlock()
	if s.ctx.Err() != nil {
		return nil, unix.Stat_t{}, os.ErrClosed
	}
	parts := strings.Split(name, "/")
	if len(parts) < 2 || !companionAlias.MatchString(parts[1]) {
		return nil, unix.Stat_t{}, ErrPath
	}
	alias := parts[1]
	parent := s.parent
	info, err := parent.Lstat("repos")
	if err == nil && !info.IsDir() {
		err = ErrPath
	}
	if err == nil {
		info, err = parent.Lstat("repos/" + alias)
	}
	if err == nil && !info.IsDir() {
		err = ErrPath
	}
	c, cached := s.companions[alias]
	if cached && (err != nil || !os.SameFile(c.info, info)) {
		_ = c.root.Close()
		delete(s.companions, alias)
		cached = false
	}
	if err != nil {
		return nil, unix.Stat_t{}, mapRootErr(err)
	}
	if !cached {
		root, openErr := parent.OpenRoot("repos/" + alias)
		if openErr != nil {
			return nil, unix.Stat_t{}, mapRootErr(openErr)
		}
		opened, statErr := root.Stat(".")
		if statErr != nil || !os.SameFile(info, opened) {
			_ = root.Close()
			return nil, unix.Stat_t{}, ErrPath
		}
		c = companionRoot{root: root, info: info}
		if s.companions == nil {
			s.companions = make(map[string]companionRoot)
		}
		s.companions[alias] = c
	}
	rel := strings.Join(parts[2:], "/")
	// Reject intermediate symlinks (even ones pointing inside the repository).
	for i := 3; i <= len(parts); i++ {
		st, e := c.root.Lstat(strings.Join(parts[2:i], "/"))
		if e != nil {
			return nil, unix.Stat_t{}, mapRootErr(e)
		}
		if st.Mode()&fs.ModeSymlink != 0 {
			return nil, unix.Stat_t{}, ErrPath
		}
	}
	if rel == "" {
		rel = "."
	}
	f, err := c.root.OpenFile(rel, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, unix.Stat_t{}, mapRootErr(err)
	}
	var st unix.Stat_t
	if err = unix.Fstat(int(f.Fd()), &st); err != nil || !isPlainMode(uint32(st.Mode)) {
		_ = f.Close()
		return nil, st, ErrPath
	}
	return f, st, nil
}

func (s *Source) listCompanions() ([]Metadata, error) {
	s.companionMu.Lock()
	defer s.companionMu.Unlock()
	if s.ctx.Err() != nil {
		return nil, os.ErrClosed
	}
	// Reconcile all cached handles even when an alias is never requested again.
	defer func() {
		for alias, c := range s.companions {
			st, err := s.parent.Lstat("repos")
			if err == nil && st.IsDir() {
				st, err = s.parent.Lstat("repos/" + alias)
			} else {
				err = ErrPath
			}
			if err != nil || !st.IsDir() || !os.SameFile(st, c.info) {
				_ = c.root.Close()
				delete(s.companions, alias)
			}
		}
	}()
	res := []Metadata{}
	parent := s.parent
	st, err := parent.Lstat("repos")
	if errors.Is(err, os.ErrNotExist) {
		return res, nil
	}
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, ErrPath
	}
	repos, err := parent.OpenRoot("repos")
	if err != nil {
		return nil, mapRootErr(err)
	}
	defer repos.Close()
	f, err := repos.Open(".")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(maxDirectoryEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(entries) > maxDirectoryEntries {
		return nil, ErrTooLarge
	}
	for _, e := range entries {
		if e.IsDir() && companionAlias.MatchString(e.Name()) {
			res = append(res, Metadata{Name: e.Name(), Kind: "directory"})
		}
	}
	sort.Slice(res, func(i, j int) bool { return res[i].Name < res[j].Name })
	return res, nil
}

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
	if IsCompanionPath(name) {
		return s.companionDescriptor(name)
	}
	rel := name
	if rel == "" {
		rel = "."
	}
	if err := rejectIntermediateSymlinks(s.root, rel); err != nil {
		return nil, unix.Stat_t{}, err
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

// os.Root confines traversal to the checkout, but internal symlinks must also
// be rejected: an alias to .git would otherwise bypass lexical protection.
func rejectIntermediateSymlinks(root *os.Root, rel string) error {
	parts := strings.Split(rel, "/")
	for i := 1; i < len(parts); i++ {
		info, err := root.Lstat(strings.Join(parts[:i], "/"))
		if err != nil {
			return mapRootErr(err)
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return ErrPath
		}
		if !info.IsDir() {
			return unix.ENOTDIR
		}
	}
	return nil
}

func (s *Source) statPath(name string) (unix.Stat_t, error) {
	f, st, err := s.descriptor(name)
	if err == nil {
		_ = f.Close()
	}
	return st, err
}

func (s *Source) Stat(name string) (Metadata, error) {
	if name == "@repos" {
		_, err := s.listCompanions()
		return Metadata{Kind: "directory"}, err
	}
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
	if name == "@repos" {
		return s.listCompanions()
	}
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
	if IsCompanionPath(name) {
		return File{}, ErrReadOnly
	}
	if name == "" || !validPath(name) {
		return File{}, ErrPath
	}
	if err := rejectIntermediateSymlinks(s.root, name); err != nil {
		return File{}, err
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
	if err := rejectIntermediateSymlinks(s.root, name); err != nil {
		return File{}, err
	}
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
	if IsCompanionPath(name) {
		return ErrReadOnly
	}
	s.writes.Lock()
	defer s.writes.Unlock()
	if name == "" || !validPath(name) {
		return ErrPath
	}
	if err := rejectIntermediateSymlinks(s.root, name); err != nil {
		return err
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
	if IsCompanionPath(name) || IsCompanionPath(dst) {
		return ErrReadOnly
	}
	s.writes.Lock()
	defer s.writes.Unlock()
	if name == "" || dst == "" || !validPath(name) || !validPath(dst) {
		return ErrPath
	}
	for _, rel := range []string{name, dst} {
		if err := rejectIntermediateSymlinks(s.root, rel); err != nil {
			return err
		}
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
	if IsCompanionPath(name) {
		return ErrReadOnly
	}
	if name == "" || !validPath(name) {
		return ErrPath
	}
	if !recursive {
		s.writes.Lock()
		defer s.writes.Unlock()
		if err := rejectIntermediateSymlinks(s.root, name); err != nil {
			return err
		}
		return mapRootErr(s.root.Remove(name))
	}
	s.writes.Lock()
	if err := rejectIntermediateSymlinks(s.root, name); err != nil {
		s.writes.Unlock()
		return err
	}
	if _, err := s.statPath(name); err != nil {
		s.writes.Unlock()
		return err
	}
	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err == nil {
		_ = s.parent.Mkdir(".kabiro-trash", 0o700)
		detached := path.Join(".kabiro-trash", fmt.Sprintf("%x", rnd))
		srcRel := path.Join(filepath.Base(s.dir), name)
		if s.parent.Rename(srcRel, detached) == nil {
			s.writes.Unlock()
			return mapRootErr(s.parent.RemoveAll(detached))
		}
	}
	err := mapRootErr(s.root.RemoveAll(name))
	s.writes.Unlock()
	return err
}

// FilesAt keeps companion indexing explicit; Files still indexes only project.
func (s *Source) FilesAt(ctx context.Context, name string) (FilesResult, error) {
	if name == "" {
		return s.Files(ctx)
	}
	res := FilesResult{Files: []string{}}
	if !IsCompanionPath(name) || !validPath(name) {
		return res, ErrPath
	}
	visited := 0
	var walk func(string, int) error
	walk = func(dir string, depth int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if depth > 64 || visited >= 10_000 || len(res.Files) >= 5_000 {
			res.Truncated = true
			return nil
		}
		entries, err := s.List(dir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			child := path.Join(dir, e.Name)
			if excludedWatchPath(child) {
				continue
			}
			visited++
			if e.Kind == "directory" {
				if err := walk(child, depth+1); err != nil {
					return err
				}
			} else {
				res.Files = append(res.Files, child)
			}
			if res.Truncated || visited >= 10_000 || len(res.Files) >= 5_000 {
				res.Truncated = true
				break
			}
		}
		return nil
	}
	err := walk(name, 0)
	return res, err
}

// SearchAt reads through confined descriptors, never an external process whose
// working directory could be replaced during companion reinitialization.
func (s *Source) SearchAt(ctx context.Context, name string, in Search) (SearchResult, error) {
	if name == "" {
		return s.Search(ctx, in)
	}
	res := SearchResult{Results: []SearchFile{}}
	if len(in.Query) == 0 || len(in.Query) > 256 || len(in.Include)+len(in.Exclude) > 16 {
		return res, ErrPath
	}
	for _, patterns := range [][]string{in.Include, in.Exclude} {
		for _, pat := range patterns {
			if _, err := path.Match(pat, ""); err != nil || len(pat) > 256 || strings.ContainsRune(pat, 0) {
				return res, ErrPath
			}
		}
	}
	q := in.Query
	if !in.Regex {
		q = regexp.QuoteMeta(q)
	}
	if in.WholeWord {
		q = `\b(?:` + q + `)\b`
	}
	if !in.MatchCase {
		q = "(?i)" + q
	}
	matcher, err := regexp.Compile(q)
	if err != nil {
		return res, ErrPath
	}
	files, err := s.FilesAt(ctx, name)
	if err != nil {
		return res, err
	}
	res.Truncated = files.Truncated
	limit := in.MaxResults
	if limit <= 0 || limit > 500 {
		limit = 500
	}
	count := 0
	remaining := int64(64 << 20)
	matchesGlob := func(pat, file string) bool {
		if !strings.Contains(pat, "/") {
			ok, _ := path.Match(pat, path.Base(file))
			return ok
		}
		for {
			if ok, _ := path.Match(strings.TrimPrefix(pat, "**/"), file); ok {
				return true
			}
			if !strings.HasPrefix(pat, "**/") || !strings.Contains(file, "/") {
				return false
			}
			file = strings.SplitN(file, "/", 2)[1]
		}
	}
	for _, file := range files.Files {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		rel := strings.TrimPrefix(file, name+"/")
		include := len(in.Include) == 0
		for _, pat := range in.Include {
			include = include || matchesGlob(pat, rel)
		}
		for _, pat := range in.Exclude {
			if matchesGlob(pat, rel) {
				include = false
				break
			}
		}
		if !include {
			continue
		}
		f, _, _, err := s.OpenRead(file)
		if err != nil {
			if errors.Is(err, ErrTooLarge) {
				res.Truncated = true
				continue
			}
			return res, err
		}
		data, err := io.ReadAll(io.LimitReader(f, min(MaxFileBytes+1, remaining)))
		_ = f.Close()
		remaining -= int64(len(data))
		if err != nil {
			return res, err
		}
		if remaining == 0 {
			res.Truncated = true
			return res, nil
		}
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
			continue
		}
		item := SearchFile{Path: file}
		for row, line := range strings.Split(string(data), "\n") {
			if len(line) > 8192 {
				res.Truncated = true
				continue
			}
			for _, span := range matcher.FindAllStringIndex(line, -1) {
				if span[0] == span[1] {
					continue
				}
				item.Matches = append(item.Matches, SearchMatch{Line: row + 1, Character: utf8.RuneCountInString(line[:span[0]]) + 1, Length: utf8.RuneCountInString(line[span[0]:span[1]]), LineText: line})
				count++
				if count >= limit {
					res.Truncated = true
					res.Results = append(res.Results, item)
					return res, nil
				}
			}
		}
		if len(item.Matches) > 0 {
			res.Results = append(res.Results, item)
		}
	}
	return res, nil
}
