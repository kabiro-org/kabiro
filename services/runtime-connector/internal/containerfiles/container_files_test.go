package containerfiles

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func ownedContainerFiles(t *testing.T) (*Manager, string) {
	t.Helper()
	root := t.TempDir()
	mgr, err := NewManager(root)
	must(t, err)
	t.Cleanup(mgr.Close)
	return mgr, root
}

func fileSHA(content []byte) string {
	h := sha256.Sum256(content)
	return hex.EncodeToString(h[:])
}

func TestContainerFilesHaveVersionedReadsAndConfinedPaths(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	must(t, os.WriteFile(filepath.Join(root, "file"), []byte("owned-content"), 0644))
	if view, err := mgr.Read(Request{Path: "/file", Offset: 2, Limit: 5}); err != nil || string(view.Content) != "ned-c" || view.Version != fileSHA([]byte("owned-content")) || view.NextOffset != 7 {
		t.Fatal("incorrect scoped file read", err)
	}
	for _, p := range []string{"relative", "/../file", "/proc/self/environ", "/sys/kernel", "/dev/null"} {
		if _, err := mgr.Read(Request{Path: p}); err == nil {
			t.Fatal("unsafe path accepted", p)
		}
	}
	must(t, os.Symlink("../outside", filepath.Join(root, "escape")))
	if _, err := mgr.Read(Request{Path: "/escape"}); err == nil {
		t.Fatal("symlink escaped the assigned container root")
	}
	if _, err := mgr.Read(Request{Path: "/file", Version: strings.Repeat("a", 64)}); err == nil {
		t.Fatal("stale read version was accepted")
	}
}

func TestContainerTextPagesReconstructUTF8(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	for _, text := range []string{"A€B", "\ufeffA¢€😀B\ufeff", "\ufffd\x00é界🦊"} {
		must(t, os.WriteFile(filepath.Join(root, "text"), []byte(text), 0600))
		for _, limit := range []int64{4, 5, 6, 7} {
			var off int64
			var actual strings.Builder
			ver := fileSHA([]byte(text))
			for {
				page, err := mgr.Read(Request{Path: "/text", Offset: off, Limit: limit, Version: ver})
				must(t, err)
				if !utf8.Valid(page.Content) || int64(len(page.Content)) > limit || page.Offset != off || page.NextOffset != off+int64(len(page.Content)) || page.Version != ver || page.Bytes != int64(len(text)) {
					t.Fatalf("incorrect bounded text page: %#v", page)
				}
				actual.Write(page.Content)
				if page.Complete {
					break
				}
				if page.NextOffset <= off {
					t.Fatal("non-final page did not advance")
				}
				off = page.NextOffset
			}
			if actual.String() != text {
				t.Fatalf("reconstructed %q instead of %q", actual.String(), text)
			}
		}
	}
	must(t, os.WriteFile(filepath.Join(root, "text"), []byte("A€B"), 0600))
	first, err := mgr.Read(Request{Path: "/text", Limit: 2})
	if err != nil || string(first.Content) != "A" || first.NextOffset != 1 {
		t.Fatalf("split a trailing character: %#v, %v", first, err)
	}
	second, err := mgr.Read(Request{Path: "/text", Offset: first.NextOffset, Limit: 3, Version: first.Version})
	if err != nil || string(second.Content) != "€" || second.NextOffset != 4 {
		t.Fatalf("did not resume at the deferred character: %#v, %v", second, err)
	}
	must(t, os.WriteFile(filepath.Join(root, "text"), []byte("A€C"), 0600))
	if _, err := mgr.Read(Request{Path: "/text", Offset: second.NextOffset, Limit: 1, Version: first.Version}); err == nil || !strings.Contains(err.Error(), "version changed") {
		t.Fatal("changed file was accepted between text pages", err)
	}
}

func TestContainerTextPagesRejectInvalidBoundariesAndEncoding(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	must(t, os.WriteFile(filepath.Join(root, "text"), []byte("A¢€😀B"), 0600))
	for _, off := range []int64{2, 4, 5, 7, 8, 9} {
		if _, err := mgr.Read(Request{Path: "/text", Offset: off, Limit: 4}); err == nil || !strings.Contains(err.Error(), "character boundary") {
			t.Fatal("continuation offset was accepted", off, err)
		}
	}
	for _, req := range []Request{{Path: "/text", Offset: 1, Limit: 1}, {Path: "/text", Offset: 3, Limit: 2}, {Path: "/text", Offset: 6, Limit: 3}} {
		if _, err := mgr.Read(req); err == nil || !strings.Contains(err.Error(), "increase limit") {
			t.Fatal("insufficient budget was accepted", req, err)
		}
	}
	for _, content := range [][]byte{
		{0x80}, {0xc0, 0xaf}, {0xe0, 0x80, 0x80}, {0xed, 0xa0, 0x80},
		{0xf0, 0x80, 0x80, 0x80}, {0xf4, 0x90, 0x80, 0x80}, {0xf5, 0x80, 0x80, 0x80},
		{0xff}, {'A', 0xe2, 0x82}, {'A', 0xe2, 0x28, 0xa1}, {'A', 0xe2, 0x82, 'B'},
	} {
		must(t, os.WriteFile(filepath.Join(root, "text"), content, 0600))
		if _, err := mgr.Read(Request{Path: "/text", Limit: 2}); err == nil || !strings.Contains(err.Error(), "invalid encoding") {
			t.Fatal("invalid or truncated UTF-8 was accepted", content, err)
		}
	}
}

