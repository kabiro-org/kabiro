package workspacefiles

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func ownBundleTree(t *testing.T, root string) {
	t.Helper()
	if os.Geteuid() != 0 && os.Geteuid() != 1000 {
		t.Skip("Source mapping qualification requires UID 1000 or owned root fixture")
	}
	must(t, filepath.WalkDir(root, func(p string, _ os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		return os.Lchown(p, 1000, 1000)
	}))
}

func bundleFixture(t *testing.T) (string, *Source) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "project")
	must(t, os.Mkdir(root, 0755))
	for _, args := range [][]string{{"init", "-b", "main", root}, {"-C", root, "config", "kabiro.repositoryIdentity", "owned-project"}, {"-C", root, "config", "user.name", "Owned"}, {"-C", root, "config", "user.email", "owned@example.invalid"}} {
		out, err := exec.Command("git", args...).CombinedOutput()
		checkf(t, err == nil, "Git setup: %v %s", err, out)
	}
	for name, body := range map[string]string{"tracked": "base\n", ".gitignore": "private\n"} {
		must(t, os.WriteFile(filepath.Join(root, name), []byte(body), 0644))
	}
	for _, args := range [][]string{{"-C", root, "add", "."}, {"-C", root, "commit", "-m", "owned"}} {
		_, err := exec.Command("git", args...).Output()
		must(t, err)
	}
	must(t, os.WriteFile(filepath.Join(root, "tracked"), []byte("staged\n"), 0644))
	_, err := exec.Command("git", "-C", root, "add", "tracked").Output()
	must(t, err)
	for name, body := range map[string]string{"tracked": "dirty\n", "untracked": "untracked\n", "private": "private content never logged\n"} {
		must(t, os.WriteFile(filepath.Join(root, name), []byte(body), 0600))
	}
	must(t, os.Link(filepath.Join(root, "private"), filepath.Join(root, "internal-link")))
	must(t, os.Symlink("tracked", filepath.Join(root, "relative-link")))
	must(t, unix.Lsetxattr(filepath.Join(root, "tracked"), "user.kabiro", []byte{0, 1, 255, 10}, 0))
	ns := time.Unix(1_790_000_000, 123456789)
	must(t, unix.UtimesNanoAt(unix.AT_FDCWD, filepath.Join(root, "tracked"), []unix.Timespec{unix.NsecToTimespec(ns.UnixNano() - 123), unix.NsecToTimespec(ns.UnixNano())}, 0))
	ownBundleTree(t, root)
	source, err := Open(root)
	must(t, err)
	t.Cleanup(func() { source.Close() })
	return root, source
}

func bundleServiceCaller(t *testing.T, source *Source, access Access) func(op, epoch, body string) *httptest.ResponseRecorder {
	t.Helper()
	svc, err := NewService(source, access)
	must(t, err)
	t.Cleanup(svc.Revoke)
	return func(op, epoch, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/v1/workspaces/"+access.WorkspaceID+"/"+op, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+access.Token)
		r.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
		r.Header.Set("X-Kabiro-Source-Epoch", fmt.Sprint(access.Epoch))
		if epoch != "" {
			r.Header.Set("X-Kabiro-Writer-Epoch", epoch)
		}
		w := httptest.NewRecorder()
		svc.ServeHTTP(w, r)
		return w
	}
}

func TestSourceBundlePreservesDirtyGitLinksXattrsAndExactNanoseconds(t *testing.T) {
	root, source := bundleFixture(t)
	archive := tempFile(t, "source-")
	first, err := source.ExportBundle(archive)
	must(t, err)
	second, err := source.ExportBundle(tempFile(t, "source-"))
	check(t, err == nil && reflect.DeepEqual(first, second), "frozen retry changed bundle", err)
	restored := filepath.Join(t.TempDir(), "project")
	must(t, MaterializeBundle(archive, restored))
	for _, name := range []string{"tracked", "untracked", "private", ".git/index", ".git/HEAD", ".git/refs/heads/main", ".git/config"} {
		a, e1 := os.ReadFile(filepath.Join(root, name))
		b, e2 := os.ReadFile(filepath.Join(restored, name))
		checkf(t, e1 == nil && e2 == nil && bytes.Equal(a, b), "bytes differ for %s", name)
	}
	var a, b, link unix.Stat_t
	unix.Stat(filepath.Join(root, "tracked"), &a)
	unix.Stat(filepath.Join(restored, "tracked"), &b)
	check(t, a.Mtim == b.Mtim && a.Mode == b.Mode && a.Uid == b.Uid && a.Gid == b.Gid, "nanosecond/mode/owner changed")
	x := make([]byte, 16)
	n, err := unix.Lgetxattr(filepath.Join(restored, "tracked"), "user.kabiro", x)
	check(t, err == nil && bytes.Equal(x[:n], []byte{0, 1, 255, 10}), "binary xattr changed")
	unix.Stat(filepath.Join(restored, "private"), &b)
	unix.Stat(filepath.Join(restored, "internal-link"), &link)
	target, err := os.Readlink(filepath.Join(restored, "relative-link"))
	check(t, b.Ino == link.Ino && b.Nlink == 2 && err == nil && target == "tracked", "links changed")
	gitStatus := func(dir string) []byte { out, err := exec.Command("git", "-c", "safe.directory="+dir, "-C", dir, "status", "--porcelain=v1").Output(); must(t, err); return out }
	check(t, bytes.Equal(gitStatus(root), gitStatus(restored)), "Git status changed")
}

func TestSourceBundleRejectsEscapesAndUnsupportedOwnershipWithoutDroppingData(t *testing.T) {
	for _, kind := range []string{"symlink", "hardlink", "foreign-owner", "fifo"} {
		t.Run(kind, func(t *testing.T) {
			root, source := bundleFixture(t)
			outside := filepath.Join(t.TempDir(), "outside")
			must(t, os.WriteFile(outside, []byte("private"), 0600))
			switch kind {
			case "symlink":
				must(t, os.Symlink(outside, filepath.Join(root, "escape")))
			case "hardlink":
				must(t, os.Link(outside, filepath.Join(root, "escape")))
			case "foreign-owner":
				if os.Geteuid() != 0 {
					t.Skip("owned root fixture required")
				}
				must(t, os.Chown(filepath.Join(root, "tracked"), 1234, 1234))
			case "fifo":
				must(t, unix.Mkfifo(filepath.Join(root, "fifo"), 0600))
			}
			_, err := source.ExportBundle(tempFile(t, "source-"))
			data, rErr := os.ReadFile(outside)
			check(t, err != nil && rErr == nil && string(data) == "private", "unsafe export accepted or altered data")
		})
	}
}

