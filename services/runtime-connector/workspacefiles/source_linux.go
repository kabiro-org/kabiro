// Package workspacefiles provides source access without starting an execution runtime.
package workspacefiles

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

const (
	MaxFileBytes        = 2 << 20
	maxPathBytes        = 4096
	maxDirectoryEntries = 10_000
	savePrefix          = ".kabiro-save-"
)

type fileStatKey struct {
	dev, ino             uint64
	size                 int64
	mtimeNano, ctimeNano int64
}

func statKeyFromUnix(st unix.Stat_t) fileStatKey {
	return fileStatKey{
		dev: uint64(st.Dev), ino: uint64(st.Ino), size: st.Size,
		mtimeNano: st.Mtim.Nano(), ctimeNano: st.Ctim.Nano(),
	}
}

var openat2Unsupported atomic.Bool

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
	Content []byte `json:"content"`
	Version string `json:"version"`
}

type Source struct {
	root     *os.Root
	rootDir  *os.File
	rootDev  uint64
	life     sync.RWMutex
	writes   sync.Mutex
	closed   chan struct{}
	watchers sync.WaitGroup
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
	return &Source{root: root, rootDir: rootDir, rootDev: uint64(st.Dev), closed: make(chan struct{})}, nil
}

func (source *Source) Close() error {
	source.life.Lock()
	if source.root == nil {
		source.life.Unlock()
		source.watchers.Wait()
		return nil
	}
	close(source.closed)
	err := source.root.Close()
	if source.rootDir != nil {
		_ = source.rootDir.Close()
		source.rootDir = nil
	}
	source.root = nil
	source.life.Unlock()
	source.watchers.Wait()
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
	for _, part := range strings.Split(name, "/") {
		if part == ".git" || strings.HasPrefix(part, savePrefix) {
			return false
		}
	}
	return true
}

func (source *Source) checkStat(stat unix.Stat_t) error {
	if uint64(stat.Dev) != source.rootDev {
		return ErrPath
	}
	kind := stat.Mode & unix.S_IFMT
	if kind != unix.S_IFDIR && (kind != unix.S_IFREG || stat.Nlink != 1) {
		return ErrPath
	}
	return nil
}

// rejectSymlinkAncestors denies symlinks inside the root (e.g. metadata -> .git)
// in addition to os.Root's confinement against escaping the root.
func (source *Source) rejectSymlinkAncestors(rel string) error {
	for i := 0; i < len(rel); i++ {
		if rel[i] != '/' {
			continue
		}
		info, err := source.root.Lstat(rel[:i])
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return ErrPath
		}
	}
	return nil
}

func mapRootErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || strings.Contains(err.Error(), "escapes from parent") {
		return ErrPath
	}
	return err
}

func (source *Source) openBounded(rel string) (*os.File, error) {
	if !openat2Unsupported.Load() && source.rootDir != nil {
		how := &unix.OpenHow{
			Flags:   unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NONBLOCK,
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
		}
		var (
			fd  int
			err error
		)
		for {
			fd, err = unix.Openat2(int(source.rootDir.Fd()), rel, how)
			if !errors.Is(err, unix.EINTR) {
				break
			}
		}
		runtime.KeepAlive(source.rootDir)
		if err == nil {
			fullName := source.root.Name()
			if rel != "." {
				fullName = filepath.Join(fullName, rel)
			}
			return os.NewFile(uintptr(fd), fullName), nil
		}
		if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM) {
			openat2Unsupported.Store(true)
		} else {
			return nil, mapRootErr(err)
		}
	}
	if err := source.rejectSymlinkAncestors(rel); err != nil {
		return nil, mapRootErr(err)
	}
	if info, err := source.root.Lstat(rel); err != nil {
		return nil, mapRootErr(err)
	} else if info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrPath
	}
	file, err := source.root.OpenFile(rel, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, mapRootErr(err)
	}
	return file, nil
}