func TestContainerTextPagesKeepEOFAndWindowBounds(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := []byte("A" + strings.Repeat("😀", maxContainerChunk/4+1))
	must(t, os.WriteFile(filepath.Join(root, "text"), content, 0600))
	if page, err := mgr.Read(Request{Path: "/text", Limit: maxContainerChunk}); err != nil || !utf8.Valid(page.Content) || int64(len(page.Content)) > maxContainerChunk || page.NextOffset != maxContainerChunk-3 || page.Complete {
		t.Fatalf("large text page exceeded its requested window: %#v, %v", page, err)
	}
	for _, req := range []Request{{Path: "/text", Offset: -1, Limit: 4}, {Path: "/text", Offset: int64(len(content)) + 1, Limit: 4}, {Path: "/text", Limit: maxContainerChunk + 1}} {
		if _, err := mgr.Read(req); err == nil {
			t.Fatal("out-of-range byte window was accepted", req)
		}
	}
	if eof, err := mgr.Read(Request{Path: "/text", Offset: int64(len(content)), Limit: 1}); err != nil || len(eof.Content) != 0 || !eof.Complete || eof.NextOffset != int64(len(content)) {
		t.Fatalf("incorrect EOF page: %#v, %v", eof, err)
	}
	must(t, os.WriteFile(filepath.Join(root, "empty"), nil, 0600))
	if empty, err := mgr.Read(Request{Path: "/empty", Limit: 1}); err != nil || len(empty.Content) != 0 || !empty.Complete || empty.NextOffset != 0 || empty.Version != fileSHA(nil) {
		t.Fatalf("incorrect empty text page: %#v, %v", empty, err)
	}
}

func TestContainerBinaryDownloadKeepsArbitraryByteWindows(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := append([]byte("A€😀B"), 0xff, 0x00, 0xe2, 0x82)
	must(t, os.WriteFile(filepath.Join(root, "binary"), content, 0600))
	id := "30000000-0000-4000-8000-000000000006"
	if prep, err := mgr.BeginDownload(Request{ID: id, Path: "/binary"}); err != nil || prep.Version != fileSHA(content) {
		t.Fatal("binary transfer did not retain its version", err)
	}
	for _, limit := range []int64{1, 2, 3, 4} {
		var actual []byte
		var off int64
		for {
			page, err := mgr.Download(Request{ID: id, Offset: off, Limit: limit})
			if err != nil || page.Offset != off || page.NextOffset != min(int64(len(content)), off+limit) {
				t.Fatal("binary chunk changed its byte window", err)
			}
			actual = append(actual, page.Content...)
			if page.Complete {
				break
			}
			off = page.NextOffset
		}
		if string(actual) != string(content) {
			t.Fatal("binary download changed bytes")
		}
	}
}

func TestContainerUploadVerifiesChunksAndPublishesOnlyCompleteBytes(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := []byte(strings.Repeat("verified-transfer", 40000))
	id := "30000000-0000-4000-8000-000000000001"
	in := Request{ID: id, Path: "/artifact.bin", Bytes: int64(len(content)), SHA256: fileSHA(content)}
	_, err := mgr.BeginUpload(in)
	must(t, err)
	if _, err := os.Stat(filepath.Join(root, "artifact.bin")); !os.IsNotExist(err) {
		t.Fatal("partial upload became visible")
	}
	first := content[:maxContainerChunk]
	_, err = mgr.Upload(Request{ID: id, Content: first})
	must(t, err)
	_, err = mgr.Upload(Request{ID: id, Content: first})
	must(t, err)
	if _, err := mgr.Upload(Request{ID: id, Content: []byte("changed")}); err == nil {
		t.Fatal("changed retry bytes were accepted")
	}
	if _, err := mgr.CommitUpload(Request{ID: id}); err == nil {
		t.Fatal("incomplete upload was committed")
	}
	for off := maxContainerChunk; off < len(content); off += maxContainerChunk {
		_, err := mgr.Upload(Request{ID: id, Offset: int64(off), Content: content[off:min(len(content), off+maxContainerChunk)]})
		must(t, err)
	}
	if completed, err := mgr.CommitUpload(Request{ID: id}); err != nil || !completed.Complete || completed.Version != in.SHA256 {
		t.Fatal("complete upload did not verify", err)
	}
	_, err = mgr.CommitUpload(Request{ID: id})
	must(t, err)
	if actual, err := os.ReadFile(filepath.Join(root, "artifact.bin")); err != nil || string(actual) != string(content) {
		t.Fatal("published upload has different bytes", err)
	}
}