func TestSourceMaterializeRejectsMaliciousArchiveBeforePublication(t *testing.T) {
	for _, name := range []string{"../outside", "/outside", "a/../../outside", "bad\\path"} {
		t.Run(name, func(t *testing.T) {
			file := tempFile(t, "archive-")
			w := tar.NewWriter(file)
			w.WriteHeader(&tar.Header{Name: ".", Typeflag: tar.TypeDir, Mode: 0755, Uid: 1000, Gid: 1000})
			w.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0644, Uid: 1000, Gid: 1000, Size: 1})
			w.Write([]byte("x"))
			w.Close()
			dest := filepath.Join(t.TempDir(), "project")
			err := MaterializeBundle(file, dest)
			_, sErr := os.Lstat(dest)
			check(t, err != nil && os.IsNotExist(sErr), "malicious archive accepted or published")
		})
	}
}

func TestSourceCheckpointProtocolFreezesDrainsAndRecoversLostReply(t *testing.T) {
	root, source := bundleFixture(t)
	call := bundleServiceCaller(t, source, Access{WorkspaceID: "owned-workspace", ServiceID: "owned-source", Epoch: 1, Token: strings.Repeat("a", 32), WriterEpoch: 1})
	first := call("checkpoint", "1", `{"writerEpoch":2,"checkpointId":"owned-checkpoint"}`)
	second := call("checkpoint", "1", `{"writerEpoch":2,"checkpointId":"owned-checkpoint"}`)
	check(t, first.Code == 200 && second.Code == 200 && first.Body.String() == second.Body.String(), "checkpoint or replay failed")
	check(t, call("write", "1", `{"path":"late","content":"bGF0ZQ=="}`).Code == 409 && call("checkpoint", "1", `{"writerEpoch":1,"checkpointId":"stale-checkpoint"}`).Code == 409, "old writer or stale epoch accepted")
	var bundle Bundle
	must(t, json.Unmarshal(first.Body.Bytes(), &bundle))
	var output bytes.Buffer
	for i := range bundle.Chunks {
		r := call("chunk", "1", fmt.Sprintf(`{"writerEpoch":2,"checkpointId":"owned-checkpoint","chunk":%d}`, i))
		check(t, r.Code == 200, "chunk unavailable")
		io.Copy(&output, r.Body)
	}
	_, sErr := os.Stat(filepath.Join(root, "tracked"))
	check(t, int64(output.Len()) == bundle.Bytes && sErr == nil, "truncated or dropped original data")
}

func TestSourceCheckpointFailureReasonsDoNotExposePrivatePaths(t *testing.T) {
	for _, tc := range []struct {
		err    error
		reason string
	}{
		{&os.PathError{Op: "open", Path: "private-source-name", Err: unix.EACCES}, "io-13"},
		{ErrPath, "path-boundary"}, {ErrConflict, "conflicting-writer"}, {ErrTooLarge, "size-limit"},
		{errSourceOwnershipMode, "ownership-mode"}, {errXattrEnumeration, "xattr-enumeration"},
		{errors.New("private arbitrary error text"), "unconfirmed"},
	} {
		checkf(t, checkpointFailureReason(tc.err) == tc.reason, "got %s want %s", checkpointFailureReason(tc.err), tc.reason)
	}
}

func TestSourceOwnerCheckpointKeepsTheChangeWriterEpochIndependent(t *testing.T) {
	_, source := bundleFixture(t)
	call := bundleServiceCaller(t, source, Access{WorkspaceID: "owned-roles", ServiceID: "owned-source", Epoch: 1, WriterEpoch: 42, OwnerEpoch: 7, Token: strings.Repeat("a", 32)})
	check(t, call("write", "7", `{"path":"wrong-owner-epoch","content":"eA=="}`).Code == 409, "owner epoch replaced writer grant")
	check(t, call("write", "42", `{"path":"tracked","content":"ZGlydHkK"}`).Code == 200, "current writer failed")
	check(t, call("fence", "", `{"writerEpoch":43,"writable":false}`).Code == 200 && call("write", "42", `{"path":"old-writer","content":"eA=="}`).Code == 409, "handoff did not fence old writer")
	check(t, call("fence", "", `{"writerEpoch":44,"writable":true}`).Code == 200 && call("write", "44", `{"path":"tracked","content":"ZGlydHkK"}`).Code == 200, "next writer failed")
	cp := `{"writerEpoch":8,"checkpointId":"owned-checkpoint"}`
	check(t, call("checkpoint", "", cp).Code == 200 && call("fence", "", `{"writerEpoch":45,"writable":true}`).Code == 409, "checkpoint or reopen check failed")
	check(t, call("fence", "", `{"writerEpoch":45,"writable":false}`).Code == 200 && call("checkpoint", "", cp).Code == 200, "fence changed checkpoint identity")
	check(t, call("checkpoint", "", `{"writerEpoch":7,"checkpointId":"owned-checkpoint"}`).Code == 409 && call("chunk", "", `{"writerEpoch":8,"checkpointId":"owned-checkpoint","chunk":0}`).Code == 200, "chunk epoch mismatch")
}

func TestSourceOwnerCheckpointDoesNotReplaceOrReopenChangeWriterAuthority(t *testing.T) {
	_, source := bundleFixture(t)
	call := bundleServiceCaller(t, source, Access{WorkspaceID: "owned-workspace", ServiceID: "owned-source", Epoch: 1, Token: strings.Repeat("a", 32), WriterEpoch: 41, OwnerEpoch: 1})
	check(t, call("fence", "", `{"writerEpoch":42,"writable":true}`).Code == 200 && call("write", "41", `{"path":"late","content":"bGF0ZQ=="}`).Code == 409 && call("write", "42", `{"path":"tracked","content":"ZGlydHkK"}`).Code == 200 && call("write", "1", `{"path":"late","content":"bGF0ZQ=="}`).Code == 409, "writer epoch mismatch")
	check(t, call("checkpoint", "", `{"writerEpoch":2,"checkpointId":"owned-checkpoint"}`).Code == 200 && call("checkpoint", "", `{"writerEpoch":3,"checkpointId":"owned-checkpoint"}`).Code == 409 && call("chunk", "", `{"writerEpoch":2,"checkpointId":"owned-checkpoint","chunk":0}`).Code == 200, "owner checkpoint epoch mismatch")
	check(t, call("fence", "", `{"writerEpoch":43,"writable":true}`).Code == 409 && call("write", "42", `{"path":"late","content":"bGF0ZQ=="}`).Code == 409, "frozen owner reopened")
}

func TestRestoreBundleMetadataRejectsInvalidBase64Xattr(t *testing.T) {
	dir := t.TempDir()
	must(t, os.WriteFile(filepath.Join(dir, "file"), []byte("ok"), 0600))
	for _, tc := range []struct{ name, key, val string }{{"invalid-key-base64", "KABIRO.xattr.!!!not-base64!!!", "AA=="}, {"invalid-val-base64", "KABIRO.xattr.dXNlci50ZXN0", "!!!not-base64!!!"}} {
		t.Run(tc.name, func(t *testing.T) {
			items := map[string]bundleTreeEntry{"file": {h: tar.Header{Name: "file", Typeflag: tar.TypeReg, Mode: 0600, Uid: os.Geteuid(), Gid: os.Getegid(), ModTime: time.Now(), PAXRecords: map[string]string{tc.key: tc.val}}}}
			check(t, restoreBundleMetadata(dir, []string{"file"}, items) != nil, "invalid xattr accepted")
		})
	}
}