func (source *Source) descriptor(name string) (*os.File, unix.Stat_t, error) {
	if source.root == nil {
		return nil, unix.Stat_t{}, os.ErrClosed
	}
	if !validPath(name) {
		return nil, unix.Stat_t{}, ErrPath
	}
	rel := name
	if rel == "" {
		rel = "."
	}
	file, err := source.openBounded(rel)
	if err != nil {
		return nil, unix.Stat_t{}, err
	}
	var stat unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &stat); err != nil {
		file.Close()
		return nil, stat, err
	}
	if err := source.checkStat(stat); err != nil {
		file.Close()
		return nil, stat, err
	}
	return file, stat, nil
}

func metadata(stat unix.Stat_t) Metadata {
	kind := "file"
	if stat.Mode&unix.S_IFMT == unix.S_IFDIR {
		kind = "directory"
	}
	return Metadata{Kind: kind, Size: stat.Size, Mtime: stat.Mtim.Nano() / 1e6, Ctime: stat.Ctim.Nano() / 1e6}
}

func (source *Source) Stat(name string) (Metadata, error) {
	source.life.RLock()
	defer source.life.RUnlock()
	file, stat, err := source.descriptor(name)
	if err != nil {
		return Metadata{}, err
	}
	defer file.Close()
	return metadata(stat), nil
}

func validEntryName(parent, entryName string) bool {
	if entryName == "" || entryName == "." || entryName == ".." || entryName == ".git" || strings.HasPrefix(entryName, savePrefix) || strings.ContainsAny(entryName, "\x00\\/") {
		return false
	}
	fullLen := len(entryName)
	if parent != "" {
		fullLen += len(parent) + 1
	}
	return fullLen <= maxPathBytes
}

func (source *Source) statEntryAt(directory *os.File, entryName string) (unix.Stat_t, error) {
	var stat unix.Stat_t
	if err := unix.Fstatat(int(directory.Fd()), entryName, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return unix.Stat_t{}, err
	}
	if err := source.checkStat(stat); err != nil {
		return unix.Stat_t{}, err
	}
	return stat, nil
}

func sameStat(a, b unix.Stat_t) bool {
	return statKeyFromUnix(a) == statKeyFromUnix(b) && a.Nlink == b.Nlink
}

func (source *Source) Read(name string) (File, error) {
	source.life.RLock()
	defer source.life.RUnlock()
	return source.read(name)
}

func (source *Source) read(name string) (File, error) {
	file, _, err := source.readWithStat(name)
	return file, err
}

func (source *Source) readRegular(name string, verifyStable bool) ([]byte, unix.Stat_t, error) {
	file, stat, err := source.descriptor(name)
	if err != nil {
		return nil, unix.Stat_t{}, err
	}
	defer file.Close()
	if stat.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, unix.Stat_t{}, unix.EISDIR
	}
	if stat.Size > MaxFileBytes {
		return nil, unix.Stat_t{}, ErrTooLarge
	}
	var buf bytes.Buffer
	buf.Grow(int(stat.Size) + 1)
	if _, err := io.Copy(&buf, io.LimitReader(file, MaxFileBytes+1)); err != nil {
		return nil, unix.Stat_t{}, err
	}
	content := buf.Bytes()
	if len(content) > MaxFileBytes {
		return nil, unix.Stat_t{}, ErrTooLarge
	}
	if !verifyStable {
		return content, stat, nil
	}
	before := stat
	if err := unix.Fstat(int(file.Fd()), &stat); err != nil {
		return nil, unix.Stat_t{}, err
	}
	if !sameStat(before, stat) || stat.Size != int64(len(content)) {
		return nil, unix.Stat_t{}, ErrConflict
	}
	return content, stat, nil
}

func (source *Source) readWithStat(name string) (File, unix.Stat_t, error) {
	content, stat, err := source.readRegular(name, true)
	if err != nil {
		return File{}, unix.Stat_t{}, err
	}
	digest := sha256.Sum256(content)
	return File{Metadata: metadata(stat), Content: content, Version: hex.EncodeToString(digest[:])}, stat, nil
}

func (source *Source) readRaw(name string) ([]byte, error) {
	source.life.RLock()
	defer source.life.RUnlock()
	content, _, err := source.readRegular(name, false)
	return content, err
}

