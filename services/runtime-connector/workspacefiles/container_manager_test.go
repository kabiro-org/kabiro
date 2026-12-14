package workspacefiles

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var must = testutil.Must

func ownedContainerFiles(t *testing.T) (*ContainerManager, string) {
	t.Helper()
	root := t.TempDir()
	mgr, err := NewContainerManager(root)
	must(t, err)
	t.Cleanup(mgr.Close)
	return mgr, root
}

func writeRootFile(t *testing.T, root, name string, data []byte) {
	t.Helper()
	must(t, os.WriteFile(filepath.Join(root, name), data, 0600))
}

func fileSHA(content []byte) string {
	h := sha256.Sum256(content)
	return hex.EncodeToString(h[:])
}

func readAllText(t *testing.T, mgr *ContainerManager, path, version string, limit, totalBytes int64) string {
	t.Helper()
	var off int64
	var actual strings.Builder
	for {
		page, err := mgr.Read(ContainerRequest{Path: path, Offset: off, Limit: limit, Version: version})
		must(t, err)
		if !utf8.Valid(page.Content) || int64(len(page.Content)) > limit || page.Offset != off ||
			page.NextOffset != off+int64(len(page.Content)) || page.Version != version || page.Bytes != totalBytes {
			t.Fatalf("incorrect bounded text page: %#v", page)
		}
		actual.Write(page.Content)
		if page.Complete {
			return actual.String()
		}
		off = page.NextOffset
	}
}

func uploadChunks(t *testing.T, mgr *ContainerManager, id string, data []byte, startOff, step int) {
	t.Helper()
	for off := startOff; off < len(data); off += step {
		_, err := mgr.Upload(ContainerRequest{ID: id, Offset: int64(off), Content: data[off:min(len(data), off+step)]})
		must(t, err)
	}
}

func TestContainerFilesHaveVersionedReadsAndConfinedPaths(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	writeRootFile(t, root, "file", []byte("owned-content"))
	if view, err := mgr.Read(ContainerRequest{Path: "/file", Offset: 2, Limit: 5}); err != nil || string(view.Content) != "ned-c" || view.Version != fileSHA([]byte("owned-content")) || view.NextOffset != 7 {
		t.Fatal("incorrect scoped file read", err)
	}
	must(t, os.Symlink("../outside", filepath.Join(root, "escape")))
	for _, req := range []ContainerRequest{
		{Path: "relative"}, {Path: "/../file"}, {Path: "/proc/self/environ"},
		{Path: "/sys/kernel"}, {Path: "/dev/null"}, {Path: "/escape"},
		{Path: "/file", Version: strings.Repeat("a", 64)},
	} {
		if _, err := mgr.Read(req); err == nil {
			t.Fatal("unsafe or stale read accepted", req)
		}
	}
}