func TestSourceArchiveDescriptorRejectsWritableAndForeignRootsWithoutChangingCRUD(t *testing.T) {
	root, source := bundleFixture(t)
	canonical, err := os.Open(root)
	must(t, err)
	defer canonical.Close()
	foreign, err := os.Open(t.TempDir())
	must(t, err)
	defer foreign.Close()
	check(t, source.AttachArchiveDescriptor(canonical) != nil && source.AttachArchiveDescriptor(foreign) != nil, "writable or foreign root accepted")
	_, err = source.Write("owned-after-rejected-view", []byte("owned"), "")
	must(t, err)
	data, err := os.ReadFile(root + "/owned-after-rejected-view")
	check(t, err == nil && string(data) == "owned", "Source CRUD lost canonical root")
}

type identityArchiveEntry struct {
	h    tar.Header
	body []byte
}

func identityXattr(name string, value []byte) (string, string) {
	return "KABIRO.xattr." + base64.RawURLEncoding.EncodeToString([]byte(name)), base64.StdEncoding.EncodeToString(value)
}

func identityFixture() []identityArchiveEntry {
	entries := []identityArchiveEntry{
		{h: tar.Header{Name: ".", Typeflag: tar.TypeDir, Mode: 0755}},
		{h: tar.Header{Name: ".git", Typeflag: tar.TypeDir, Mode: 0755}},
		{h: tar.Header{Name: ".git/objects", Typeflag: tar.TypeDir, Mode: 0755}},
		{h: tar.Header{Name: ".git/objects/history", Typeflag: tar.TypeReg, Mode: 0644}, body: []byte("retained committed history\n")},
		{h: tar.Header{Name: ".git/HEAD", Typeflag: tar.TypeReg, Mode: 0644}, body: []byte("ref: refs/heads/main\n")},
		{h: tar.Header{Name: "saved", Typeflag: tar.TypeReg, Mode: 0640}, body: []byte{0, 1, 255, 10}},
		{h: tar.Header{Name: "saved-alias", Typeflag: tar.TypeLink, Linkname: "saved", Mode: 0640}},
		{h: tar.Header{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "saved", Mode: 0777}},
		{h: tar.Header{Name: "nested", Typeflag: tar.TypeDir, Mode: 0750}},
		{h: tar.Header{Name: "nested/leaf", Typeflag: tar.TypeReg, Mode: 0600}, body: []byte("saved leaf\n")},
		{h: tar.Header{Name: "twin", Typeflag: tar.TypeReg, Mode: 0640}, body: []byte{0, 1, 255, 10}},
	}
	stamp := time.Unix(1_790_000_000, 123456789)
	for i := range entries {
		h := &entries[i].h
		h.Uid, h.Gid, h.Format, h.ModTime, h.AccessTime = 1000, 1000, tar.FormatPAX, stamp, stamp.Add(-123*time.Nanosecond)
		if h.Name == "saved" || h.Name == "saved-alias" || h.Name == "twin" {
			k, v := identityXattr("user.kabiro", []byte{0, 10, 255})
			ek, _ := identityXattr("user.empty", nil)
			h.PAXRecords = map[string]string{k: v, ek: ""}
		}
	}
	return entries
}

func identityEntry(t *testing.T, entries []identityArchiveEntry, name string) *identityArchiveEntry {
	t.Helper()
	for i := range entries {
		if entries[i].h.Name == name {
			return &entries[i]
		}
	}
	t.Fatalf("missing entry %q", name)
	return nil
}

func identityArchive(t *testing.T, entries []identityArchiveEntry) *os.File {
	t.Helper()
	file := tempFile(t, "identity-")
	w := tar.NewWriter(file)
	for _, entry := range entries {
		h := entry.h
		if h.Typeflag == tar.TypeReg {
			h.Size = int64(len(entry.body))
		}
		must(t, w.WriteHeader(&h))
		if len(entry.body) != 0 && h.Typeflag == tar.TypeReg {
			_, err := w.Write(entry.body)
			must(t, err)
		}
	}
	must(t, w.Close())
	return file
}

func inspectIdentity(t *testing.T, file *os.File) Bundle {
	t.Helper()
	bundle, err := InspectBundle(file)
	must(t, err)
	d, err := hex.DecodeString(bundle.TreeSHA256)
	check(t, err == nil && len(d) == sha256.Size, "missing tree identity")
	return bundle
}

func TestBundleIdentityExcludesOnlyAccessTimeFromRestorableMetadata(t *testing.T) {
	entries := identityFixture()
	identityEntry(t, entries, "nested/leaf").body = bytes.Repeat([]byte{0, 1, 255}, SourceChunkBytes/3+37)
	firstFile := identityArchive(t, entries)
	first := inspectIdentity(t, firstFile)
	for i := range entries {
		entries[i].h.AccessTime = entries[i].h.AccessTime.Add(time.Nanosecond)
	}
	secondFile := identityArchive(t, entries)
	second := inspectIdentity(t, secondFile)
	check(t, first.SHA256 != second.SHA256 && !reflect.DeepEqual(first.Chunks, second.Chunks) && first.TreeSHA256 == second.TreeSHA256 && reflect.DeepEqual(first, inspectIdentity(t, firstFile)), "atime identity contract mismatch")
	for _, s := range []struct {
		file   *os.File
		bundle Bundle
	}{{firstFile, first}, {secondFile, second}} {
		data, err := os.ReadFile(s.file.Name())
		must(t, err)
		d := sha256.Sum256(data)
		var chunks []string
		for off := 0; off < len(data); off += SourceChunkBytes {
			cd := sha256.Sum256(data[off:min(off+SourceChunkBytes, len(data))])
			chunks = append(chunks, hex.EncodeToString(cd[:]))
		}
		check(t, s.bundle.Version == 1 && s.bundle.Bytes == int64(len(data)) && s.bundle.SHA256 == hex.EncodeToString(d[:]) && len(chunks) >= 2 && reflect.DeepEqual(s.bundle.Chunks, chunks), "raw archive proof changed")
	}
}

