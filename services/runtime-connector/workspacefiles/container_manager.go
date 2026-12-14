package workspacefiles

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const (
	maxPathBytes         = 4096
	maxDirectoryEntries  = 10_000
	maxContainerTransfer = 128 << 20
	maxContainerChunk    = 256 << 10
)

var errDirEntriesExceeded = errors.New("directory entry limit exceeded")

type ContainerRequest struct {
	ID          string `json:"id,omitempty"`
	Path        string `json:"path,omitempty"`
	Version     string `json:"version,omitempty"`
	Offset      int64  `json:"offset,omitempty"`
	Limit       int64  `json:"limit,omitempty"`
	Content     []byte `json:"content,omitempty"`
	Destination string `json:"destination,omitempty"`
	Recursive   bool   `json:"recursive,omitempty"`
	Overwrite   bool   `json:"overwrite,omitempty"`
	Bytes       int64  `json:"bytes,omitempty"`
	SHA256      string `json:"sha256,omitempty"`
}

type ContainerView struct {
	ID         string `json:"id,omitempty"`
	Path       string `json:"path,omitempty"`
	Version    string `json:"version,omitempty"`
	Bytes      int64  `json:"bytes"`
	Directory  bool   `json:"directory,omitempty"`
	Content    []byte `json:"content,omitempty"`
	Offset     int64  `json:"offset,omitempty"`
	NextOffset int64  `json:"nextOffset,omitempty"`
	Complete   bool   `json:"complete,omitempty"`
}

type ContainerListing struct {
	Entries    []ContainerView `json:"entries"`
	NextOffset *int64          `json:"nextOffset"`
}

type fileStatKey struct {
	dev, ino             uint64
	size                 int64
	mtimeNano, ctimeNano int64
}

type containerTransfer struct {
	mu                                     sync.Mutex
	id, path, temporary, version, expected string
	file                                   *os.File
	bytes, written, hashOffset             int64
	mode                                   os.FileMode
	upload, complete, released, hashValid  bool
	hasher                                 hash.Hash
	lastWriteKey                           fileStatKey
	hasLastWriteKey                        bool
	before                                 os.FileInfo
	expires                                time.Time
}

type ContainerManager struct {
	root      *os.Root
	mutex     sync.Mutex
	transfers map[string]*containerTransfer
}

func NewContainerManager(root string) (*ContainerManager, error) {
	dir, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	return &ContainerManager{
		root:      dir,
		transfers: make(map[string]*containerTransfer),
	}, nil
}

func statKeyFromUnix(st unix.Stat_t) fileStatKey {
	return fileStatKey{
		dev: uint64(st.Dev), ino: uint64(st.Ino), size: st.Size,
		mtimeNano: st.Mtim.Nano(), ctimeNano: st.Ctim.Nano(),
	}
}

