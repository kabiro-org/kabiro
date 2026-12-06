package workspacefiles

import (
	"archive/tar"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"os"
	"path"
	"reflect"
	"sort"
	"strings"
	"time"
)

func InspectBundle(file *os.File) (Bundle, error) {
	info, err := file.Stat()
	if err != nil || info.Size() > MaxSourceBundleBytes || info.Size() == 0 {
		return Bundle{}, ErrTooLarge
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return Bundle{}, err
	}
	result := Bundle{Version: 1, Bytes: info.Size()}
	sum := sha256.New()
	for {
		data := make([]byte, SourceChunkBytes)
		n, err := io.ReadFull(file, data)
		if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
			return Bundle{}, err
		}
		if n != 0 {
			sum.Write(data[:n])
			chunk := sha256.Sum256(data[:n])
			result.Chunks = append(result.Chunks, hex.EncodeToString(chunk[:]))
		}
		if err != nil {
			break
		}
	}
	result.SHA256 = hex.EncodeToString(sum.Sum(nil))
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return Bundle{}, err
	}
	tree, err := inspectBundleTree(file)
	if err != nil {
		return Bundle{}, err
	}
	result.TreeSHA256 = tree.sha256
	return result, nil
}

type bundleTreeEntry struct {
	h       tar.Header
	content [sha256.Size]byte
}

type bundleTree struct {
	items   map[string]bundleTreeEntry
	ordered []string
	sha256  string
}

func validateBundleHeader(h *tar.Header, items map[string]bundleTreeEntry) error {
	if !bundlePath(h.Name) || h.Mode < 0 || h.Mode & ^int64(0777) != 0 || len(items) >= maxSourceEntries {
		return ErrPath
	}
	if h.Uid != 1000 || h.Gid != 1000 {
		return ErrPath
	}
	if _, exists := items[h.Name]; exists {
		return errors.New("duplicate Source archive path")
	}
	if h.Typeflag != tar.TypeReg && h.Typeflag != tar.TypeDir && h.Typeflag != tar.TypeSymlink && h.Typeflag != tar.TypeLink {
		return errors.New("unsupported Source archive entry")
	}
	if h.Size < 0 || (h.Typeflag != tar.TypeReg && h.Size != 0) {
		return ErrPath
	}
	// Materialization uses nanosecond Unix timestamps. Refuse values that
	// would overflow that representation rather than attest a different tree.
	if !time.Unix(0, h.ModTime.UnixNano()).Equal(h.ModTime) ||
		(!h.AccessTime.IsZero() && !time.Unix(0, h.AccessTime.UnixNano()).Equal(h.AccessTime)) {
		return errors.New("unsupported Source timestamp")
	}
	// Linux symlink permissions are always 0777; chmod cannot restore a
	// different archive value without following the link.
	if h.Typeflag == tar.TypeSymlink && (h.Mode != 0777 || !bundleLink(h.Name, h.Linkname)) {
		return ErrPath
	}
	if h.Typeflag == tar.TypeLink && (!bundlePath(h.Linkname) || h.Linkname == ".") {
		return ErrPath
	}
	if h.Name == "." && h.Typeflag != tar.TypeDir {
		return ErrPath
	}
	return validateBundlePAX(h.PAXRecords)
}

func validateBundlePAX(records map[string]string) error {
	var attrNamesBytes int
	for key, value := range records {
		if key == "path" || key == "linkpath" || key == "mtime" || key == "atime" {
			continue
		}
		if !strings.HasPrefix(key, "KABIRO.xattr.") {
			return errors.New("unsupported Source PAX metadata")
		}
		encodedName := strings.TrimPrefix(key, "KABIRO.xattr.")
		name, err := base64.RawURLEncoding.DecodeString(encodedName)
		if err != nil || !strings.HasPrefix(string(name), "user.") || strings.ContainsRune(string(name), 0) ||
			base64.RawURLEncoding.EncodeToString(name) != encodedName {
			return ErrPath
		}
		data, err := base64.StdEncoding.DecodeString(value)
		if err != nil || base64.StdEncoding.EncodeToString(data) != value {
			return ErrPath
		}
		attrNamesBytes += len(name) + 1
		if attrNamesBytes > 1<<20 || len(data) > 1<<20 {
			return ErrTooLarge
		}
	}
	return nil
}