func TestBundleIdentityCanonicalizesArchiveOrderAndHardlinkRepresentative(t *testing.T) {
	first := inspectIdentity(t, identityArchive(t, identityFixture()))
	entries := identityFixture()
	saved, alias := identityEntry(t, entries, "saved"), identityEntry(t, entries, "saved-alias")
	alias.h.Typeflag, alias.h.Linkname, alias.body = tar.TypeReg, "", saved.body
	saved.h.Typeflag, saved.h.Linkname, saved.body = tar.TypeLink, "saved-alias", nil
	for i, j := 0, len(entries)-1; i < j; i, j = i+1, j-1 {
		entries[i], entries[j] = entries[j], entries[i]
	}
	file := identityArchive(t, entries)
	second := inspectIdentity(t, file)
	check(t, first.SHA256 != second.SHA256 && first.TreeSHA256 == second.TreeSHA256, "archive order changed tree identity")
	for range 8 {
		check(t, reflect.DeepEqual(second, inspectIdentity(t, file)), "nondeterministic identity")
	}
}

func TestBundleIdentityHashesAllContentAcrossChunksWithIdenticalStatMetadata(t *testing.T) {
	entries := identityFixture()
	entry := identityEntry(t, entries, "nested/leaf")
	entry.body = bytes.Repeat([]byte{0, 1, 255}, SourceChunkBytes)
	first := inspectIdentity(t, identityArchive(t, entries))
	entry.body[len(entry.body)-1] ^= 1
	check(t, inspectIdentity(t, identityArchive(t, entries)).TreeSHA256 != first.TreeSHA256, "late changed byte retained identity")
}

func TestBundleIdentityChangesForSavedTreeChanges(t *testing.T) {
	first := inspectIdentity(t, identityArchive(t, identityFixture()))
	forSaved := func(entries []identityArchiveEntry, fn func(*identityArchiveEntry)) {
		for _, name := range []string{"saved", "saved-alias"} {
			fn(identityEntry(t, entries, name))
		}
	}
	for _, tc := range []struct {
		name   string
		change func([]identityArchiveEntry)
	}{
		{"file-bytes", func(e []identityArchiveEntry) { identityEntry(t, e, "saved").body[0] ^= 1 }},
		{"file-size", func(e []identityArchiveEntry) { x := identityEntry(t, e, "saved"); x.body = append(x.body, 0) }},
		{"git-history", func(e []identityArchiveEntry) { identityEntry(t, e, ".git/objects/history").body[0] ^= 1 }},
		{"git-head", func(e []identityArchiveEntry) { identityEntry(t, e, ".git/HEAD").body[0] ^= 1 }},
		{"path-name", func(e []identityArchiveEntry) { identityEntry(t, e, "nested/leaf").h.Name = "nested/renamed" }},
		{"file-type", func(e []identityArchiveEntry) { x := identityEntry(t, e, "nested/leaf"); x.h.Typeflag, x.body = tar.TypeDir, nil }},
		{"file-mode", func(e []identityArchiveEntry) { forSaved(e, func(x *identityArchiveEntry) { x.h.Mode = 0644 }) }},
		{"root-mode", func(e []identityArchiveEntry) { e[0].h.Mode = 0750 }},
		{"directory-mode", func(e []identityArchiveEntry) { identityEntry(t, e, "nested").h.Mode = 0700 }},
		{"mtime-nanosecond", func(e []identityArchiveEntry) { forSaved(e, func(x *identityArchiveEntry) { x.h.ModTime = x.h.ModTime.Add(time.Nanosecond) }) }},
		{"directory-mtime-nanosecond", func(e []identityArchiveEntry) { e[0].h.ModTime = e[0].h.ModTime.Add(time.Nanosecond) }},
		{"xattr-value", func(e []identityArchiveEntry) { k, v := identityXattr("user.kabiro", []byte{0, 10, 254}); forSaved(e, func(x *identityArchiveEntry) { x.h.PAXRecords[k] = v }) }},
		{"xattr-name", func(e []identityArchiveEntry) { k, v := identityXattr("user.renamed", []byte{0, 10, 255}); forSaved(e, func(x *identityArchiveEntry) { x.h.PAXRecords = map[string]string{k: v} }) }},
		{"xattr-removed", func(e []identityArchiveEntry) { forSaved(e, func(x *identityArchiveEntry) { x.h.PAXRecords = nil }) }},
		{"empty-directory-xattr", func(e []identityArchiveEntry) { k, v := identityXattr("user.empty", nil); e[0].h.PAXRecords = map[string]string{k: v} }},
		{"symlink-target", func(e []identityArchiveEntry) { identityEntry(t, e, "link").h.Linkname = "twin" }},
		{"symlink-target-spelling", func(e []identityArchiveEntry) { identityEntry(t, e, "link").h.Linkname = "nested/../saved" }},
		{"hardlink-group", func(e []identityArchiveEntry) { identityEntry(t, e, "saved-alias").h.Linkname = "twin" }},
		{"hardlink-flattened", func(e []identityArchiveEntry) { a := identityEntry(t, e, "saved-alias"); a.h.Typeflag, a.h.Linkname, a.body = tar.TypeReg, "", identityEntry(t, e, "saved").body }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entries := identityFixture()
			tc.change(entries)
			check(t, inspectIdentity(t, identityArchive(t, entries)).TreeSHA256 != first.TreeSHA256, "changed tree retained identity")
		})
	}
	removed := identityFixture()
	removed = append(removed[:9], removed[10:]...)
	check(t, inspectIdentity(t, identityArchive(t, removed)).TreeSHA256 != first.TreeSHA256, "removed entry retained identity")
}