func TestContainerUploadRefusesChangedDestinationAndPreservesForeignTemporary(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	must(t, os.WriteFile(filepath.Join(root, "target"), []byte("before"), 0600))
	id := "30000000-0000-4000-8000-000000000002"
	_, err := mgr.BeginUpload(Request{ID: id, Path: "/target", Version: fileSHA([]byte("before")), Bytes: 5, SHA256: fileSHA([]byte("after"))})
	must(t, err)
	_, err = mgr.Upload(Request{ID: id, Content: []byte("after")})
	must(t, err)
	must(t, os.WriteFile(filepath.Join(root, "target"), []byte("another-writer"), 0600))
	if _, err := mgr.CommitUpload(Request{ID: id}); err == nil {
		t.Fatal("concurrent destination was overwritten")
	}
	tmp := filepath.Join(root, ".kabiro-upload-"+id)
	must(t, os.Rename(tmp, tmp+"-retained"))
	must(t, os.WriteFile(tmp, []byte("foreign"), 0600))
	must(t, mgr.Release(Request{ID: id}))
	if actual, err := os.ReadFile(tmp); err != nil || string(actual) != "foreign" {
		t.Fatal("cleanup removed a different temporary", err)
	}
}

func TestContainerDownloadPinsTheFileAndRejectsChangedBytes(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := []byte(strings.Repeat("download", 10000))
	must(t, os.WriteFile(filepath.Join(root, "artifact"), content, 0644))
	id := "30000000-0000-4000-8000-000000000003"
	if prep, err := mgr.BeginDownload(Request{ID: id, Path: "/artifact"}); err != nil || prep.Version != fileSHA(content) {
		t.Fatal("download did not bind content", err)
	}
	if view, err := mgr.Download(Request{ID: id, Limit: 1024}); err != nil || string(view.Content) != string(content[:1024]) || view.NextOffset != 1024 {
		t.Fatal("wrong download chunk", err)
	}
	must(t, os.WriteFile(filepath.Join(root, "artifact"), []byte("changed"), 0644))
	if _, err := mgr.Download(Request{ID: id}); err == nil {
		t.Fatal("changed download was presented as immutable")
	}
}

func TestContainerFileListingHasAnExplicitNextPage(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	for _, name := range []string{"a", "b", "c"} {
		must(t, os.WriteFile(filepath.Join(root, name), nil, 0600))
	}
	first, err := mgr.List(Request{Path: "/", Limit: 2})
	if err != nil || len(first.Entries) != 2 || first.NextOffset == nil || *first.NextOffset != 2 {
		t.Fatal("listing did not report continuation", err)
	}
	if last, err := mgr.List(Request{Path: "/", Offset: *first.NextOffset, Limit: 2}); err != nil || len(last.Entries) != 1 || last.Entries[0].Path != "/c" || last.NextOffset != nil {
		t.Fatal("listing did not finish at the final page", err)
	}
}

func TestContainerUploadChecksumFailureNeverPublishesAndExpiredHandlesCleanUp(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	id := "30000000-0000-4000-8000-000000000004"
	_, err := mgr.BeginUpload(Request{ID: id, Path: "/target", Bytes: 5, SHA256: fileSHA([]byte("right"))})
	must(t, err)
	_, err = mgr.Upload(Request{ID: id, Content: []byte("wrong")})
	must(t, err)
	if _, err := mgr.CommitUpload(Request{ID: id}); err == nil {
		t.Fatal("incorrect checksum was published")
	}
	if _, err := os.Stat(filepath.Join(root, "target")); !os.IsNotExist(err) {
		t.Fatal("failed upload was visible")
	}
	mgr.transfers[id].expires = time.Now().Add(-time.Second)
	mgr.Sweep()
	if _, err := mgr.Status(Request{ID: id}); err == nil {
		t.Fatal("expired native handle stayed available")
	}
	if _, err := os.Stat(filepath.Join(root, ".kabiro-upload-"+id)); !os.IsNotExist(err) {
		t.Fatal("expired upload left its owned temporary")
	}
}

func TestContainerRenameAndNewUploadNeverReplaceExistingDestinations(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	for _, name := range []string{"source", "destination"} {
		must(t, os.WriteFile(filepath.Join(root, name), []byte(name), 0600))
	}
	if _, err := mgr.Mutate("file-rename", Request{Path: "/source", Destination: "/destination"}); err == nil {
		t.Fatal("rename replaced an existing destination")
	}
	_, err := mgr.Mutate("file-rename", Request{Path: "/source", Destination: "/moved"})
	must(t, err)
	id := "30000000-0000-4000-8000-000000000005"
	_, err = mgr.BeginUpload(Request{ID: id, Path: "/new", Bytes: 0, SHA256: fileSHA(nil)})
	must(t, err)
	must(t, os.WriteFile(filepath.Join(root, "new"), []byte("concurrent"), 0600))
	if _, err := mgr.CommitUpload(Request{ID: id}); err == nil {
		t.Fatal("new upload replaced a concurrent file")
	}
	if actual, err := os.ReadFile(filepath.Join(root, "new")); err != nil || string(actual) != "concurrent" {
		t.Fatal("concurrent file was lost", err)
	}
}
