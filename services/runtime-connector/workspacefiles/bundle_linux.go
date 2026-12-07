package workspacefiles

import (
	"archive/tar"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"runtime/debug"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const SourceChunkBytes = 1 << 20
const MaxSourceBundleBytes int64 = 4 << 30
const maxSourceEntries = 200_000

type Bundle struct {
	Version    int      `json:"version"`
	Bytes      int64    `json:"bytes"`
	SHA256     string   `json:"sha256"`
	Chunks     []string `json:"chunks"`
	TreeSHA256 string   `json:"treeSHA256,omitempty"`
}

type exportEntry struct {
	h    *tar.Header
	stat syscall.Stat_t
}

func bundlePath(name string) bool {
	return name == "." || (name != "" && len(name) <= 4096 && utf8.ValidString(name) &&
		!strings.ContainsAny(name, "\x00\\") && !strings.HasPrefix(name, "/") &&
		path.Clean(name) == name && name != ".." && !strings.HasPrefix(name, "../"))
}

func bundleLink(name, target string) bool {
	return target != "" && !strings.HasPrefix(target, "/") && !strings.ContainsAny(target, "\x00\\") &&
		bundlePath(path.Clean(path.Join(path.Dir(name), target)))
}

var (
	errSourceOwnershipMode = errors.New("unsupported Source ownership or mode")
	errSourceEntry         = errors.New("unsupported Source entry")
	errSourceEntryType     = errors.New("unsupported Source entry type")
	errExternalGit         = errors.New("external Git directory is unsupported")
	errXattrEnumeration    = errors.New("Source xattrs could not be enumerated")
	errXattrNamespace      = errors.New("unsupported Source xattr namespace")
	errXattrValue          = errors.New("Source xattr is unavailable")
	errExternalHardlink    = errors.New("Source hardlink leaves the checkout")
)

// Only development UID/GID 1000 is qualified for this Source slice. Other
// mappings, privileged modes, device nodes and non-user xattrs are refused,
// never silently flattened. Docker/volumes are outside this checkout boundary.
func bundleHeader(name string, info os.FileInfo) (*tar.Header, error) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Mode&07000 != 0 {
		return nil, errSourceOwnershipMode
	}
	h, err := tar.FileInfoHeader(info, "")
	if err != nil {
		return nil, errSourceEntry
	}
	if stat.Uid != 1000 || stat.Gid != 1000 {
		return nil, errSourceOwnershipMode
	}
	h.Name, h.Uid, h.Gid, h.Uname, h.Gname = name, int(stat.Uid), int(stat.Gid), "", ""
	h.Format = tar.FormatPAX
	h.ModTime = time.Unix(stat.Mtim.Sec, stat.Mtim.Nsec)
	h.AccessTime = time.Unix(stat.Atim.Sec, stat.Atim.Nsec)
	h.ChangeTime = time.Time{} // Linux ctime is not settable; it is not claimed as restored.
	return h, nil
}

func sourceXattrs(filename string) (map[string]string, error) {
	n, err := unix.Llistxattr(filename, nil)
	if err != nil {
		return nil, errXattrEnumeration
	}
	if n > 1<<20 {
		return nil, ErrTooLarge
	}
	data := make([]byte, n)
	if _, err := unix.Llistxattr(filename, data); err != nil {
		return nil, err
	}
	result := map[string]string{}
	for _, key := range strings.Split(strings.TrimSuffix(string(data), "\x00"), "\x00") {
		if key == "" {
			continue
		}
		if !strings.HasPrefix(key, "user.") {
			return nil, errXattrNamespace
		}
		size, err := unix.Lgetxattr(filename, key, nil)
		if err != nil || size > 1<<20 {
			return nil, errXattrValue
		}
		value := make([]byte, size)
		if _, err := unix.Lgetxattr(filename, key, value); err != nil {
			return nil, err
		}
		result["KABIRO.xattr."+base64.RawURLEncoding.EncodeToString([]byte(key))] = base64.StdEncoding.EncodeToString(value)
	}
	return result, nil
}