func identityInvalidFixtures() []struct {
	name   string
	change func([]identityArchiveEntry) []identityArchiveEntry
} {
	single := func(fn func(*tar.Header)) func([]identityArchiveEntry) []identityArchiveEntry {
		return func(e []identityArchiveEntry) []identityArchiveEntry { fn(&e[9].h); return e }
	}
	attr := func(name string, value []byte) func(*tar.Header) {
		return func(h *tar.Header) { k, v := identityXattr(name, value); h.PAXRecords = map[string]string{k: v} }
	}
	return []struct {
		name   string
		change func([]identityArchiveEntry) []identityArchiveEntry
	}{
		{"escape", single(func(h *tar.Header) { h.Name = "../outside" })},
		{"absolute", single(func(h *tar.Header) { h.Name = "/outside" })},
		{"unclean", single(func(h *tar.Header) { h.Name = "nested/../leaf" })},
		{"backslash", single(func(h *tar.Header) { h.Name = "nested\\leaf" })},
		{"path-bound", single(func(h *tar.Header) { h.Name = strings.Repeat("x", 4097) })},
		{"owner", single(func(h *tar.Header) { h.Uid = 1001 })},
		{"group", single(func(h *tar.Header) { h.Gid = 1001 })},
		{"privileged-mode", single(func(h *tar.Header) { h.Mode = 04755 })},
		{"unsupported-type", single(func(h *tar.Header) { h.Typeflag = tar.TypeFifo })},
		{"missing-root", func(e []identityArchiveEntry) []identityArchiveEntry { return e[1:] }},
		{"duplicate", func(e []identityArchiveEntry) []identityArchiveEntry { return append(e, e[9]) }},
		{"missing-parent", func(e []identityArchiveEntry) []identityArchiveEntry { return append(e[:8], e[9:]...) }},
		{"symlink-parent", func(e []identityArchiveEntry) []identityArchiveEntry { e[8].h.Typeflag, e[8].h.Linkname, e[8].h.Mode = tar.TypeSymlink, "saved", 0777; return e }},
		{"root-not-directory", func(e []identityArchiveEntry) []identityArchiveEntry { e[0].h.Typeflag = tar.TypeReg; return e }},
		{"symlink-escape", single(func(h *tar.Header) { h.Typeflag, h.Linkname, h.Mode = tar.TypeSymlink, "../../outside", 0777 })},
		{"symlink-mode", func(e []identityArchiveEntry) []identityArchiveEntry { e[7].h.Mode = 0700; return e }},
		{"hardlink-escape", single(func(h *tar.Header) { h.Typeflag, h.Linkname = tar.TypeLink, "../outside" })},
		{"hardlink-missing", single(func(h *tar.Header) { h.Typeflag, h.Linkname = tar.TypeLink, "missing" })},
		{"hardlink-not-regular", single(func(h *tar.Header) { h.Typeflag, h.Linkname = tar.TypeLink, "saved-alias" })},
		{"hardlink-mode", func(e []identityArchiveEntry) []identityArchiveEntry { e[6].h.Mode = 0600; return e }},
		{"hardlink-atime", func(e []identityArchiveEntry) []identityArchiveEntry { e[6].h.AccessTime = e[6].h.AccessTime.Add(time.Nanosecond); return e }},
		{"hardlink-xattrs", func(e []identityArchiveEntry) []identityArchiveEntry { e[6].h.PAXRecords = nil; return e }},
		{"xattr-namespace", single(attr("security.kabiro", []byte("unsupported")))},
		{"xattr-nul", single(attr("user.bad\x00name", nil))},
		{"xattr-name-alias", single(func(h *tar.Header) { h.PAXRecords = map[string]string{"KABIRO.xattr.dXNlci54eB": "AA=="} })},
		{"xattr-value-alias", single(func(h *tar.Header) { k, _ := identityXattr("user.kabiro", nil); h.PAXRecords = map[string]string{k: "AB=="} })},
		{"unknown-pax", single(func(h *tar.Header) { h.PAXRecords = map[string]string{"KABIRO.unknown": "unsupported"} })},
		{"ctime", single(func(h *tar.Header) { h.ChangeTime = h.ModTime })},
		{"mtime-overflow", single(func(h *tar.Header) { h.ModTime = time.Unix(1<<40, 0) })},
	}
}

func TestBundleIdentityInspectionRejectsUnsafeOrUnrestorableTrees(t *testing.T) {
	for _, tc := range identityInvalidFixtures() {
		t.Run(tc.name, func(t *testing.T) {
			b, err := InspectBundle(identityArchive(t, tc.change(identityFixture())))
			check(t, err != nil && b.TreeSHA256 == "", "invalid tree inspected")
		})
	}
}

func TestBundleIdentityMaterializationKeepsValidatorRejectsBeforePublication(t *testing.T) {
	for _, tc := range identityInvalidFixtures() {
		t.Run(tc.name, func(t *testing.T) {
			dest := filepath.Join(t.TempDir(), "project")
			err := MaterializeBundle(identityArchive(t, tc.change(identityFixture())), dest)
			_, sErr := os.Lstat(dest)
			check(t, err != nil && os.IsNotExist(sErr), "invalid tree materialized")
		})
	}
}

func TestBundleIdentityRejectsTruncatedContentAndBundleByteBounds(t *testing.T) {
	file := identityArchive(t, []identityArchiveEntry{
		{h: tar.Header{Name: ".", Typeflag: tar.TypeDir, Mode: 0755, Uid: 1000, Gid: 1000}},
		{h: tar.Header{Name: "saved", Typeflag: tar.TypeReg, Mode: 0600, Uid: 1000, Gid: 1000}, body: bytes.Repeat([]byte{1}, 2048)},
	})
	_, err := file.Seek(0, io.SeekStart)
	must(t, err)
	for r := tar.NewReader(file); ; {
		h, err := r.Next()
		must(t, err)
		if h.Name == "saved" {
			off, err := file.Seek(0, io.SeekCurrent)
			must(t, err)
			must(t, file.Truncate(off+h.Size-1))
			break
		}
	}
	b, err := InspectBundle(file)
	check(t, err != nil && b.TreeSHA256 == "", "truncated archive accepted")
	must(t, file.Truncate(MaxSourceBundleBytes+1))
	b, err = InspectBundle(file)
	check(t, err != nil && b.TreeSHA256 == "", "oversized archive accepted")
	var hdr bytes.Buffer
	must(t, tar.NewWriter(&hdr).WriteHeader(&tar.Header{Name: "large", Typeflag: tar.TypeReg, Mode: 0600, Uid: 1000, Gid: 1000, Size: MaxSourceBundleBytes + 1}))
	_, err = inspectBundleTree(&hdr)
	check(t, err != nil, "oversized declared content accepted")
}

func TestBundleIdentityRejectsOversizedPAXBeforeAllocatingXattrMetadata(t *testing.T) {
	var hdr bytes.Buffer
	must(t, tar.NewWriter(&hdr).WriteHeader(&tar.Header{Name: "PaxHeaders/owned", Typeflag: tar.TypeReg, Mode: 0600, Size: 1<<20 + 1}))
	data := hdr.Bytes()
	data[156] = tar.TypeXHeader
	copy(data[148:156], "        ")
	var sum int
	for _, v := range data {
		sum += int(v)
	}
	copy(data[148:156], fmt.Sprintf("%06o\x00 ", sum))
	file := tempFile(t, "oversized-pax-")
	_, err := file.Write(data)
	must(t, err)
	b, err := InspectBundle(file)
	check(t, err != nil && b.TreeSHA256 == "", "oversized PAX accepted")
}

func TestBundleIdentityWireFieldIsOptionalButPresentOnActualInspection(t *testing.T) {
	data, err := json.Marshal(Bundle{})
	check(t, err == nil && !bytes.Contains(data, []byte(`"treeSHA256"`)), "empty bundle emitted treeSHA256")
	b := inspectIdentity(t, identityArchive(t, identityFixture()))
	data, err = json.Marshal(b)
	check(t, err == nil && bytes.Contains(data, []byte(`"treeSHA256":"`+b.TreeSHA256+`"`)), "missing wire treeSHA256")
}