func TestContainerTextPagesReconstructUTF8AndRejectInvalidInput(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	for _, text := range []string{"A€B", "\ufeffA¢€😀B\ufeff", "\ufffd\x00é界🦊"} {
		writeRootFile(t, root, "text", []byte(text))
		ver := fileSHA([]byte(text))
		for _, limit := range []int64{4, 5, 6, 7} {
			if got := readAllText(t, mgr, "/text", ver, limit, int64(len(text))); got != text {
				t.Fatalf("reconstructed %q instead of %q", got, text)
			}
		}
	}

	writeRootFile(t, root, "text", []byte("A€B"))
	first, err := mgr.Read(ContainerRequest{Path: "/text", Limit: 2})
	if err != nil || string(first.Content) != "A" || first.NextOffset != 1 {
		t.Fatalf("split a trailing character: %#v, %v", first, err)
	}
	second, err := mgr.Read(ContainerRequest{Path: "/text", Offset: first.NextOffset, Limit: 3, Version: first.Version})
	if err != nil || string(second.Content) != "€" || second.NextOffset != 4 {
		t.Fatalf("did not resume at deferred character: %#v, %v", second, err)
	}
	writeRootFile(t, root, "text", []byte("A€C"))
	if _, err := mgr.Read(ContainerRequest{Path: "/text", Offset: second.NextOffset, Limit: 1, Version: first.Version}); err == nil || !strings.Contains(err.Error(), "version changed") {
		t.Fatal("changed file accepted between text pages", err)
	}

	writeRootFile(t, root, "text", []byte("A¢€😀B"))
	for _, tc := range []struct {
		req  ContainerRequest
		want string
	}{
		{ContainerRequest{Path: "/text", Offset: 2, Limit: 4}, "character boundary"},
		{ContainerRequest{Path: "/text", Offset: 4, Limit: 4}, "character boundary"},
		{ContainerRequest{Path: "/text", Offset: 7, Limit: 4}, "character boundary"},
		{ContainerRequest{Path: "/text", Offset: 1, Limit: 1}, "increase limit"},
		{ContainerRequest{Path: "/text", Offset: 3, Limit: 2}, "increase limit"},
		{ContainerRequest{Path: "/text", Offset: 6, Limit: 3}, "increase limit"},
	} {
		if _, err := mgr.Read(tc.req); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("expected %q for %+v, got %v", tc.want, tc.req, err)
		}
	}
	for _, bad := range [][]byte{
		{0x80}, {0xc0, 0xaf}, {0xed, 0xa0, 0x80}, {0xff}, {'A', 0xe2, 0x82}, {'A', 0xe2, 0x82, 'B'},
	} {
		writeRootFile(t, root, "text", bad)
		if _, err := mgr.Read(ContainerRequest{Path: "/text", Limit: 2}); err == nil || !strings.Contains(err.Error(), "invalid encoding") {
			t.Fatal("invalid UTF-8 was accepted", bad, err)
		}
	}

	large := []byte("A" + strings.Repeat("😀", maxContainerChunk/4+1))
	writeRootFile(t, root, "text", large)
	if page, err := mgr.Read(ContainerRequest{Path: "/text", Limit: maxContainerChunk}); err != nil || !utf8.Valid(page.Content) || page.NextOffset != maxContainerChunk-3 || page.Complete {
		t.Fatalf("large text page exceeded window: %#v, %v", page, err)
	}
	for _, req := range []ContainerRequest{{Path: "/text", Offset: -1, Limit: 4}, {Path: "/text", Offset: int64(len(large)) + 1, Limit: 4}, {Path: "/text", Limit: maxContainerChunk + 1}} {
		if _, err := mgr.Read(req); err == nil {
			t.Fatal("out-of-range byte window accepted", req)
		}
	}
	if eof, err := mgr.Read(ContainerRequest{Path: "/text", Offset: int64(len(large)), Limit: 1}); err != nil || len(eof.Content) != 0 || !eof.Complete || eof.NextOffset != int64(len(large)) {
		t.Fatalf("incorrect EOF page: %#v, %v", eof, err)
	}
	writeRootFile(t, root, "empty", nil)
	if empty, err := mgr.Read(ContainerRequest{Path: "/empty", Limit: 1}); err != nil || len(empty.Content) != 0 || !empty.Complete || empty.Version != fileSHA(nil) {
		t.Fatalf("incorrect empty text page: %#v, %v", empty, err)
	}
}