func readDirBounded(directory *os.File) ([]os.DirEntry, error) {
	entries, err := directory.ReadDir(maxDirectoryEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(entries) > maxDirectoryEntries {
		return nil, ErrTooLarge
	}
	return entries, nil
}

func (source *Source) List(name string) ([]Metadata, error) {
	source.life.RLock()
	defer source.life.RUnlock()
	file, stat, err := source.descriptor(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
		return nil, unix.ENOTDIR
	}
	entries, err := readDirBounded(file)
	if err != nil {
		return nil, err
	}
	result := make([]Metadata, 0, len(entries))
	for _, entry := range entries {
		entryName := entry.Name()
		if !validEntryName(name, entryName) {
			continue
		}
		childStat, err := source.statEntryAt(file, entryName)
		if err != nil {
			continue // Protected metadata, links and concurrently removed entries are not source.
		}
		item := metadata(childStat)
		item.Name = entryName
		result = append(result, item)
	}
	return result, nil
}

// An empty observed version creates only. Existing files require the version read
// by that editor. This serializes service writers, not arbitrary runtime shell writes.
func (source *Source) Write(name string, content []byte, observed string) (File, error) {
	source.life.RLock()
	defer source.life.RUnlock()
	source.writes.Lock()
	defer source.writes.Unlock()
	if len(content) > MaxFileBytes {
		return File{}, ErrTooLarge
	}
	if name == "" || !validPath(name) {
		return File{}, ErrPath
	}
	parent := parentPath(name)
	directory, _, err := source.descriptor(parent)
	if err != nil {
		return File{}, err
	}
	defer directory.Close()
	requestedDigest := sha256.Sum256(content)
	requestedVersion := hex.EncodeToString(requestedDigest[:])
	mode := os.FileMode(0644)
	var initialStat unix.Stat_t
	if observed != "" {
		current, existingStat, err := source.readWithStat(name)
		if err == nil {
			if current.Version == requestedVersion {
				return current, nil // An identical save can recover a lost acknowledgement without another write.
			}
			if current.Version != observed {
				return File{}, ErrConflict
			}
			mode = os.FileMode(existingStat.Mode & 0777)
			initialStat = existingStat
		} else if errors.Is(err, unix.ENOENT) {
			return File{}, ErrConflict
		} else {
			return File{}, err
		}
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return File{}, err
	}
	tempPath := path.Join(parent, savePrefix+hex.EncodeToString(random[:]))
	output, err := source.root.OpenFile(tempPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return File{}, err
	}
	keepTemp := false
	defer func() {
		if !keepTemp {
			_ = source.root.Remove(tempPath)
		}
	}()
	defer output.Close()
	if _, err := output.Write(content); err != nil {
		return File{}, err
	}
	if err := output.Chmod(mode); err != nil {
		return File{}, err
	}
	base := path.Base(name)
	if observed != "" {
		latestStat, err := source.statEntryAt(directory, base)
		if err != nil {
			return File{}, ErrConflict
		}
		if !sameStat(initialStat, latestStat) {
			latest, readErr := source.read(name)
			if readErr != nil || latest.Version != observed {
				return File{}, ErrConflict
			}
		}
		if err := source.root.Rename(tempPath, name); err != nil {
			return File{}, err
		}
		keepTemp = true
	} else {
		if err := source.root.Link(tempPath, name); err != nil {
			if errors.Is(err, os.ErrExist) {
				current, _, readErr := source.readWithStat(name)
				if readErr == nil {
					if current.Version == requestedVersion {
						return current, nil // An identical create can recover a lost acknowledgement without another write.
					}
					return File{}, ErrConflict
				}
				return File{}, readErr
			}
			return File{}, err
		}
		_ = source.root.Remove(tempPath)
		keepTemp = true
	}
	var writtenStat unix.Stat_t
	if err := unix.Fstat(int(output.Fd()), &writtenStat); err != nil {
		return File{}, err
	}
	return File{
		Metadata: metadata(writtenStat),
		Content:  append([]byte{}, content...),
		Version:  requestedVersion,
	}, nil
}
