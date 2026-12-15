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

var (
	must   = testutil.Must
	check  = testutil.Check
	checkf = testutil.Checkf
)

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

func fileSHA(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func uploadChunks(t *testing.T, mgr *ContainerManager, id string, data []byte, startOff, step int) {
	t.Helper()
	for off := startOff; off < len(data); off += step {
		_, err := mgr.Upload(ContainerRequest{ID: id, Offset: int64(off), Content: data[off:min(len(data), off+step)]})
		must(t, err)
	}
}

func TestContainerFilesConfinementUTF8AndDownloads(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	writeRootFile(t, root, "file", []byte("owned-content"))
	v, err := mgr.Read(ContainerRequest{Path: "/file", Offset: 2, Limit: 5})
	check(t, err == nil && string(v.Content) == "ned-c" && v.Version == fileSHA([]byte("owned-content")) && v.NextOffset == 7, err)
	must(t, os.Symlink("../outside", filepath.Join(root, "escape")))
	for _, req := range []ContainerRequest{
		{Path: "relative"}, {Path: "/../file"}, {Path: "/proc/self/environ"},
		{Path: "/sys/kernel"}, {Path: "/dev/null"}, {Path: "/escape"}, {Path: "/file", Version: strings.Repeat("a", 64)},
	} {
		_, err := mgr.Read(req)
		check(t, err != nil, req)
	}

	// UTF-8 reconstruction without splitting runes, deferral, version conflict, boundary/encoding errors, large/EOF/empty pages.
	for _, text := range []string{"A€B", "\ufeffA¢€😀B\ufeff", "\ufffd\x00é界🦊"} {
		writeRootFile(t, root, "text", []byte(text))
		ver := fileSHA([]byte(text))
		for _, limit := range []int64{4, 5, 6, 7} {
			var off int64
			var out strings.Builder
			for {
				p, e := mgr.Read(ContainerRequest{Path: "/text", Offset: off, Limit: limit, Version: ver})
				must(t, e)
				check(t, utf8.Valid(p.Content) && int64(len(p.Content)) <= limit && p.Offset == off && p.NextOffset == off+int64(len(p.Content)) && p.Version == ver && p.Bytes == int64(len(text)), p)
				out.Write(p.Content)
				if p.Complete {
					break
				}
				off = p.NextOffset
			}
			check(t, out.String() == text, text)
		}
	}
	writeRootFile(t, root, "text", []byte("A€B"))
	p1, e1 := mgr.Read(ContainerRequest{Path: "/text", Limit: 2})
	p2, e2 := mgr.Read(ContainerRequest{Path: "/text", Offset: p1.NextOffset, Limit: 3, Version: p1.Version})
	writeRootFile(t, root, "text", []byte("A€C"))
	_, e3 := mgr.Read(ContainerRequest{Path: "/text", Offset: p2.NextOffset, Limit: 1, Version: p1.Version})
	check(t, e1 == nil && string(p1.Content) == "A" && p1.NextOffset == 1 && e2 == nil && string(p2.Content) == "€" && p2.NextOffset == 4 && e3 != nil && strings.Contains(e3.Error(), "version changed"), "defer/conflict")

	writeRootFile(t, root, "text", []byte("A¢€😀B"))
	for _, tc := range []struct {
		off, lim int64
		want     string
	}{{2, 4, "character boundary"}, {4, 4, "character boundary"}, {7, 4, "character boundary"}, {1, 1, "increase limit"}, {3, 2, "increase limit"}, {6, 3, "increase limit"}} {
		_, e := mgr.Read(ContainerRequest{Path: "/text", Offset: tc.off, Limit: tc.lim})
		check(t, e != nil && strings.Contains(e.Error(), tc.want), tc)
	}
	for _, bad := range [][]byte{{0x80}, {0xc0, 0xaf}, {0xed, 0xa0, 0x80}, {0xff}, {'A', 0xe2, 0x82}, {'A', 0xe2, 0x82, 'B'}} {
		writeRootFile(t, root, "text", bad)
		_, e := mgr.Read(ContainerRequest{Path: "/text", Limit: 2})
		check(t, e != nil && strings.Contains(e.Error(), "invalid encoding"), bad)
	}
	large := []byte("A" + strings.Repeat("😀", maxContainerChunk/4+1))
	writeRootFile(t, root, "text", large)
	lp, lErr := mgr.Read(ContainerRequest{Path: "/text", Limit: maxContainerChunk})
	eof, eofErr := mgr.Read(ContainerRequest{Path: "/text", Offset: int64(len(large)), Limit: 1})
	writeRootFile(t, root, "empty", nil)
	emp, empErr := mgr.Read(ContainerRequest{Path: "/empty", Limit: 1})
	check(t, lErr == nil && utf8.Valid(lp.Content) && lp.NextOffset == maxContainerChunk-3 && !lp.Complete && eofErr == nil && len(eof.Content) == 0 && eof.Complete && empErr == nil && len(emp.Content) == 0 && emp.Complete && emp.Version == fileSHA(nil), "large/eof/empty")
	for _, req := range []ContainerRequest{{Path: "/text", Offset: -1, Limit: 4}, {Path: "/text", Offset: int64(len(large)) + 1, Limit: 4}, {Path: "/text", Limit: maxContainerChunk + 1}} {
		_, e := mgr.Read(req)
		check(t, e != nil, req)
	}

	// Binary download + change detection + listing pagination + rename no-clobber + exclusive publish.
	bin := append([]byte("A€😀B"), 0xff, 0x00, 0xe2, 0x82)
	writeRootFile(t, root, "binary", bin)
	dlID := "30000000-0000-4000-8000-000000000006"
	prep, err := mgr.BeginDownload(ContainerRequest{ID: dlID, Path: "/binary"})
	check(t, err == nil && prep.Version == fileSHA(bin), err)
	for _, lim := range []int64{1, 2, 3, 4} {
		var actual []byte
		for off := int64(0); ; {
			p, e := mgr.Download(ContainerRequest{ID: dlID, Offset: off, Limit: lim})
			check(t, e == nil && p.Offset == off && p.NextOffset == min(int64(len(bin)), off+lim), e)
			actual = append(actual, p.Content...)
			if p.Complete {
				break
			}
			off = p.NextOffset
		}
		check(t, string(actual) == string(bin), lim)
	}
	writeRootFile(t, root, "binary", []byte("changed"))
	_, err = mgr.Download(ContainerRequest{ID: dlID})
	check(t, err != nil, "changed download")

	mgr2, root2 := ownedContainerFiles(t)
	for _, n := range []string{"a", "b", "c"} {
		writeRootFile(t, root2, n, []byte(n))
	}
	f1, e1 := mgr2.List(ContainerRequest{Path: "/", Limit: 2})
	f2, e2 := mgr2.List(ContainerRequest{Path: "/", Offset: *f1.NextOffset, Limit: 2})
	_, rClob := mgr2.Mutate("file-rename", ContainerRequest{Path: "/a", Destination: "/b"})
	_, rOK := mgr2.Mutate("file-rename", ContainerRequest{Path: "/a", Destination: "/moved"})
	idNew := "30000000-0000-4000-8000-000000000005"
	_, err = mgr2.BeginUpload(ContainerRequest{ID: idNew, Path: "/new", Bytes: 0, SHA256: fileSHA(nil)})
	must(t, err)
	writeRootFile(t, root2, "new", []byte("concurrent"))
	_, exErr := mgr2.CommitUpload(ContainerRequest{ID: idNew})
	actualNew, _ := os.ReadFile(filepath.Join(root2, "new"))
	check(t, e1 == nil && len(f1.Entries) == 2 && *f1.NextOffset == 2 && e2 == nil && len(f2.Entries) == 1 && f2.Entries[0].Path == "/c" && f2.NextOffset == nil && rClob != nil && rOK == nil && exErr != nil && string(actualNew) == "concurrent", "list/rename/exclusive")
}

func TestContainerUploadLifecycleGuardsOneMiBAndConcurrency(t *testing.T) {
	mgr, root := ownedContainerFiles(t)
	content := []byte(strings.Repeat("verified-transfer", 40000))
	id := "30000000-0000-4000-8000-000000000001"
	in := ContainerRequest{ID: id, Path: "/artifact.bin", Bytes: int64(len(content)), SHA256: fileSHA(content)}
	_, err := mgr.BeginUpload(in)
	must(t, err)
	_, stErr := os.Stat(filepath.Join(root, "artifact.bin"))
	check(t, os.IsNotExist(stErr), "partial visible")
	for range 2 {
		_, err = mgr.Upload(ContainerRequest{ID: id, Content: content[:maxContainerChunk]})
		must(t, err)
	}
	_, chgErr := mgr.Upload(ContainerRequest{ID: id, Content: []byte("changed")})
	_, incErr := mgr.CommitUpload(ContainerRequest{ID: id})
	uploadChunks(t, mgr, id, content, maxContainerChunk, maxContainerChunk)
	done, cErr := mgr.CommitUpload(ContainerRequest{ID: id})
	_, c2Err := mgr.CommitUpload(ContainerRequest{ID: id})
	actual, _ := os.ReadFile(filepath.Join(root, "artifact.bin"))
	check(t, chgErr != nil && incErr != nil && cErr == nil && c2Err == nil && done.Complete && done.Version == in.SHA256 && string(actual) == string(content), "upload lifecycle")

	// Target conflict + foreign temp preservation + checksum mismatch + expiry sweep.
	writeRootFile(t, root, "target", []byte("before"))
	id2 := "30000000-0000-4000-8000-000000000002"
	_, err = mgr.BeginUpload(ContainerRequest{ID: id2, Path: "/target", Version: fileSHA([]byte("before")), Bytes: 5, SHA256: fileSHA([]byte("after"))})
	must(t, err)
	_, err = mgr.Upload(ContainerRequest{ID: id2, Content: []byte("after")})
	must(t, err)
	writeRootFile(t, root, "target", []byte("another-writer"))
	_, ovErr := mgr.CommitUpload(ContainerRequest{ID: id2})
	tmp := filepath.Join(root, ".kabiro-upload-"+id2)
	must(t, os.Rename(tmp, tmp+"-retained"))
	must(t, os.WriteFile(tmp, []byte("foreign"), 0600))
	must(t, mgr.Release(ContainerRequest{ID: id2}))
	tmpData, _ := os.ReadFile(tmp)
	check(t, ovErr != nil && string(tmpData) == "foreign", "conflict/foreign temp")

	id4 := "30000000-0000-4000-8000-000000000004"
	_, err = mgr.BeginUpload(ContainerRequest{ID: id4, Path: "/badsum", Bytes: 5, SHA256: fileSHA([]byte("right"))})
	must(t, err)
	_, err = mgr.Upload(ContainerRequest{ID: id4, Content: []byte("wrong")})
	must(t, err)
	_, badErr := mgr.CommitUpload(ContainerRequest{ID: id4})
	_, s1 := os.Stat(filepath.Join(root, "badsum"))
	mgr.transfers[id4].expires = time.Now().Add(-time.Second)
	mgr.Sweep()
	_, st4Err := mgr.Status(ContainerRequest{ID: id4})
	_, s2 := os.Stat(filepath.Join(root, ".kabiro-upload-"+id4))
	check(t, badErr != nil && os.IsNotExist(s1) && st4Err != nil && os.IsNotExist(s2), "badsum/sweep")

	// Incremental hash, fallback hash & external temp tamper detection.
	for _, tc := range []struct {
		name, id           string
		invalidate, tamper bool
	}{
		{"incremental", "30000000-0000-4000-8000-000000000010", false, false},
		{"fallback", "30000000-0000-4000-8000-000000000011", true, false},
		{"tamper", "30000000-0000-4000-8000-000000000012", false, true},
	} {
		_, err := mgr.BeginUpload(ContainerRequest{ID: tc.id, Path: "/" + tc.name + ".bin", Bytes: int64(len(content)), SHA256: fileSHA(content)})
		must(t, err)
		uploadChunks(t, mgr, tc.id, content, 0, maxContainerChunk)
		_, err = mgr.Upload(ContainerRequest{ID: tc.id, Offset: 0, Content: content[:maxContainerChunk]})
		must(t, err)
		if tc.invalidate {
			mgr.mutex.Lock()
			tr := mgr.transfers[tc.id]
			mgr.mutex.Unlock()
			tr.mu.Lock()
			tr.hashValid = false
			tr.mu.Unlock()
		}
		if tc.tamper {
			time.Sleep(15 * time.Millisecond)
			f, e := os.OpenFile(filepath.Join(root, ".kabiro-upload-"+tc.id), os.O_WRONLY, 0600)
			must(t, e)
			_, e = f.WriteAt([]byte("TAMPERED"), 0)
			must(t, e)
			must(t, f.Close())
			_, e = mgr.CommitUpload(ContainerRequest{ID: tc.id})
			check(t, e != nil && strings.Contains(e.Error(), "checksum"), e)
		} else {
			c, e := mgr.CommitUpload(ContainerRequest{ID: tc.id})
			got, _ := os.ReadFile(filepath.Join(root, tc.name+".bin"))
			check(t, e == nil && c.Complete && c.Version == fileSHA(content) && string(got) == string(content), tc.name)
		}
		must(t, mgr.Release(ContainerRequest{ID: tc.id}))
	}

	// 1 MiB sequential upload/download + >1 MiB & out-of-order rejection.
	big := make([]byte, (2<<20)+(512<<10))
	for i := range big {
		big[i] = byte((i*31 + 17) & 0xff)
	}
	digest, idSeq, idDL := fileSHA(big), "30000000-0000-4000-8000-000000000401", "30000000-0000-4000-8000-000000000402"
	_, err = mgr.BeginUpload(ContainerRequest{ID: idSeq, Path: "/seq.bin", Bytes: int64(len(big)), SHA256: digest})
	must(t, err)
	_, e1 := mgr.Upload(ContainerRequest{ID: idSeq, Offset: 0, Content: make([]byte, MaxTransferChunkBytes+1)})
	_, e2 := mgr.Upload(ContainerRequest{ID: idSeq, Offset: 1 << 20, Content: big[1<<20 : 2<<20]})
	uploadChunks(t, mgr, idSeq, big, 0, MaxTransferChunkBytes)
	c, cErr := mgr.CommitUpload(ContainerRequest{ID: idSeq})
	must(t, mgr.Release(ContainerRequest{ID: idSeq}))
	gotSeq, _ := os.ReadFile(filepath.Join(root, "seq.bin"))
	check(t, e1 != nil && e2 != nil && cErr == nil && c.Complete && c.Version == digest && string(gotSeq) == string(big), "1MiB upload")

	_, err = mgr.BeginDownload(ContainerRequest{ID: idDL, Path: "/seq.bin"})
	must(t, err)
	_, eOver := mgr.Download(ContainerRequest{ID: idDL, Offset: 0, Limit: MaxTransferChunkBytes + 1})
	var dl []byte
	for off := int64(0); ; {
		p, e := mgr.Download(ContainerRequest{ID: idDL, Offset: off})
		must(t, e)
		dl = append(dl, p.Content...)
		if p.Complete {
			break
		}
		off = p.NextOffset
	}
	check(t, eOver != nil && string(dl) == string(big), "1MiB download")
	must(t, mgr.Release(ContainerRequest{ID: idDL}))

	// Parallel uploads, downloads & upload/release race.
	writeRootFile(t, root, "shared.bin", []byte(strings.Repeat("parallel-download-", 8000)))
	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for i := range 3 {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			uid, d := fmt.Sprintf("30000000-0000-4000-8000-00000000010%d", idx), []byte(strings.Repeat(fmt.Sprintf("up-%d-", idx), 12000))
			if _, e := mgr.BeginUpload(ContainerRequest{ID: uid, Path: fmt.Sprintf("/up-%d.bin", idx), Bytes: int64(len(d)), SHA256: fileSHA(d)}); e != nil {
				errs <- e
				return
			}
			for off := 0; off < len(d); off += 4096 {
				if _, e := mgr.Upload(ContainerRequest{ID: uid, Offset: int64(off), Content: d[off:min(len(d), off+4096)]}); e != nil {
					errs <- e
					return
				}
				_, _ = mgr.Status(ContainerRequest{ID: uid})
			}
			if _, e := mgr.CommitUpload(ContainerRequest{ID: uid}); e != nil {
				errs <- e
				return
			}
			_ = mgr.Release(ContainerRequest{ID: uid})
		}(i)
		go func(idx int) {
			defer wg.Done()
			did := fmt.Sprintf("30000000-0000-4000-8000-00000000020%d", idx)
			if _, e := mgr.BeginDownload(ContainerRequest{ID: did, Path: "/shared.bin"}); e != nil {
				errs <- e
				return
			}
			for off := int64(0); ; {
				v, e := mgr.Download(ContainerRequest{ID: did, Offset: off, Limit: 8192})
				if e != nil {
					errs <- e
					return
				}
				if v.Complete {
					break
				}
				off = v.NextOffset
			}
			_ = mgr.Release(ContainerRequest{ID: did})
		}(i)
	}
	raceID, raceData := "30000000-0000-4000-8000-000000000300", []byte(strings.Repeat("r", 32768))
	_, err = mgr.BeginUpload(ContainerRequest{ID: raceID, Path: "/race.bin", Bytes: int64(len(raceData)), SHA256: fileSHA(raceData)})
	must(t, err)
	wg.Add(2)
	go func() {
		defer wg.Done()
		for off := 0; off < len(raceData); off += 4096 {
			if _, e := mgr.Upload(ContainerRequest{ID: raceID, Offset: int64(off), Content: raceData[off : off+4096]}); e != nil {
				return
			}
		}
	}()
	go func() { defer wg.Done(); _ = mgr.Release(ContainerRequest{ID: raceID}) }()
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
}