func TestContainerBinaryDownloadAndChangeDetection(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := append([]byte("A€😀B"), 0xff, 0x00, 0xe2, 0x82)
	writeRootFile(t, root, "binary", content)
	id := "30000000-0000-4000-8000-000000000006"
	if prep, err := mgr.BeginDownload(ContainerRequest{ID: id, Path: "/binary"}); err != nil || prep.Version != fileSHA(content) {
		t.Fatal("binary transfer did not retain its version", err)
	}
	for _, limit := range []int64{1, 2, 3, 4} {
		var actual []byte
		for off := int64(0); ; {
			page, err := mgr.Download(ContainerRequest{ID: id, Offset: off, Limit: limit})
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
	writeRootFile(t, root, "binary", []byte("changed"))
	if _, err := mgr.Download(ContainerRequest{ID: id}); err == nil {
		t.Fatal("changed download was presented as immutable")
	}
}

func TestContainerUploadLifecycleGuardsAndCleanup(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := []byte(strings.Repeat("verified-transfer", 40000))
	id := "30000000-0000-4000-8000-000000000001"
	in := ContainerRequest{ID: id, Path: "/artifact.bin", Bytes: int64(len(content)), SHA256: fileSHA(content)}
	_, err := mgr.BeginUpload(in)
	must(t, err)
	if _, err := os.Stat(filepath.Join(root, "artifact.bin")); !os.IsNotExist(err) {
		t.Fatal("partial upload became visible")
	}
	first := content[:maxContainerChunk]
	for range 2 {
		_, err = mgr.Upload(ContainerRequest{ID: id, Content: first})
		must(t, err)
	}
	if _, err := mgr.Upload(ContainerRequest{ID: id, Content: []byte("changed")}); err == nil {
		t.Fatal("changed retry bytes were accepted")
	}
	if _, err := mgr.CommitUpload(ContainerRequest{ID: id}); err == nil {
		t.Fatal("incomplete upload was committed")
	}
	uploadChunks(t, mgr, id, content, maxContainerChunk, maxContainerChunk)
	if completed, err := mgr.CommitUpload(ContainerRequest{ID: id}); err != nil || !completed.Complete || completed.Version != in.SHA256 {
		t.Fatal("complete upload did not verify", err)
	}
	_, err = mgr.CommitUpload(ContainerRequest{ID: id})
	must(t, err)
	if actual, err := os.ReadFile(filepath.Join(root, "artifact.bin")); err != nil || string(actual) != string(content) {
		t.Fatal("published upload has different bytes", err)
	}

	writeRootFile(t, root, "target", []byte("before"))
	id2 := "30000000-0000-4000-8000-000000000002"
	_, err = mgr.BeginUpload(ContainerRequest{ID: id2, Path: "/target", Version: fileSHA([]byte("before")), Bytes: 5, SHA256: fileSHA([]byte("after"))})
	must(t, err)
	_, err = mgr.Upload(ContainerRequest{ID: id2, Content: []byte("after")})
	must(t, err)
	writeRootFile(t, root, "target", []byte("another-writer"))
	if _, err := mgr.CommitUpload(ContainerRequest{ID: id2}); err == nil {
		t.Fatal("concurrent destination was overwritten")
	}
	tmp := filepath.Join(root, ".kabiro-upload-"+id2)
	must(t, os.Rename(tmp, tmp+"-retained"))
	must(t, os.WriteFile(tmp, []byte("foreign"), 0600))
	must(t, mgr.Release(ContainerRequest{ID: id2}))
	if actual, err := os.ReadFile(tmp); err != nil || string(actual) != "foreign" {
		t.Fatal("cleanup removed a different temporary", err)
	}

	id4 := "30000000-0000-4000-8000-000000000004"
	_, err = mgr.BeginUpload(ContainerRequest{ID: id4, Path: "/badsum", Bytes: 5, SHA256: fileSHA([]byte("right"))})
	must(t, err)
	_, err = mgr.Upload(ContainerRequest{ID: id4, Content: []byte("wrong")})
	must(t, err)
	if _, err := mgr.CommitUpload(ContainerRequest{ID: id4}); err == nil {
		t.Fatal("incorrect checksum was published")
	}
	if _, err := os.Stat(filepath.Join(root, "badsum")); !os.IsNotExist(err) {
		t.Fatal("failed upload was visible")
	}
	mgr.transfers[id4].expires = time.Now().Add(-time.Second)
	mgr.Sweep()
	if _, err := mgr.Status(ContainerRequest{ID: id4}); err == nil {
		t.Fatal("expired native handle stayed available")
	}
	if _, err := os.Stat(filepath.Join(root, ".kabiro-upload-"+id4)); !os.IsNotExist(err) {
		t.Fatal("expired upload left its owned temporary")
	}
}

func TestContainerListingRenameAndExclusivePublish(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	for _, name := range []string{"a", "b", "c"} {
		writeRootFile(t, root, name, []byte(name))
	}
	first, err := mgr.List(ContainerRequest{Path: "/", Limit: 2})
	if err != nil || len(first.Entries) != 2 || first.NextOffset == nil || *first.NextOffset != 2 {
		t.Fatal("listing did not report continuation", err)
	}
	if last, err := mgr.List(ContainerRequest{Path: "/", Offset: *first.NextOffset, Limit: 2}); err != nil || len(last.Entries) != 1 || last.Entries[0].Path != "/c" || last.NextOffset != nil {
		t.Fatal("listing did not finish at final page", err)
	}
	if _, err := mgr.Mutate("file-rename", ContainerRequest{Path: "/a", Destination: "/b"}); err == nil {
		t.Fatal("rename replaced an existing destination")
	}
	_, err = mgr.Mutate("file-rename", ContainerRequest{Path: "/a", Destination: "/moved"})
	must(t, err)
	id := "30000000-0000-4000-8000-000000000005"
	_, err = mgr.BeginUpload(ContainerRequest{ID: id, Path: "/new", Bytes: 0, SHA256: fileSHA(nil)})
	must(t, err)
	writeRootFile(t, root, "new", []byte("concurrent"))
	if _, err := mgr.CommitUpload(ContainerRequest{ID: id}); err == nil {
		t.Fatal("new upload replaced a concurrent file")
	}
	if actual, err := os.ReadFile(filepath.Join(root, "new")); err != nil || string(actual) != "concurrent" {
		t.Fatal("concurrent file was lost", err)
	}
}

func TestContainerUploadIncrementalHashAndFallback(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := []byte(strings.Repeat("chunked-upload-", 40000))
	for _, tc := range []struct {
		name, id         string
		invalidateHasher bool
		tamperTempFile   bool
	}{
		{name: "incremental", id: "30000000-0000-4000-8000-000000000010"},
		{name: "fallback", id: "30000000-0000-4000-8000-000000000011", invalidateHasher: true},
		{name: "external-temp-tamper-rehashes", id: "30000000-0000-4000-8000-000000000012", tamperTempFile: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := mgr.BeginUpload(ContainerRequest{ID: tc.id, Path: "/" + tc.name + ".bin", Bytes: int64(len(content)), SHA256: fileSHA(content)})
			must(t, err)
			uploadChunks(t, mgr, tc.id, content, 0, maxContainerChunk)
			_, err = mgr.Upload(ContainerRequest{ID: tc.id, Offset: 0, Content: content[:maxContainerChunk]})
			must(t, err)
			if tc.invalidateHasher {
				mgr.mutex.Lock()
				tr := mgr.transfers[tc.id]
				mgr.mutex.Unlock()
				tr.mu.Lock()
				tr.hashValid = false
				tr.mu.Unlock()
			}
			if tc.tamperTempFile {
				time.Sleep(15 * time.Millisecond)
				f, openErr := os.OpenFile(filepath.Join(root, ".kabiro-upload-"+tc.id), os.O_WRONLY, 0600)
				must(t, openErr)
				_, writeErr := f.WriteAt([]byte("TAMPERED"), 0)
				must(t, writeErr)
				must(t, f.Close())
				if _, err := mgr.CommitUpload(ContainerRequest{ID: tc.id}); err == nil || !strings.Contains(err.Error(), "checksum") {
					t.Fatalf("externally tampered temp file was committed: %v", err)
				}
				must(t, mgr.Release(ContainerRequest{ID: tc.id}))
				return
			}
			completed, err := mgr.CommitUpload(ContainerRequest{ID: tc.id})
			if err != nil || !completed.Complete || completed.Version != fileSHA(content) {
				t.Fatalf("commit failed: %#v %v", completed, err)
			}
			if actual, err := os.ReadFile(filepath.Join(root, tc.name+".bin")); err != nil || string(actual) != string(content) {
				t.Fatalf("published bytes mismatch: %v", err)
			}
			must(t, mgr.Release(ContainerRequest{ID: tc.id}))
		})
	}
}

func TestContainerConcurrentTransfersDoNotRace(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	writeRootFile(t, root, "shared.bin", []byte(strings.Repeat("parallel-download-", 8000)))
	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for i := range 3 {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("30000000-0000-4000-8000-00000000010%d", idx)
			data := []byte(strings.Repeat(fmt.Sprintf("up-%d-", idx), 12000))
			if _, err := mgr.BeginUpload(ContainerRequest{ID: id, Path: fmt.Sprintf("/up-%d.bin", idx), Bytes: int64(len(data)), SHA256: fileSHA(data)}); err != nil {
				errs <- err
				return
			}
			for off := 0; off < len(data); off += 4096 {
				if _, err := mgr.Upload(ContainerRequest{ID: id, Offset: int64(off), Content: data[off:min(len(data), off+4096)]}); err != nil {
					errs <- err
					return
				}
				_, _ = mgr.Status(ContainerRequest{ID: id})
			}
			if _, err := mgr.CommitUpload(ContainerRequest{ID: id}); err != nil {
				errs <- err
				return
			}
			_ = mgr.Release(ContainerRequest{ID: id})
		}(i)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("30000000-0000-4000-8000-00000000020%d", idx)
			if _, err := mgr.BeginDownload(ContainerRequest{ID: id, Path: "/shared.bin"}); err != nil {
				errs <- err
				return
			}
			for off := int64(0); ; {
				view, err := mgr.Download(ContainerRequest{ID: id, Offset: off, Limit: 8192})
				if err != nil {
					errs <- err
					return
				}
				if view.Complete {
					break
				}
				off = view.NextOffset
			}
			_ = mgr.Release(ContainerRequest{ID: id})
		}(i)
	}
	raceID := "30000000-0000-4000-8000-000000000300"
	raceData := []byte(strings.Repeat("r", 32768))
	_, err := mgr.BeginUpload(ContainerRequest{ID: raceID, Path: "/race.bin", Bytes: int64(len(raceData)), SHA256: fileSHA(raceData)})
	must(t, err)
	wg.Add(2)
	go func() {
		defer wg.Done()
		for off := 0; off < len(raceData); off += 4096 {
			if _, err := mgr.Upload(ContainerRequest{ID: raceID, Offset: int64(off), Content: raceData[off : off+4096]}); err != nil {
				return
			}
		}
	}()
	go func() { defer wg.Done(); _ = mgr.Release(ContainerRequest{ID: raceID}) }()
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestContainerOneMiBSequentialChunksAndOutOfOrderRejection(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := make([]byte, (2<<20)+(512<<10))
	for i := range content {
		content[i] = byte((i*31 + 17) & 0xff)
	}
	digest := fileSHA(content)
	id := "30000000-0000-4000-8000-000000000401"
	_, err := mgr.BeginUpload(ContainerRequest{ID: id, Path: "/sequential.bin", Bytes: int64(len(content)), SHA256: digest})
	must(t, err)

	if _, err := mgr.Upload(ContainerRequest{ID: id, Offset: 0, Content: make([]byte, MaxTransferChunkBytes+1)}); err == nil {
		t.Fatal("oversized >1 MiB upload chunk was accepted")
	}
	if _, err := mgr.Upload(ContainerRequest{ID: id, Offset: 1 << 20, Content: content[1<<20 : 2<<20]}); err == nil {
		t.Fatal("out-of-order upload chunk was accepted")
	}
	uploadChunks(t, mgr, id, content, 0, MaxTransferChunkBytes)
	completed, err := mgr.CommitUpload(ContainerRequest{ID: id})
	if err != nil || !completed.Complete || completed.Version != digest {
		t.Fatalf("sequential commit failed: %#v %v", completed, err)
	}
	must(t, mgr.Release(ContainerRequest{ID: id}))
	if actual, err := os.ReadFile(filepath.Join(root, "sequential.bin")); err != nil || string(actual) != string(content) {
		t.Fatalf("sequential file bytes mismatch: err=%v len=%d", err, len(actual))
	}

	dlID := "30000000-0000-4000-8000-000000000402"
	_, err = mgr.BeginDownload(ContainerRequest{ID: dlID, Path: "/sequential.bin"})
	must(t, err)
	if _, err := mgr.Download(ContainerRequest{ID: dlID, Offset: 0, Limit: MaxTransferChunkBytes + 1}); err == nil {
		t.Fatal("oversized >1 MiB download chunk limit was accepted")
	}
	var downloaded []byte
	for off := int64(0); ; {
		page, dlErr := mgr.Download(ContainerRequest{ID: dlID, Offset: off})
		must(t, dlErr)
		downloaded = append(downloaded, page.Content...)
		if page.Complete {
			break
		}
		off = page.NextOffset
	}
	if string(downloaded) != string(content) {
		t.Fatalf("1 MiB download mismatch: got %d bytes want %d", len(downloaded), len(content))
	}
	must(t, mgr.Release(ContainerRequest{ID: dlID}))
}