func TestBundleIdentityRepeatedExportImportSurvivesOrdinarySourceReads(t *testing.T) {
	_, source := bundleFixture(t)
	var expected string
	for round := range 3 {
		output := tempFile(t, "source-")
		bundle, err := source.ExportBundle(output)
		must(t, err)
		check(t, len(bundle.TreeSHA256) == sha256.Size*2, "missing semantic identity")
		if round == 0 {
			expected = bundle.TreeSHA256
		}
		check(t, bundle.TreeSHA256 == expected, "export/import changed tree identity")
		dest := filepath.Join(t.TempDir(), "project")
		must(t, MaterializeBundle(output, dest))
		restored, err := Open(dest)
		must(t, err)
		t.Cleanup(func() { restored.Close() })
		source = restored
		_, err = source.Read("tracked")
		must(t, err)
		_, err = source.List("")
		must(t, err)
	}
}

func TestBundleDirectoryReadPreservesItsOwnAtimeAndRejectsForeignMetadata(t *testing.T) {
	root := t.TempDir()
	must(t, os.WriteFile(filepath.Join(root, "saved"), []byte("retained bytes"), 0600))
	stamp := []unix.Timespec{{Sec: 1790000000, Nsec: 123456666}, {Sec: 1790000000, Nsec: 123456789}}
	must(t, unix.UtimesNanoAt(unix.AT_FDCWD, root, stamp, 0))
	info, err := os.Stat(root)
	must(t, err)
	orig := *info.Sys().(*syscall.Stat_t)
	reads := make(bundleDirectoryReads)
	for range 2 {
		dir, err := os.Open(root)
		must(t, err)
		entries, err := reads.read(dir)
		dir.Close()
		check(t, err == nil && len(entries) == 1, "bounded read failed", err)
		var cur unix.Stat_t
		must(t, unix.Stat(root, &cur))
		exp, err := reads.rebase(orig)
		check(t, err == nil && sameBundleStat(exp, cur) && cur.Atim == stamp[0] && cur.Mtim == stamp[1], "directory read changed metadata")
	}
	must(t, os.Chmod(root, 0750))
	dir, err := os.Open(root)
	must(t, err)
	defer dir.Close()
	_, err = reads.read(dir)
	info, sErr := os.Stat(root)
	check(t, errors.Is(err, ErrConflict) && sErr == nil && info.Mode().Perm() == 0750, "foreign metadata rebased or repaired")
}

func TestBundleExportSerializesOtherSourceDirectoryReaders(t *testing.T) {
	if os.Geteuid() != 0 && (os.Geteuid() != 1000 || os.Getegid() != 1000) {
		t.Skip("Source export qualification requires UID/GID 1000 or owned root fixture")
	}
	root := t.TempDir()
	if os.Geteuid() == 0 {
		must(t, os.Chown(root, 1000, 1000))
	}
	source, err := Open(root)
	must(t, err)
	defer source.Close()
	output := tempFile(t, "bundle-")
	source.writes.Lock()
	locked := true
	unlock := func() {
		if locked {
			source.writes.Unlock()
			locked = false
		}
	}
	defer unlock()
	exportDone := make(chan error, 1)
	go func() { _, err := source.ExportBundle(output); exportDone <- err }()
	exclusive := false
	for d := time.Now().Add(250 * time.Millisecond); time.Now().Before(d); time.Sleep(time.Millisecond) {
		if !source.life.TryRLock() {
			exclusive = true
			break
		}
		source.life.RUnlock()
	}
	if !exclusive {
		unlock()
		<-exportDone
		t.Fatal("Source readers can change directory atime during export")
	}
	listed := make(chan error, 1)
	go func() { _, err := source.List(""); listed <- err }()
	select {
	case <-listed:
		unlock()
		<-exportDone
		t.Fatal("Source listing overtook export")
	case <-time.After(20 * time.Millisecond):
	}
	unlock()
	must(t, <-exportDone)
	must(t, <-listed)
}

func TestBundleDirectoryReadDoesNotAdoptChangesBeforeItsFirstRead(t *testing.T) {
	root := t.TempDir()
	info, err := os.Stat(root)
	must(t, err)
	orig := *info.Sys().(*syscall.Stat_t)
	must(t, os.WriteFile(filepath.Join(root, "unexpected"), []byte("retained late bytes"), 0600))
	dir, err := os.Open(root)
	must(t, err)
	defer dir.Close()
	reads := make(bundleDirectoryReads)
	_, err = reads.read(dir)
	must(t, err)
	_, err = reads.rebase(orig)
	check(t, errors.Is(err, ErrConflict), "pre-read foreign change hidden")
}

func TestMaterializeBundleSyncsCompleteTreeBeforeSuccess(t *testing.T) {
	_, source := bundleFixture(t)
	archive := tempFile(t, "bundle-")
	want, err := source.ExportBundle(archive)
	must(t, err)
	dest, calls := filepath.Join(t.TempDir(), "project"), 0
	must(t, materializeBundle(archive, dest, func(fd int) error {
		calls++
		var opened, restored unix.Stat_t
		must(t, unix.Fstat(fd, &opened))
		must(t, unix.Stat(dest, &restored))
		check(t, opened.Dev == restored.Dev && opened.Ino == restored.Ino && opened.Mode&unix.S_IFMT == unix.S_IFDIR, "barrier does not own staging dir")
		tree, err := Open(dest)
		must(t, err)
		defer tree.Close()
		got, err := tree.ExportBundle(tempFile(t, "restored-"))
		check(t, err == nil && reflect.DeepEqual(got, want), "barrier ran before complete tree", err)
		return unix.Syncfs(fd)
	}))
	checkf(t, calls == 1, "expected 1 barrier call, got %d", calls)
}

func TestMaterializeBundleDurabilityFailureNeverSucceeds(t *testing.T) {
	for _, failure := range []error{unix.EIO, unix.ENOSYS} {
		t.Run(failure.Error(), func(t *testing.T) {
			_, source := bundleFixture(t)
			archive := tempFile(t, "bundle-")
			_, err := source.ExportBundle(archive)
			must(t, err)
			calls := 0
			err = materializeBundle(archive, filepath.Join(t.TempDir(), "project"), func(int) error { calls++; return failure })
			checkf(t, errors.Is(err, failure) && calls == 1, "calls=%d err=%v", calls, err)
		})
	}
}

func TestMappedSourceReadPreservesAccessTimeAndBoundsMappingsAcrossChunks(t *testing.T) {
	for _, size := range []int{0, 1, SourceChunkBytes - 1, SourceChunkBytes, SourceChunkBytes*2 + 37} {
		file := tempFile(t, "owned-source-")
		data := bytes.Repeat([]byte{0, 1, 2, 255}, (size+3)/4)[:size]
		_, err := file.Write(data)
		must(t, err)
		must(t, unix.UtimesNanoAt(unix.AT_FDCWD, file.Name(), []unix.Timespec{{Sec: 1790000000, Nsec: 123456788}, {Sec: 1790000000, Nsec: 123456789}}, 0))
		var before, after unix.Stat_t
		must(t, unix.Fstat(int(file.Fd()), &before))
		fd, err := unix.Open(file.Name(), unix.O_RDONLY|unix.O_NOATIME|unix.O_CLOEXEC, 0)
		must(t, err)
		var out bytes.Buffer
		err = writeMappedSource(&out, fd, int64(size))
		unix.Close(fd)
		must(t, err)
		check(t, bytes.Equal(out.Bytes(), data) && unix.Fstat(int(file.Fd()), &after) == nil && before.Atim == after.Atim && before.Mtim == after.Mtim && before.Ctim == after.Ctim, "mapped read mismatch or changed timestamps")
	}
}

