package workspacefiles

import (
	"archive/tar"
	"encoding/base64"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/sys/unix"
)

// MaterializeBundle creates a new, private staging checkout. It never writes
// through an existing tree, follows archive links, reclones, or deletes old data.
// The caller publishes this directory only after complete validation succeeds.
func MaterializeBundle(input *os.File, destination string) error {
	return materializeBundle(input, destination, unix.Syncfs)
}

func extractBundleFiles(input *os.File, destination string) error {
	if _, err := input.Seek(0, io.SeekStart); err != nil {
		return err
	}
	reader := tar.NewReader(input)
	for {
		h, err := reader.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		file, err := os.OpenFile(filepath.Join(destination, h.Name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, copyErr := io.CopyN(file, reader, h.Size)
		closeErr := file.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
}

func restoreBundleMetadata(destination string, ordered []string, items map[string]bundleTreeEntry) error {
	for i := len(ordered) - 1; i >= 0; i-- {
		name := ordered[i]
		h := items[name].h
		filename := filepath.Join(destination, name)
		if err := os.Lchown(filename, h.Uid, h.Gid); err != nil {
			return err
		}
		if h.Typeflag != tar.TypeSymlink {
			if err := os.Chmod(filename, os.FileMode(h.Mode)); err != nil {
				return err
			}
		}
		for key, value := range h.PAXRecords {
			if strings.HasPrefix(key, "KABIRO.xattr.") {
				attr, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(key, "KABIRO.xattr."))
				if err != nil {
					return err
				}
				data, err := base64.StdEncoding.DecodeString(value)
				if err != nil {
					return err
				}
				if err := unix.Lsetxattr(filename, string(attr), data, 0); err != nil {
					return err
				}
			}
		}
		atime := h.AccessTime
		if atime.IsZero() {
			atime = h.ModTime
		}
		if err := unix.UtimesNanoAt(unix.AT_FDCWD, filename, []unix.Timespec{unix.NsecToTimespec(atime.UnixNano()), unix.NsecToTimespec(h.ModTime.UnixNano())}, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			return err
		}
	}
	return nil
}

func materializeBundle(input *os.File, destination string, syncFilesystem func(int) error) error {
	if _, err := input.Seek(0, io.SeekStart); err != nil {
		return err
	}
	tree, err := inspectBundleTree(input)
	if err != nil {
		return err
	}
	items, ordered := tree.items, tree.ordered
	if err := os.Mkdir(destination, 0700); err != nil {
		return err
	}
	// Keep the private staging directory open before restoring its final mode.
	// One checked filesystem barrier below covers bytes, links and metadata;
	// per-file fsync here would precede the metadata restoration.
	directory, err := unix.Open(destination, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(directory) }()
	// Parents must precede children regardless of adversarial archive order.
	sort.Slice(ordered, func(i, j int) bool {
		return strings.Count(ordered[i], "/") < strings.Count(ordered[j], "/") || (strings.Count(ordered[i], "/") == strings.Count(ordered[j], "/") && ordered[i] < ordered[j])
	})
	for _, name := range ordered {
		if name != "." && items[name].h.Typeflag == tar.TypeDir {
			if err := os.Mkdir(filepath.Join(destination, name), 0700); err != nil {
				return err
			}
		}
	}
	if err := extractBundleFiles(input, destination); err != nil {
		return err
	}
	for _, name := range ordered {
		h := items[name].h
		filename := filepath.Join(destination, name)
		if h.Typeflag == tar.TypeLink {
			if err := os.Link(filepath.Join(destination, h.Linkname), filename); err != nil {
				return err
			}
		}
		if h.Typeflag == tar.TypeSymlink {
			if err := os.Symlink(h.Linkname, filename); err != nil {
				return err
			}
		}
	}
	if err := restoreBundleMetadata(destination, ordered, items); err != nil {
		return err
	}
	return syncFilesystem(directory)
}