func readDirEntriesBounded(dir *os.File) ([]os.DirEntry, error) {
	entries, err := dir.ReadDir(maxDirectoryEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(entries) > maxDirectoryEntries {
		return nil, errDirEntriesExceeded
	}
	return entries, nil
}

func containerPath(value string) (string, error) {
	if !filepath.IsAbs(value) || len(value) > maxPathBytes || strings.ContainsRune(value, 0) {
		return "", errors.New("container path must be absolute")
	}
	for _, part := range strings.Split(value, "/") {
		if part == ".." {
			return "", errors.New("container path traversal is not allowed")
		}
	}
	clean := strings.TrimPrefix(filepath.Clean(value), "/")
	for _, denied := range []string{"proc", "sys", "dev"} {
		if clean == denied || strings.HasPrefix(clean, denied+"/") {
			return "", errors.New("special container files are unavailable")
		}
	}
	if clean == "" {
		return ".", nil
	}
	return clean, nil
}

func fileUnchanged(before, after os.FileInfo) bool {
	return before.Size() == after.Size() && before.ModTime().Equal(after.ModTime())
}

func (m *ContainerManager) openEntry(name string, dirOnly bool) (*os.File, os.FileInfo, error) {
	file, err := m.root.OpenFile(name, os.O_RDONLY|containerNonblocking, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	valid := err == nil && allowedContainerFilesystem(file) &&
		((dirOnly && info.IsDir()) || (!dirOnly && (info.Mode().IsRegular() || info.IsDir())))
	if !valid {
		file.Close()
		if dirOnly {
			return nil, nil, errors.New("container destination directory is unavailable")
		}
		return nil, nil, errors.New("container file is not an ordinary accessible entry")
	}
	return file, info, nil
}

func (m *ContainerManager) open(path string) (*os.File, os.FileInfo, error) {
	name, err := containerPath(path)
	if err != nil {
		return nil, nil, err
	}
	return m.openEntry(name, false)
}

func (m *ContainerManager) openDirectory(path string) (*os.File, error) {
	file, _, err := m.openEntry(path, true)
	return file, err
}

func (m *ContainerManager) verifyParentDir(path string) error {
	parent, err := m.openDirectory(filepath.Dir(path))
	if err != nil {
		return err
	}
	parent.Close()
	return nil
}

func readAtUnchanged(file *os.File, before os.FileInfo, offset, length int64, changedErr string) ([]byte, error) {
	beforeKey, hasBeforeKey := fileStatIdentity(file, before)
	content := make([]byte, length)
	count, err := file.ReadAt(content, offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	after, err := file.Stat()
	if count != len(content) || err != nil || !os.SameFile(before, after) || !fileUnchanged(before, after) {
		return nil, errors.New(changedErr)
	}
	if hasBeforeKey {
		if afterKey, ok := fileStatIdentity(file, after); !ok || afterKey != beforeKey {
			return nil, errors.New(changedErr)
		}
	}
	return content, nil
}

func computeFileVersion(file *os.File, before os.FileInfo) (string, error) {
	if !before.Mode().IsRegular() || before.Size() > maxContainerTransfer {
		return "", errors.New("container file exceeds the transfer limit")
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, io.NewSectionReader(file, 0, before.Size())); err != nil {
		return "", err
	}
	after, err := file.Stat()
	if err != nil || !os.SameFile(before, after) || !fileUnchanged(before, after) {
		return "", errors.New("container file changed during observation")
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

func (m *ContainerManager) verifyUploadDestination(absPath, expectedVersion, changedErr string) (os.FileMode, error) {
	existing, info, err := m.open(absPath)
	if err == nil {
		version, hashErr := computeFileVersion(existing, info)
		existing.Close()
		if hashErr != nil || expectedVersion == "" || version != expectedVersion {
			return 0, errors.New(changedErr)
		}
		return info.Mode().Perm(), nil
	}
	if !errors.Is(err, os.ErrNotExist) || expectedVersion != "" {
		return 0, errors.New("upload destination is unavailable")
	}
	return 0644, nil
}

func (m *ContainerManager) Read(input ContainerRequest) (ContainerView, error) {
	file, info, err := m.open(input.Path)
	if err != nil {
		return ContainerView{}, err
	}
	defer file.Close()
	version, err := computeFileVersion(file, info)
	if err != nil {
		return ContainerView{}, err
	}
	if input.Version != "" && input.Version != version {
		return ContainerView{}, errors.New("container file version changed")
	}
	limit := input.Limit
	if limit <= 0 {
		limit = 16384
	}
	if input.Offset < 0 || input.Offset > maxContainerTransfer || limit > maxContainerChunk {
		return ContainerView{}, errors.New("invalid container file window")
	}
	end := min(info.Size(), input.Offset+limit)
	if input.Offset > end {
		return ContainerView{}, errors.New("container file offset exceeds size")
	}
	readEnd := min(info.Size(), end+utf8.UTFMax-1)
	content, err := readAtUnchanged(file, info, input.Offset, readEnd-input.Offset, "container file changed during read")
	if err != nil {
		return ContainerView{}, err
	}
	if input.Offset > 0 && len(content) > 0 && !utf8.RuneStart(content[0]) {
		return ContainerView{}, errors.New("UTF-8 text page offset must be a character boundary")
	}
	var pageBytes int64
	for pageBytes < end-input.Offset {
		ch, width := utf8.DecodeRune(content[pageBytes:])
		if ch == utf8.RuneError && width == 1 {
			return ContainerView{}, errors.New("UTF-8 text page contains invalid encoding; use a binary file transfer")
		}
		if pageBytes+int64(width) > end-input.Offset {
			break
		}
		pageBytes += int64(width)
	}
	if pageBytes == 0 && len(content) > 0 {
		return ContainerView{}, errors.New("UTF-8 text page limit cannot fit the next character; increase limit")
	}
	end = input.Offset + pageBytes
	return ContainerView{Path: input.Path, Version: version, Bytes: info.Size(), Content: content[:pageBytes], Offset: input.Offset, NextOffset: end, Complete: end == info.Size()}, nil
}

func (m *ContainerManager) List(input ContainerRequest) (ContainerListing, error) {
	file, info, err := m.open(input.Path)
	if err != nil {
		return ContainerListing{}, err
	}
	defer file.Close()
	if !info.IsDir() {
		return ContainerListing{}, errors.New("container listing needs a directory")
	}
	entries, err := readDirEntriesBounded(file)
	if errors.Is(err, errDirEntriesExceeded) {
		return ContainerListing{}, errors.New("container directory listing exceeds its bound")
	}
	if err != nil {
		return ContainerListing{}, err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	if input.Offset < 0 {
		return ContainerListing{}, errors.New("invalid listing offset")
	}
	limit := input.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		return ContainerListing{}, errors.New("container listing page is too large")
	}
	start := min(int64(len(entries)), input.Offset)
	end := min(int64(len(entries)), start+limit)
	views := make([]ContainerView, 0, end-start)
	for _, entry := range entries[start:end] {
		if fi, err := entry.Info(); err == nil && (fi.IsDir() || fi.Mode().IsRegular()) {
			views = append(views, ContainerView{Path: filepath.Join(input.Path, entry.Name()), Bytes: fi.Size(), Directory: fi.IsDir()})
		}
	}
	listing := ContainerListing{Entries: views}
	if end < int64(len(entries)) {
		listing.NextOffset = &end
	}
	return listing, nil
}

func (m *ContainerManager) Mutate(action string, input ContainerRequest) (ContainerView, error) {
	path, err := containerPath(input.Path)
	if err != nil || path == "." {
		return ContainerView{}, errors.New("container mutation needs a non-root path")
	}
	m.mutex.Lock()
	defer m.mutex.Unlock()
	if err := m.verifyParentDir(path); err != nil {
		return ContainerView{}, err
	}
	switch action {
	case "file-mkdir":
		err = m.root.Mkdir(path, 0755)
	case "file-delete":
		if input.Recursive {
			err = m.root.RemoveAll(path)
		} else {
			err = m.root.Remove(path)
		}
	case "file-rename":
		var dest string
		if dest, err = containerPath(input.Destination); err != nil || dest == "." {
			return ContainerView{}, errors.New("invalid container rename destination")
		}
		if !input.Overwrite {
			err = m.renameExclusive(path, dest)
		} else if err = m.verifyParentDir(dest); err == nil {
			err = m.root.Rename(path, dest)
		}
	default:
		return ContainerView{}, errors.New("unsupported container mutation")
	}
	if err != nil {
		return ContainerView{}, err
	}
	return ContainerView{Path: input.Path, Complete: true}, nil
}