type truncatedMappedSource struct{ file *os.File }

func (w truncatedMappedSource) Write(data []byte) (int, error) {
	if err := w.file.Truncate(0); err != nil {
		return 0, err
	}
	if data[len(data)-1] == 255 {
		return 0, io.ErrUnexpectedEOF
	}
	return len(data), nil
}

func TestMappedSourceForeignTruncateFailsClosedWithoutCrashingService(t *testing.T) {
	file := tempFile(t, "owned-source-")
	_, err := file.Write(bytes.Repeat([]byte{255}, 4096))
	must(t, err)
	check(t, errors.Is(writeMappedSource(truncatedMappedSource{file}, int(file.Fd()), 4096), ErrConflict), "foreign truncate did not fail closed")
}

type shortMappedSource struct{}

func (shortMappedSource) Write(data []byte) (int, error) { return len(data) - 1, nil }

func TestMappedSourceShortArchiveWriteIsNotAccepted(t *testing.T) {
	file := tempFile(t, "owned-source-")
	_, err := file.Write([]byte("owned"))
	must(t, err)
	check(t, errors.Is(writeMappedSource(shortMappedSource{}, int(file.Fd()), 5), io.ErrShortWrite), "short write accepted")
}

func TestBundleRechecksDirectoryEntriesAndFileMetadataBeforePublication(t *testing.T) {
	for _, tc := range []struct {
		name, entry string
		mutate      func(*testing.T, string, string)
	}{
		{"directory-entry", ".", func(t *testing.T, root, _ string) { must(t, os.WriteFile(filepath.Join(root, "late-unknown-file"), []byte("retained late bytes"), 0600)) }},
		{"file-mode", "tracked", func(t *testing.T, root, name string) { must(t, os.Chmod(filepath.Join(root, name), 0640)) }},
		{"file-xattr", "tracked", func(t *testing.T, root, name string) { must(t, unix.Lsetxattr(filepath.Join(root, name), "user.late", []byte("retained attribute"), 0)) }},
		{"file-inode", "tracked", func(t *testing.T, root, name string) {
			must(t, os.WriteFile(filepath.Join(root, "replacement"), []byte("replacement bytes"), 0600))
			must(t, os.Rename(filepath.Join(root, "replacement"), filepath.Join(root, name)))
		}},
		{"symlink-inode", "relative-link", func(t *testing.T, root, name string) {
			must(t, os.Remove(filepath.Join(root, name)))
			must(t, os.Symlink("untracked", filepath.Join(root, name)))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, source := bundleFixture(t)
			if tc.name == "directory-entry" {
				must(t, unix.UtimesNanoAt(unix.AT_FDCWD, root, []unix.Timespec{{Sec: 1790000000, Nsec: 1}, {Sec: 1790000000, Nsec: 2}}, 0))
			}
			info, err := os.Lstat(filepath.Join(root, tc.entry))
			must(t, err)
			exp := *info.Sys().(*syscall.Stat_t)
			attrs, err := sourceXattrs(filepath.Join(root, tc.entry))
			must(t, err)
			must(t, source.verifyBundleEntry(tc.entry, exp, attrs))
			tc.mutate(t, root, tc.entry)
			err = source.verifyBundleEntry(tc.entry, exp, attrs)
			_, lErr := os.Lstat(filepath.Join(root, tc.entry))
			check(t, errors.Is(err, ErrConflict) && lErr == nil, "changed metadata accepted or removed Source")
		})
	}
}

func TestBundleRechecksDirectoryNamesEvenWithoutRelyingOnTimestampResolution(t *testing.T) {
	root, source := bundleFixture(t)
	before, err := source.bundleChildren(".")
	must(t, err)
	must(t, source.verifyBundleChildren(".", before))
	must(t, os.WriteFile(filepath.Join(root, "late-unknown-file"), []byte("retained late bytes"), 0600))
	check(t, errors.Is(source.verifyBundleChildren(".", before), ErrConflict), "late unknown dir entry omitted")
}

func TestSourceBundleNativeArchiveViewRoundTrip(t *testing.T) {
	expected := os.Getenv("KABIRO_NATIVE_SOURCE_CODEC_ACTOR_UID")
	if expected == "" {
		t.Skip("explicit owned native Actor proof")
	}
	actual, err := os.ReadFile("/run/ate/identity/uid")
	check(t, err == nil && strings.TrimSpace(string(actual)) == expected && regexp.MustCompile(`^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$`).MatchString(expected) && os.Geteuid() == 0 && os.Getegid() == 0, "native archive proof requires Actor projection and root")
	attach := func(source *Source) {
		t.Helper()
		target := filepath.Join(t.TempDir(), "archive-view")
		must(t, os.Mkdir(target, 0700))
		must(t, unix.Mount(source.root.Name(), target, "", unix.MS_BIND, ""))
		flags := uintptr(unix.MS_BIND | unix.MS_REMOUNT | unix.MS_RDONLY | unix.MS_NOATIME | unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
		if err := unix.Mount("", target, "", flags, ""); err != nil {
			_ = unix.Unmount(target, 0)
			t.Fatal(err)
		}
		file, err := os.Open(target)
		if err != nil {
			_ = unix.Unmount(target, 0)
			t.Fatal(err)
		}
		t.Cleanup(func() {
			source.Close()
			file.Close()
			if err := unix.Unmount(target, 0); err != nil {
				t.Error(err)
			}
		})
		must(t, source.AttachArchiveDescriptor(file))
	}
	_, source := bundleFixture(t)
	attach(source)
	out := tempFile(t, "source-")
	first, err := source.ExportBundle(out)
	check(t, err == nil && first.Version == 1, "native bundle unavailable", err)
	dest := filepath.Join(t.TempDir(), "project")
	must(t, MaterializeBundle(out, dest))
	restored, err := Open(dest)
	must(t, err)
	attach(restored)
	second, err := restored.ExportBundle(tempFile(t, "source-copy-"))
	check(t, err == nil && reflect.DeepEqual(first, second), "native round trip changed bundle", err)
}

func TestSourceBundleRejectsRootLockfileWithoutChangingItsMetadata(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires owned root Linux fixture")
	}
	for _, rel := range []string{".devcontainer/devcontainer-lock.json", ".devcontainer-lock.json"} {
		t.Run(rel, func(t *testing.T) {
			root, source := bundleFixture(t)
			must(t, os.MkdirAll(filepath.Join(root, ".devcontainer"), 0755))
			must(t, os.Chown(filepath.Join(root, ".devcontainer"), 1000, 1000))
			lockfile := filepath.Join(root, rel)
			must(t, os.WriteFile(lockfile, []byte("{}\n"), 0644))
			stamp := time.Unix(1_790_000_000, 987654321)
			must(t, unix.UtimesNanoAt(unix.AT_FDCWD, lockfile, []unix.Timespec{unix.NsecToTimespec(stamp.UnixNano() - 123), unix.NsecToTimespec(stamp.UnixNano())}, 0))
			var before, after unix.Stat_t
			must(t, unix.Lstat(lockfile, &before))
			_, err := source.ExportBundle(tempFile(t, "source-"))
			check(t, err != nil && unix.Lstat(lockfile, &after) == nil && before == after, "root lockfile admitted or modified")
		})
	}
}