func (source *Source) walkBundle(visit func(string, error) error) error {
	var walk func(string) error
	walk = func(name string) error {
		fd, err := unix.Openat2(int(source.root.Fd()), name, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC | unix.O_NOFOLLOW, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
		if err != nil {
			return err
		}
		file := os.NewFile(uintptr(fd), name)
		defer func() { _ = file.Close() }()
		info, err := file.Stat()
		if err != nil {
			return err
		}
		filename := source.root.Name()
		if name != "." {
			filename += "/" + name
		}
		if err := visit(filename, nil); err != nil {
			return err
		}
		if !info.IsDir() {
			return nil
		}
		directory, err := reopen(file, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOATIME)
		if err != nil {
			return err
		}
		defer func() { _ = directory.Close() }()
		entries, err := source.bundleReads.read(directory)
		if err != nil && err != io.EOF {
			return err
		}
		if len(entries) > maxSourceEntries {
			return ErrTooLarge
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, entry := range entries {
			child := path.Join(name, entry.Name())
			if err := walk(child); err != nil {
				return err
			}
		}
		return nil
	}
	return walk(".")
}

func sameBundleStat(expected syscall.Stat_t, current unix.Stat_t) bool {
	return uint64(expected.Dev) == uint64(current.Dev) && expected.Ino == current.Ino && expected.Mode == current.Mode && expected.Uid == current.Uid && expected.Gid == current.Gid && expected.Size == current.Size && expected.Nlink == current.Nlink &&
		expected.Mtim.Sec == current.Mtim.Sec && expected.Mtim.Nsec == current.Mtim.Nsec && expected.Atim.Sec == current.Atim.Sec && expected.Atim.Nsec == current.Atim.Nsec &&
		expected.Ctim.Sec == current.Ctim.Sec && expected.Ctim.Nsec == current.Ctim.Nsec
}

func (source *Source) verifyBundleEntry(name string, expected syscall.Stat_t, attrs map[string]string) error {
	var rebaseErr error
	expected, rebaseErr = source.bundleReads.rebase(expected)
	if rebaseErr != nil {
		return rebaseErr
	}
	fd, err := unix.Openat2(int(source.root.Fd()), name, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC | unix.O_NOFOLLOW, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
	if err != nil {
		return ErrConflict
	}
	defer func() { _ = unix.Close(fd) }()
	var current unix.Stat_t
	if unix.Fstat(fd, &current) != nil {
		return ErrConflict
	}
	// Plain Linux readlink preservation changes only the link's un-restorable
	// ctime. Native archive views are read-only/noatime and need no exception.
	if expected.Mode&unix.S_IFMT == unix.S_IFLNK && !readOnlyNoAtime(source.root) {
		expected.Ctim.Sec, expected.Ctim.Nsec = current.Ctim.Sec, current.Ctim.Nsec
	}
	if !sameBundleStat(expected, current) {
		return ErrConflict
	}
	filename := source.root.Name()
	if name != "." {
		filename += "/" + name
	}
	actual, err := sourceXattrs(filename)
	if err != nil {
		return err
	}
	wanted := map[string]string{}
	for key, value := range attrs {
		if strings.HasPrefix(key, "KABIRO.xattr.") {
			wanted[key] = value
		}
	}
	if !reflect.DeepEqual(actual, wanted) {
		return ErrConflict
	}
	return nil
}

func (source *Source) bundleChildren(name string) ([]string, error) {
	fd, err := unix.Openat2(int(source.root.Fd()), name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOATIME, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer func() { _ = file.Close() }()
	entries, err := source.bundleReads.read(file)
	if err != nil && err != io.EOF {
		return nil, err
	}
	if len(entries) > maxSourceEntries {
		return nil, ErrTooLarge
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	return names, nil
}

func (source *Source) verifyBundleChildren(name string, expected []string) error {
	current, err := source.bundleChildren(name)
	if err != nil {
		return err
	}
	if len(current) != len(expected) {
		return ErrConflict
	}
	for index, name := range current {
		if name != expected[index] {
			return ErrConflict
		}
	}
	return nil
}

func (source *Source) collectExportEntries(immutableAtime bool) ([]exportEntry, error) {
	var entries []exportEntry
	links := map[[2]uint64][]int{}
	root := source.root.Name()
	var total int64
	err := source.walkBundle(func(filename string, walkErr error) error {
		if walkErr != nil {
			return errors.New("complete Source enumeration failed")
		}
		name, err := filepath.Rel(root, filename)
		if err != nil || !bundlePath(name) || len(entries) >= maxSourceEntries {
			return ErrPath
		}
		info, err := os.Lstat(filename)
		if err != nil {
			return err
		}
		h, err := bundleHeader(name, info)
		if err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg && h.Typeflag != tar.TypeDir && h.Typeflag != tar.TypeSymlink {
			return errSourceEntryType
		}
		if name == ".git" && h.Typeflag != tar.TypeDir {
			return errExternalGit
		}
		if h.Typeflag == tar.TypeSymlink {
			h.Linkname, err = os.Readlink(filename)
			if err != nil || !bundleLink(name, h.Linkname) {
				return ErrPath
			}
			// readlink can update the link's atime even for an O_PATH descriptor.
			// Keep the supported timestamp exact across immutable export retries.
			if !immutableAtime {
				if err := unix.UtimesNanoAt(unix.AT_FDCWD, filename, []unix.Timespec{unix.NsecToTimespec(h.AccessTime.UnixNano()), unix.NsecToTimespec(h.ModTime.UnixNano())}, unix.AT_SYMLINK_NOFOLLOW); err != nil {
					return err
				}
			}
		}
		h.PAXRecords, err = sourceXattrs(filename)
		if err != nil {
			return err
		}
		stat := *info.Sys().(*syscall.Stat_t)
		if h.Typeflag == tar.TypeReg {
			total += stat.Size
			if total > MaxSourceBundleBytes {
				return ErrTooLarge
			}
			key := [2]uint64{uint64(stat.Dev), stat.Ino}
			links[key] = append(links[key], len(entries))
		}
		entries = append(entries, exportEntry{h, stat})
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, indices := range links {
		first := entries[indices[0]]
		if uint64(len(indices)) != uint64(first.stat.Nlink) {
			return nil, errExternalHardlink
		}
		for _, index := range indices[1:] {
			entries[index].h.Typeflag = tar.TypeLink
			entries[index].h.Linkname = first.h.Name
			entries[index].h.Size = 0
		}
	}
	return entries, nil
}

func (source *Source) writeExportArchive(w *tar.Writer, entries []exportEntry) error {
	for _, entry := range entries {
		if err := w.WriteHeader(entry.h); err != nil {
			return err
		}
		if entry.h.Typeflag != tar.TypeReg {
			continue
		}
		fd, err := unix.Openat2(int(source.root.Fd()), entry.h.Name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NOATIME, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
		if err != nil {
			return err
		}
		file := os.NewFile(uintptr(fd), entry.h.Name)
		var before, after unix.Stat_t
		err = unix.Fstat(fd, &before)
		if err == nil && !sameBundleStat(entry.stat, before) {
			err = ErrConflict
		}
		if err == nil {
			err = writeMappedSource(w, fd, entry.h.Size)
		}
		if err == nil {
			err = unix.Fstat(fd, &after)
		}
		_ = file.Close()
		if err != nil || before.Ino != after.Ino || before.Size != after.Size || before.Mtim != after.Mtim || before.Ctim != after.Ctim {
			return ErrConflict
		}
	}
	return nil
}

func (source *Source) verifyExportSnapshot(entries []exportEntry) error {
	children := map[string][]string{}
	for _, entry := range entries {
		if entry.h.Typeflag == tar.TypeDir {
			if _, exists := children[entry.h.Name]; !exists {
				children[entry.h.Name] = []string{}
			}
		}
		if entry.h.Name != "." {
			parent := path.Dir(entry.h.Name)
			children[parent] = append(children[parent], path.Base(entry.h.Name))
		}
	}
	for name, names := range children {
		sort.Strings(names)
		if err := source.verifyBundleChildren(name, names); err != nil {
			return err
		}
	}
	for _, entry := range entries {
		if err := source.verifyBundleEntry(entry.h.Name, entry.stat, entry.h.PAXRecords); err != nil {
			return err
		}
	}
	return nil
}

// ExportBundle is called only under Service.writes after its writer has been
// fenced. Native Actor callers additionally stop every Work writer and
// serialize controller Git operations before reaching this operation.
func (source *Source) ExportBundle(output *os.File) (Bundle, error) {
	// Source listings/watch setup can themselves update directory atime on
	// the native kernel. Join them too, not only cooperating content writers.
	source.life.Lock()
	defer source.life.Unlock()
	source.writes.Lock()
	defer source.writes.Unlock()
	if source.root == nil {
		return Bundle{}, os.ErrClosed
	}
	view := &Source{root: source.root, bundleReads: make(bundleDirectoryReads)}
	if source.archiveRoot != nil {
		view.root = source.archiveRoot
	}
	entries, err := view.collectExportEntries(readOnlyNoAtime(view.root))
	if err != nil {
		return Bundle{}, err
	}
	w := tar.NewWriter(output)
	if err := view.writeExportArchive(w, entries); err != nil {
		return Bundle{}, err
	}
	if err := view.verifyExportSnapshot(entries); err != nil {
		return Bundle{}, err
	}
	if err := w.Close(); err != nil {
		return Bundle{}, err
	}
	if err := output.Sync(); err != nil {
		return Bundle{}, err
	}
	return InspectBundle(output)
}

// The pinned gVisor runtime accepts O_NOATIME but read/pread/sendfile still
// update access time. Read-only mappings avoid that mutation on both the
// qualified native profile and Linux. Map only one bounded chunk at a time;
// never map an entire large checkout file or repair its timestamps afterward.
func writeMappedSource(output io.Writer, fd int, size int64) (err error) {
	previous := debug.SetPanicOnFault(true)
	defer debug.SetPanicOnFault(previous)
	defer func() {
		// A foreign truncate after the writer drain must fail closed instead of
		// crashing the Source process with SIGBUS or publishing a partial bundle.
		if recover() != nil {
			err = ErrConflict
		}
	}()
	for offset := int64(0); offset < size; offset += SourceChunkBytes {
		data, mapErr := unix.Mmap(fd, offset, int(min(int64(SourceChunkBytes), size-offset)), unix.PROT_READ, unix.MAP_PRIVATE)
		if mapErr != nil {
			return mapErr
		}
		err = func() error {
			defer func() { _ = unix.Munmap(data) }()
			n, writeErr := output.Write(data)
			if writeErr != nil {
				return writeErr
			}
			if n != len(data) {
				return io.ErrShortWrite
			}
			return nil
		}()
		if err != nil {
			return err
		}
	}
	return nil
}
