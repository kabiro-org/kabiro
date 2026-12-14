package containerfiles

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

const (
	maxContainerTransfer = 128 << 20
	maxContainerChunk    = 256 << 10
)

type Request struct {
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

type View struct {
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

type Listing struct {
	Entries    []View `json:"entries"`
	NextOffset *int64 `json:"nextOffset"`
}

type containerTransfer struct {
	id, path, temporary, version, expected string
	file                                   *os.File
	bytes, written                         int64
	mode                                   os.FileMode
	upload, complete                       bool
	before                                 os.FileInfo
	expires                                time.Time
}

type Manager struct {
	root      *os.Root
	mutex     sync.Mutex
	transfers map[string]*containerTransfer
}

func NewManager(root string) (*Manager, error) {
	dir, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	return &Manager{root: dir, transfers: make(map[string]*containerTransfer)}, nil
}

func containerPath(value string) (string, error) {
	if !filepath.IsAbs(value) || len(value) > 4096 || strings.ContainsRune(value, 0) {
		return "", errors.New("container path must be absolute")
	}
	for _, component := range strings.Split(value, "/") {
		if component == ".." {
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
		clean = "."
	}
	return clean, nil
}

func fileUnchanged(before, after os.FileInfo) bool {
	return before.Size() == after.Size() && before.ModTime().Equal(after.ModTime())
}

func (manager *Manager) openEntry(name string, dirOnly bool) (*os.File, os.FileInfo, error) {
	file, err := manager.root.OpenFile(name, os.O_RDONLY|containerNonblocking, 0)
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

func (manager *Manager) open(path string) (*os.File, os.FileInfo, error) {
	name, err := containerPath(path)
	if err != nil {
		return nil, nil, err
	}
	return manager.openEntry(name, false)
}

func (manager *Manager) openDirectory(path string) (*os.File, error) {
	file, _, err := manager.openEntry(path, true)
	return file, err
}

func (manager *Manager) verifyParentDir(path string) error {
	parent, err := manager.openDirectory(filepath.Dir(path))
	if err != nil {
		return err
	}
	parent.Close()
	return nil
}

func readAtUnchanged(file *os.File, before os.FileInfo, offset, length int64, changedErr string) ([]byte, error) {
	content := make([]byte, length)
	count, err := file.ReadAt(content, offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	if after, err := file.Stat(); count != len(content) || err != nil || !fileUnchanged(before, after) {
		return nil, errors.New(changedErr)
	}
	return content, nil
}

func containerFileVersion(file *os.File, before os.FileInfo) (string, error) {
	if !before.Mode().IsRegular() || before.Size() > maxContainerTransfer {
		return "", errors.New("container file exceeds the transfer limit")
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, io.NewSectionReader(file, 0, before.Size())); err != nil {
		return "", err
	}
	after, err := file.Stat()
	if err != nil || !os.SameFile(before, after) || !fileUnchanged(before, after) {
		return "", errors.New("container file changed during observation")
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (manager *Manager) verifyUploadDestination(absPath, expectedVersion, changedErr string) (os.FileMode, error) {
	existing, info, err := manager.open(absPath)
	if err == nil {
		version, hashErr := containerFileVersion(existing, info)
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

func (manager *Manager) Read(input Request) (View, error) {
	file, info, err := manager.open(input.Path)
	if err != nil {
		return View{}, err
	}
	defer file.Close()
	version, err := containerFileVersion(file, info)
	if err != nil {
		return View{}, err
	}
	if input.Version != "" && input.Version != version {
		return View{}, errors.New("container file version changed")
	}
	limit := input.Limit
	if limit <= 0 {
		limit = 16384
	}
	if input.Offset < 0 || input.Offset > maxContainerTransfer || limit > maxContainerChunk {
		return View{}, errors.New("invalid container file window")
	}
	end := min(info.Size(), input.Offset+limit)
	if input.Offset > end {
		return View{}, errors.New("container file offset exceeds size")
	}
	readEnd := min(info.Size(), end+utf8.UTFMax-1)
	content, err := readAtUnchanged(file, info, input.Offset, readEnd-input.Offset, "container file changed during read")
	if err != nil {
		return View{}, err
	}
	if input.Offset > 0 && len(content) > 0 && !utf8.RuneStart(content[0]) {
		return View{}, errors.New("UTF-8 text page offset must be a character boundary")
	}
	var pageBytes int64
	for pageBytes < end-input.Offset {
		ch, width := utf8.DecodeRune(content[pageBytes:])
		if ch == utf8.RuneError && width == 1 {
			return View{}, errors.New("UTF-8 text page contains invalid encoding; use a binary file transfer")
		}
		if pageBytes+int64(width) > end-input.Offset {
			break
		}
		pageBytes += int64(width)
	}
	if pageBytes == 0 && len(content) > 0 {
		return View{}, errors.New("UTF-8 text page limit cannot fit the next character; increase limit")
	}
	end = input.Offset + pageBytes
	return View{Path: input.Path, Version: version, Bytes: info.Size(), Content: content[:pageBytes], Offset: input.Offset, NextOffset: end, Complete: end == info.Size()}, nil
}

func (manager *Manager) List(input Request) (Listing, error) {
	file, info, err := manager.open(input.Path)
	if err != nil {
		return Listing{}, err
	}
	defer file.Close()
	if !info.IsDir() {
		return Listing{}, errors.New("container listing needs a directory")
	}
	entries, err := file.ReadDir(10001)
	if err != nil && err != io.EOF {
		return Listing{}, err
	}
	if len(entries) > 10000 {
		return Listing{}, errors.New("container directory listing exceeds its bound")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	if input.Offset < 0 {
		return Listing{}, errors.New("invalid listing offset")
	}
	limit := input.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		return Listing{}, errors.New("container listing page is too large")
	}
	start := min(int64(len(entries)), input.Offset)
	end := min(int64(len(entries)), start+limit)
	views := make([]View, 0, end-start)
	for _, entry := range entries[start:end] {
		if fi, err := entry.Info(); err == nil && (fi.IsDir() || fi.Mode().IsRegular()) {
			views = append(views, View{Path: filepath.Join(input.Path, entry.Name()), Bytes: fi.Size(), Directory: fi.IsDir()})
		}
	}
	listing := Listing{Entries: views}
	if end < int64(len(entries)) {
		listing.NextOffset = &end
	}
	return listing, nil
}

func (manager *Manager) Mutate(action string, input Request) (View, error) {
	path, err := containerPath(input.Path)
	if err != nil || path == "." {
		return View{}, errors.New("container mutation needs a non-root path")
	}
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	if err := manager.verifyParentDir(path); err != nil {
		return View{}, err
	}
	switch action {
	case "file-mkdir":
		err = manager.root.Mkdir(path, 0755)
	case "file-delete":
		if input.Recursive {
			err = manager.root.RemoveAll(path)
		} else {
			err = manager.root.Remove(path)
		}
	case "file-rename":
		var dest string
		if dest, err = containerPath(input.Destination); err != nil || dest == "." {
			return View{}, errors.New("invalid container rename destination")
		}
		if !input.Overwrite {
			err = manager.renameExclusive(path, dest)
		} else if err = manager.verifyParentDir(dest); err == nil {
			err = manager.root.Rename(path, dest)
		}
	default:
		return View{}, errors.New("unsupported container mutation")
	}
	if err != nil {
		return View{}, err
	}
	return View{Path: input.Path, Complete: true}, nil
}

func (manager *Manager) existingTransferLocked(id string, upload bool, path string, bytes int64, sha, version string) (View, bool, error) {
	if prev := manager.transfers[id]; prev != nil {
		if prev.upload != upload || prev.path != path || prev.expected != version || (upload && (prev.bytes != bytes || prev.version != sha)) {
			return View{}, false, errors.New("transfer identity has different input")
		}
		return manager.transferView(prev), true, nil
	}
	if len(manager.transfers) >= 8 {
		return View{}, false, errors.New("active file transfer limit reached")
	}
	return View{}, false, nil
}

func (manager *Manager) checkTransfer(id string, upload bool, path string, bytes int64, sha, version string) (View, bool, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return manager.existingTransferLocked(id, upload, path, bytes, sha, version)
}

func (manager *Manager) BeginUpload(input Request) (View, error) {
	if !procutil.CommandIDPattern.MatchString(input.ID) || input.Bytes < 0 || input.Bytes > maxContainerTransfer || len(input.SHA256) != 64 {
		return View{}, errors.New("invalid upload identity or size")
	}
	if _, err := hex.DecodeString(input.SHA256); err != nil {
		return View{}, errors.New("invalid upload digest")
	}
	path, err := containerPath(input.Path)
	if err != nil || path == "." {
		return View{}, errors.New("invalid upload destination")
	}
	if view, found, err := manager.checkTransfer(input.ID, true, path, input.Bytes, input.SHA256, input.Version); found || err != nil {
		return view, err
	}
	mode, err := manager.verifyUploadDestination(input.Path, input.Version, "upload destination version changed")
	if err != nil {
		return View{}, err
	}
	if err := manager.verifyParentDir(path); err != nil {
		return View{}, errors.New("upload destination filesystem is unavailable")
	}
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	if view, found, err := manager.existingTransferLocked(input.ID, true, path, input.Bytes, input.SHA256, input.Version); found || err != nil {
		return view, err
	}
	tmp := filepath.Join(filepath.Dir(path), ".kabiro-upload-"+input.ID)
	file, err := manager.root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return View{}, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return View{}, err
	}
	tr := &containerTransfer{id: input.ID, path: path, file: file, temporary: tmp, bytes: input.Bytes, version: input.SHA256, expected: input.Version, mode: mode, upload: true, before: info, expires: time.Now().Add(30 * time.Minute)}
	manager.transfers[input.ID] = tr
	return manager.transferView(tr), nil
}

func (manager *Manager) transferView(tr *containerTransfer) View {
	return View{ID: tr.id, Path: "/" + tr.path, Version: tr.version, Bytes: tr.bytes, NextOffset: tr.written, Complete: tr.complete}
}

func (manager *Manager) Upload(input Request) (View, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	tr := manager.transfers[input.ID]
	if tr == nil || !tr.upload || tr.complete || input.Offset < 0 || input.Offset > tr.bytes || len(input.Content) > maxContainerChunk || input.Offset+int64(len(input.Content)) > tr.bytes {
		return View{}, errors.New("upload chunk is unavailable")
	}
	if input.Offset < tr.written {
		if input.Offset+int64(len(input.Content)) > tr.written {
			return View{}, errors.New("upload chunk overlaps unconfirmed bytes")
		}
		before := make([]byte, len(input.Content))
		if _, err := tr.file.ReadAt(before, input.Offset); err != nil || string(before) != string(input.Content) {
			return View{}, errors.New("repeated upload chunk has different bytes")
		}
		return manager.transferView(tr), nil
	}
	if input.Offset != tr.written {
		return View{}, errors.New("upload offset is not sequential")
	}
	n, err := tr.file.WriteAt(input.Content, input.Offset)
	if err != nil {
		return View{}, err
	}
	tr.written += int64(n)
	return manager.transferView(tr), nil
}

func (manager *Manager) CommitUpload(input Request) (View, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	tr := manager.transfers[input.ID]
	if tr == nil || !tr.upload {
		return View{}, errors.New("upload is unavailable")
	}
	if tr.complete {
		return manager.transferView(tr), nil
	}
	if tr.written != tr.bytes {
		return View{}, errors.New("upload bytes are incomplete")
	}
	info, err := tr.file.Stat()
	if err != nil {
		return View{}, err
	}
	if version, err := containerFileVersion(tr.file, info); err != nil || version != tr.version {
		return View{}, errors.New("upload checksum does not match")
	}
	if _, err := manager.verifyUploadDestination("/"+tr.path, tr.expected, "upload destination changed before commit"); err != nil {
		return View{}, err
	}
	if err := tr.file.Chmod(tr.mode); err != nil {
		return View{}, err
	}
	if err := tr.file.Sync(); err != nil {
		return View{}, err
	}
	if pathInfo, err := manager.root.Lstat(tr.temporary); err != nil || !os.SameFile(info, pathInfo) {
		return View{}, errors.New("upload temporary identity changed")
	}
	if tr.expected == "" {
		err = manager.renameExclusive(tr.temporary, tr.path)
	} else {
		err = manager.root.Rename(tr.temporary, tr.path)
	}
	if err != nil {
		return View{}, err
	}
	tr.complete = true
	return manager.transferView(tr), nil
}

func (manager *Manager) BeginDownload(input Request) (View, error) {
	if !procutil.CommandIDPattern.MatchString(input.ID) {
		return View{}, errors.New("invalid download identity")
	}
	path, err := containerPath(input.Path)
	if err != nil {
		return View{}, err
	}
	if view, found, err := manager.checkTransfer(input.ID, false, path, 0, "", input.Version); found || err != nil {
		return view, err
	}
	file, info, err := manager.open(input.Path)
	if err != nil {
		return View{}, err
	}
	version, err := containerFileVersion(file, info)
	if err != nil || (input.Version != "" && input.Version != version) {
		file.Close()
		if err != nil {
			return View{}, err
		}
		return View{}, errors.New("download file version changed")
	}
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	if view, found, err := manager.existingTransferLocked(input.ID, false, path, 0, "", input.Version); found || err != nil {
		file.Close()
		return view, err
	}
	tr := &containerTransfer{id: input.ID, path: path, file: file, bytes: info.Size(), version: version, expected: input.Version, before: info, expires: time.Now().Add(30 * time.Minute)}
	manager.transfers[input.ID] = tr
	return manager.transferView(tr), nil
}

func (manager *Manager) Download(input Request) (View, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	tr := manager.transfers[input.ID]
	if tr == nil || tr.upload || input.Offset < 0 || input.Offset > tr.bytes {
		return View{}, errors.New("download is unavailable")
	}
	limit := input.Limit
	if limit <= 0 {
		limit = maxContainerChunk
	}
	if limit > maxContainerChunk {
		return View{}, errors.New("download chunk exceeds its bound")
	}
	info, err := tr.file.Stat()
	if err != nil || !fileUnchanged(tr.before, info) {
		return View{}, errors.New("download file changed")
	}
	end := min(tr.bytes, input.Offset+limit)
	content, err := readAtUnchanged(tr.file, info, input.Offset, end-input.Offset, "download file changed during read")
	if err != nil {
		return View{}, err
	}
	view := manager.transferView(tr)
	view.Offset, view.NextOffset, view.Content, view.Complete = input.Offset, end, content, end == tr.bytes
	return view, nil
}

func (manager *Manager) Status(input Request) (View, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	tr := manager.transfers[input.ID]
	if tr == nil {
		return View{}, errors.New("transfer handle is unavailable; do not recreate it")
	}
	return manager.transferView(tr), nil
}

func (manager *Manager) Sweep() {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	for id, tr := range manager.transfers {
		if !tr.expires.IsZero() && time.Now().After(tr.expires) {
			manager.releaseLocked(id)
		}
	}
}

func (manager *Manager) Release(input Request) error {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	manager.releaseLocked(input.ID)
	return nil
}

func (manager *Manager) releaseLocked(id string) {
	tr := manager.transfers[id]
	if tr == nil {
		return
	}
	if tr.upload && !tr.complete {
		if info, err := manager.root.Lstat(tr.temporary); err == nil && os.SameFile(tr.before, info) {
			_ = manager.root.Remove(tr.temporary)
		}
	}
	tr.file.Close()
	delete(manager.transfers, id)
}

func (manager *Manager) Close() {
	manager.mutex.Lock()
	for id := range manager.transfers {
		manager.releaseLocked(id)
	}
	manager.mutex.Unlock()
	manager.root.Close()
}