func TestSourceMaterializationRejectsRootMetadataBeforeCreatingAProject(t *testing.T) {
	for _, name := range []string{".", ".devcontainer-lock.json", ".devcontainer/devcontainer-lock.json"} {
		t.Run(name, func(t *testing.T) {
			archive := tempFile(t, "source-")
			w := tar.NewWriter(archive)
			headers := []*tar.Header{{Name: ".", Typeflag: tar.TypeDir, Mode: 0755, Uid: 1000, Gid: 1000}}
			if name == "." {
				headers[0].Uid, headers[0].Gid = 0, 0
			} else {
				if filepath.Dir(name) != "." {
					headers = append(headers, &tar.Header{Name: ".devcontainer", Typeflag: tar.TypeDir, Mode: 0755, Uid: 1000, Gid: 1000})
				}
				headers = append(headers, &tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0644, Uid: 0, Gid: 0})
			}
			for _, h := range headers {
				must(t, w.WriteHeader(h))
			}
			must(t, w.Close())
			dest := filepath.Join(t.TempDir(), "project")
			err := MaterializeBundle(archive, dest)
			_, sErr := os.Lstat(dest)
			check(t, err != nil && os.IsNotExist(sErr), "root metadata admitted or published")
		})
	}
}

func TestNativeBundleProbe(t *testing.T) {
	if os.Getenv("KABIRO_NATIVE_BUNDLE_PROBE") != "1" {
		t.Skip("explicit native Source bundle probe only")
	}
	token := os.Getenv("KABIRO_NATIVE_BUNDLE_TOKEN")
	check(t, os.Getpid() == 1 && os.Geteuid() == 1000 && os.Getegid() == 1000 && token != "", "probe requires PID1/1000 and token")
	os.Unsetenv("KABIRO_NATIVE_BUNDLE_TOKEN")
	type stat struct {
		Inode uint64        `json:"inode"`
		Mode  uint32        `json:"mode"`
		Links uint64        `json:"links"`
		UID   uint32        `json:"uid"`
		GID   uint32        `json:"gid"`
		Size  int64         `json:"size"`
		ATime unix.Timespec `json:"atime"`
		MTime unix.Timespec `json:"mtime"`
		CTime unix.Timespec `json:"ctime"`
	}
	observe := func(root string) map[string]stat {
		vals := map[string]stat{}
		for _, name := range []string{".", "file", "dir", "link", "hard"} {
			var v unix.Stat_t
			if unix.Lstat(filepath.Join(root, name), &v) == nil {
				vals[name] = stat{v.Ino, v.Mode, uint64(v.Nlink), v.Uid, v.Gid, v.Size, v.Atim, v.Mtim, v.Ctim}
			}
		}
		return vals
	}
	var mu sync.Mutex
	srv := &http.Server{Addr: ":18081", ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/probe" || r.URL.RawQuery != "" || r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(403)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		var results []map[string]any
		for _, kind := range []string{"empty", "file", "directory", "symlink", "hardlink"} {
			root, err := os.MkdirTemp("/probe", "case-")
			if err != nil {
				http.Error(w, "owned probe directory unavailable", http.StatusServiceUnavailable)
				return
			}
			stamp := time.Unix(1_790_000_000, 123456789)
			if kind != "empty" {
				err = os.WriteFile(filepath.Join(root, "file"), []byte("owned Source bytes\n"), 0644)
			}
			if err == nil && kind == "directory" {
				err = os.Mkdir(filepath.Join(root, "dir"), 0755)
			}
			if err == nil && kind == "symlink" {
				err = os.Symlink("file", filepath.Join(root, "link"))
			}
			if err == nil && kind == "hardlink" {
				err = os.Link(filepath.Join(root, "file"), filepath.Join(root, "hard"))
			}
			if err != nil {
				t.Error(err)
				http.Error(w, "probe setup failed", http.StatusServiceUnavailable)
				return
			}
			for _, name := range []string{"file", "dir", "link", "hard", "."} {
				p := filepath.Join(root, name)
				if _, err := os.Lstat(p); err == nil {
					if err = unix.UtimesNanoAt(unix.AT_FDCWD, p, []unix.Timespec{unix.NsecToTimespec(stamp.UnixNano() - 123), unix.NsecToTimespec(stamp.UnixNano())}, unix.AT_SYMLINK_NOFOLLOW); err != nil {
						t.Error(err)
					}
				}
			}
			before := observe(root)
			source, err := Open(root)
			output, createErr := os.CreateTemp("/probe", "bundle-")
			var bundle Bundle
			if err == nil && createErr == nil {
				bundle, err = source.ExportBundle(output)
			} else if err == nil {
				err = createErr
			}
			res := map[string]any{"kind": kind, "passed": err == nil, "before": before, "after": observe(root), "bundle": bundle}
			if err != nil {
				res["error"] = err.Error()
			}
			results = append(results, res)
			if source != nil {
				source.Close()
			}
			if output != nil {
				output.Close()
				os.Remove(output.Name())
			}
			os.RemoveAll(root)
		}
		regressions := []map[string]any{
			{"name": "own-read-metadata-and-foreign-write-rejection", "passed": t.Run("owned-directory-read", TestBundleDirectoryReadPreservesItsOwnAtimeAndRejectsForeignMetadata)},
			{"name": "foreign-change-before-first-read-rejected", "passed": t.Run("foreign-before-read", TestBundleDirectoryReadDoesNotAdoptChangesBeforeItsFirstRead)},
			{"name": "other-source-readers-serialized", "passed": t.Run("serialized-source-readers", TestBundleExportSerializesOtherSourceDirectoryReaders)},
		}
		json.NewEncoder(w).Encode(map[string]any{"cases": results, "regressions": regressions})
	})}
	lifetime, cancel := signal.NotifyContext(t.Context(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	ctx, stop := context.WithTimeout(lifetime, 5*time.Minute)
	defer stop()
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			t.Error(err)
			stop()
		}
	}()
	<-ctx.Done()
	srv.Close()
	check(t, !errors.Is(ctx.Err(), context.DeadlineExceeded), "native probe lifetime expired")
}