func resolveBundleLinks(items map[string]bundleTreeEntry) (map[string]string, error) {
	// A hardlink group is named by its lexically first path, not whichever
	// member the tar happens to store with data. Equal bytes in distinct inodes
	// remain distinct topology; archive ordering and inode numbers do not.
	links := map[string]string{}
	for name, entry := range items {
		if name != "." {
			parent, exists := items[path.Dir(name)]
			if !exists || parent.h.Typeflag != tar.TypeDir {
				return nil, ErrPath
			}
		}
		if entry.h.Typeflag == tar.TypeLink {
			target, exists := items[entry.h.Linkname]
			if !exists || target.h.Typeflag != tar.TypeReg || entry.h.Uid != target.h.Uid || entry.h.Gid != target.h.Gid || entry.h.Mode != target.h.Mode || !entry.h.ModTime.Equal(target.h.ModTime) || !entry.h.AccessTime.Equal(target.h.AccessTime) || !reflect.DeepEqual(entry.h.PAXRecords, target.h.PAXRecords) {
				return nil, ErrPath
			}
			first, exists := links[entry.h.Linkname]
			if !exists {
				first = entry.h.Linkname
			}
			if name < first {
				first = name
			}
			links[entry.h.Linkname] = first
		}
	}
	return links, nil
}

func hashBundleTree(tree *bundleTree, links map[string]string) string {
	identity := sha256.New()
	bundleIdentityString(identity, "Kabiro Source tree\x00v1")
	bundleIdentityUint64(identity, uint64(len(tree.items)))
	for _, name := range tree.ordered {
		entry := tree.items[name]
		h := entry.h
		kind := h.Typeflag
		if kind == tar.TypeLink {
			kind = tar.TypeReg
		}
		bundleIdentityString(identity, name)
		bundleIdentityUint64(identity, uint64(kind))
		bundleIdentityUint64(identity, uint64(h.Mode))
		bundleIdentityUint64(identity, uint64(h.Uid))
		bundleIdentityUint64(identity, uint64(h.Gid))
		bundleIdentityUint64(identity, uint64(h.ModTime.Unix()))
		bundleIdentityUint64(identity, uint64(h.ModTime.Nanosecond()))
		var attrs []string
		for key := range h.PAXRecords {
			if strings.HasPrefix(key, "KABIRO.xattr.") {
				attrs = append(attrs, key)
			}
		}
		sort.Strings(attrs)
		bundleIdentityUint64(identity, uint64(len(attrs)))
		for _, key := range attrs {
			// Validation requires canonical, injective encodings of both the
			// xattr name and binary value, including empty values.
			bundleIdentityString(identity, key)
			bundleIdentityString(identity, h.PAXRecords[key])
		}
		switch kind {
		case tar.TypeReg:
			target := name
			if h.Typeflag == tar.TypeLink {
				target = h.Linkname
				entry = tree.items[target]
			}
			first, exists := links[target]
			if !exists {
				first = target
			}
			bundleIdentityString(identity, first)
			bundleIdentityUint64(identity, uint64(entry.h.Size))
			bundleIdentityString(identity, string(entry.content[:]))
		case tar.TypeSymlink:
			bundleIdentityString(identity, h.Linkname)
		}
	}
	// Only atime (ordinary authenticated reads can change it) and unrestorable
	// ctime are excluded from saved filesystem metadata. Tar encoding details
	// are not tree state. This proves neither ROOTFS nor process continuity.
	return hex.EncodeToString(identity.Sum(nil))
}

// Inspection and materialization share the same bounded validation pass. Hash
// every regular file's bytes here, including Git/history, not a filesystem stat,
// Git object ID or archive checksum standing in for those bytes.
func inspectBundleTree(input io.Reader) (*bundleTree, error) {
	tree := &bundleTree{items: map[string]bundleTreeEntry{}}
	items := tree.items
	reader := tar.NewReader(io.LimitReader(input, MaxSourceBundleBytes+1))
	var total int64
	buffer := make([]byte, 32<<10)
	for {
		h, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, errors.New("invalid Source archive")
		}
		if err := validateBundleHeader(h, items); err != nil {
			return nil, err
		}
		total += h.Size
		if total > MaxSourceBundleBytes {
			return nil, ErrTooLarge
		}
		entry := bundleTreeEntry{h: *h}
		if h.Typeflag == tar.TypeReg {
			content := sha256.New()
			if n, err := io.CopyBuffer(content, reader, buffer); err != nil || n != h.Size {
				return nil, errors.New("invalid Source archive content")
			}
			copy(entry.content[:], content.Sum(nil))
		}
		items[h.Name] = entry
		tree.ordered = append(tree.ordered, h.Name)
	}
	if root, ok := items["."]; !ok || root.h.Typeflag != tar.TypeDir {
		return nil, ErrPath
	}
	links, err := resolveBundleLinks(items)
	if err != nil {
		return nil, err
	}
	sort.Strings(tree.ordered)
	tree.sha256 = hashBundleTree(tree, links)
	return tree, nil
}

func bundleIdentityUint64(output hash.Hash, value uint64) {
	var data [8]byte
	binary.BigEndian.PutUint64(data[:], value)
	_, _ = output.Write(data[:])
}

func bundleIdentityString(output hash.Hash, value string) {
	bundleIdentityUint64(output, uint64(len(value)))
	_, _ = io.WriteString(output, value)
}
