package workspacefiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func testSource(t *testing.T) (*Source, string) {
	t.Helper()
	checkout := t.TempDir()
	s, err := Open(checkout)
	must(t, err)
	t.Cleanup(func() { s.Close() })
	return s, checkout
}

func serviceRequest(t *testing.T, svc *Service, ws, op string, body any) *httptest.ResponseRecorder {
	t.Helper()
	enc, err := json.Marshal(body)
	must(t, err)
	rec := httptest.NewRecorder()
	svc.Handle(context.Background(), protocol.SourceRequest{Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/" + op, Body: bytes.NewReader(enc)}, rec)
	return rec
}

func awaitChange(t *testing.T, stream <-chan Change, name string, forbidResync bool) {
	t.Helper()
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for {
		select {
		case c, open := <-stream:
			check(t, open && (!forbidResync || c.Kind != "resync"), name, c)
			if c.Path == name || (!forbidResync && c.Kind == "resync") {
				return
			}
		case <-timer.C:
			t.Fatalf("watch missed %q", name)
		}
	}
}

func awaitStreamClosed(t *testing.T, stream <-chan Change, msg string) {
	t.Helper()
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	for {
		select {
		case _, open := <-stream:
			if !open {
				return
			}
		case <-timer.C:
			t.Fatal(msg)
		}
	}
}

func TestSourceReadWriteCASConfinementHTTPWatchAndSearch(t *testing.T) {
	// Read/write CAS, replay idempotency, concurrent writer race.
	source, checkout := testSource(t)
	must(t, os.WriteFile(filepath.Join(checkout, "app.ts"), []byte("original"), 0755))
	read, err := source.Read("app.ts")
	saved, e1 := source.Write("app.ts", []byte("human edit"), read.Version)
	rep, e2 := source.Write("app.ts", []byte("human edit"), read.Version)
	content, _ := os.ReadFile(filepath.Join(checkout, "app.ts"))
	info, _ := os.Stat(filepath.Join(checkout, "app.ts"))
	must(t, os.WriteFile(filepath.Join(checkout, "app.ts"), []byte("agent edit"), 0755))
	_, staleErr := source.Write("app.ts", []byte("stale"), saved.Version)
	afterStale, _ := os.ReadFile(filepath.Join(checkout, "app.ts"))
	created, c0Err := source.Write("new.txt", []byte("initial"), "")
	cRep, cErr := source.Write("new.txt", []byte("initial"), "")
	_, ovErr := source.Write("new.txt", []byte("blind"), "")
	check(t, err == nil && e1 == nil && e2 == nil && c0Err == nil && cErr == nil && saved.Version != read.Version && rep.Version == saved.Version && rep.Mtime == saved.Mtime && string(content) == "human edit" && info.Mode().Perm() == 0755 && errors.Is(staleErr, ErrConflict) && string(afterStale) == "agent edit" && cRep.Version == created.Version && errors.Is(ovErr, ErrConflict), "rw/cas")

	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, c := range []string{"first", "second"} {
		wg.Go(func() { _, e := source.Write("new.txt", []byte(c), created.Version); results <- e })
	}
	wg.Wait()
	close(results)
	okN, confN := 0, 0
	for e := range results {
		if e == nil {
			okN++
		} else if errors.Is(e, ErrConflict) {
			confN++
		} else {
			t.Fatal(e)
		}
	}
	check(t, okN == 1 && confN == 1, okN, confN)

	// Confinement, explorer tree, bounds & closed error.
	s2, c2 := testSource(t)
	outside := t.TempDir()
	must(t, os.WriteFile(filepath.Join(outside, "secret"), []byte("not source"), 0600))
	must(t, os.Mkdir(filepath.Join(c2, ".git"), 0700))
	must(t, os.WriteFile(filepath.Join(c2, ".git", "config"), []byte("private"), 0600))
	must(t, os.Symlink(outside, filepath.Join(c2, "escape")))
	must(t, os.Symlink(".git", filepath.Join(c2, "metadata")))
	must(t, unix.Mkfifo(filepath.Join(c2, "pipe"), 0600))
	must(t, os.Link(filepath.Join(outside, "secret"), filepath.Join(c2, "hardlink")))
	for _, name := range []string{"../secret", "/etc/passwd", "a/../b", "a//b", ".git/config", "escape/secret", "metadata/config", "pipe", "hardlink"} {
		_, rErr := s2.Read(name)
		_, wErr := s2.Write(name, []byte("overwrite"), "")
		check(t, rErr != nil && wErr != nil, name)
	}
	entries, eList := s2.List("")
	must(t, s2.Mkdir("folder"))
	_, err = s2.Write("folder/keep.txt", []byte("keep"), "")
	must(t, err)
	for _, name := range []string{"../outside", ".git", "escape/secret", "escape"} {
		check(t, s2.Mkdir(name) != nil && s2.Delete(name, true) != nil && s2.Rename("folder/keep.txt", name, true) != nil, name)
	}
	must(t, os.Mkdir(filepath.Join(c2, "folder", ".git"), 0700))
	delGitErr := s2.Delete("folder", true)
	keepData, _ := os.ReadFile(filepath.Join(c2, "folder", "keep.txt"))
	outData, _ := os.ReadFile(filepath.Join(outside, "secret"))
	for _, d := range []string{"tree", "tree/a", "tree/b", "tree/b/deep"} {
		must(t, s2.Mkdir(d))
	}
	for _, f := range []string{"tree/root.txt", "tree/a/1.txt", "tree/a/2.txt", "tree/b/deep/3.txt"} {
		_, err = s2.Write(f, []byte(f), "")
		must(t, err)
	}
	nested, nErr := s2.List("tree/a")
	must(t, s2.Delete("tree", true))
	_, stErr := s2.Stat("tree")
	oversize := bytes.Repeat([]byte("x"), MaxFileBytes+1)
	_, wOver := s2.Write("large", oversize, "")
	must(t, os.WriteFile(filepath.Join(c2, "large"), oversize, 0600))
	_, rOver := s2.Read("large")
	must(t, s2.Close())
	_, clRead := s2.Read("large")
	check(t, eList == nil && len(entries) == 0 && errors.Is(delGitErr, ErrPath) && string(keepData) == "keep" && string(outData) == "not source" && nErr == nil && len(nested) == 2 && errors.Is(stErr, unix.ENOENT) && errors.Is(wOver, ErrTooLarge) && errors.Is(rOver, ErrTooLarge) && errors.Is(clRead, os.ErrClosed) && errors.Is(s2.Mkdir("closed"), os.ErrClosed), "confinement/tree/bounds")

	// HTTP Service explorer & revocation.
	srcSvc, _ := testSource(t)
	svc, err := NewService(srcSvc, "workspace-a")
	must(t, err)
	t.Cleanup(svc.Revoke)
	call := func(op string, body map[string]any, want int) {
		r := serviceRequest(t, svc, "workspace-a", op, body)
		checkf(t, r.Code == want, "%s got %d want %d", op, r.Code, want)
	}
	rawReadCall := func(ws, p string, want int) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		svc.Handle(context.Background(), protocol.SourceRequest{
			Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/read",
			Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape(p)},
		}, r)
		checkf(t, r.Code == want, "read %s got %d want %d", p, r.Code, want)
		return r
	}
	rawWriteCall := func(ws, p string, content []byte, ver string, want int) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		svc.Handle(context.Background(), protocol.SourceRequest{
			Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/write",
			Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape(p), "x-kabiro-source-version": ver},
			Body:    bytes.NewReader(content),
		}, r)
		checkf(t, r.Code == want, "write %s got %d want %d", p, r.Code, want)
		return r
	}
	var createdF File
	must(t, json.NewDecoder(rawWriteCall("workspace-a", "app.ts", []byte("original"), "", 200).Body).Decode(&createdF))
	readRec := rawReadCall("workspace-a", "app.ts", 200)
	other := rawReadCall("workspace-b", "app.ts", 404)
	check(t, createdF.Version != "" && len(createdF.Content) == 0 && readRec.Header().Get("X-Kabiro-Source-Version") == createdF.Version && readRec.Body.String() == "original" && !bytes.Contains(other.Body.Bytes(), []byte("original")), "svc scope")
	rawWriteCall("workspace-a", "app.ts", []byte("stale"), "", 409)
	rawWriteCall("workspace-a", "app.ts", []byte("edited"), createdF.Version, 200)
	for _, op := range []string{"shell", "exec", "tunnel"} {
		check(t, serviceRequest(t, svc, "workspace-a", op, map[string]any{"path": "app.ts", "command": "node -v"}).Code != 200, op)
	}
	call("mkdir", map[string]any{"path": "src"}, 200)
	call("mkdir", map[string]any{"path": "src"}, 200)
	rawWriteCall("workspace-a", "src/app.ts", []byte("source"), "", 200)
	call("rename", map[string]any{"path": "src/app.ts", "destination": "src/main.ts", "overwrite": false}, 200)
	rawReadCall("workspace-a", "src/app.ts", 404)
	rawReadCall("workspace-a", "src/main.ts", 200)
	rawWriteCall("workspace-a", "src/other.ts", []byte("other"), "", 200)
	call("rename", map[string]any{"path": "src/main.ts", "destination": "src/other.ts", "overwrite": false}, 409)
	call("delete", map[string]any{"path": "src", "recursive": false}, 409)
	call("delete", map[string]any{"path": "src", "recursive": true}, 200)
	call("stat", map[string]any{"path": "src"}, 404)
	for _, name := range []string{"", ".git", "../outside"} {
		call("delete", map[string]any{"path": name, "recursive": true}, 403)
		call("mkdir", map[string]any{"path": name}, 403)
	}
	// Raw binary streaming write + read + ETag 304 (supports >2 MiB assets without Base64).
	call("mkdir", map[string]any{"path": "assets"}, 200)
	bigAsset := bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 1<<20) // 4 MiB binary asset
	rawWrite := httptest.NewRecorder()
	svc.Handle(context.Background(), protocol.SourceRequest{
		Method: http.MethodPost, Path: "/v1/workspaces/workspace-a/write",
		Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "assets%2Fhero.png", "x-kabiro-source-version": ""},
		Body:    bytes.NewReader(bigAsset),
	}, rawWrite)
	check(t, rawWrite.Code == 200, "raw write status", rawWrite.Code)
	var rawSaved File
	must(t, json.NewDecoder(rawWrite.Body).Decode(&rawSaved))
	rawRead := httptest.NewRecorder()
	svc.Handle(context.Background(), protocol.SourceRequest{
		Method: http.MethodPost, Path: "/v1/workspaces/workspace-a/read",
		Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "assets%2Fhero.png"},
	}, rawRead)
	check(t, rawRead.Code == 200 && rawRead.Header().Get("X-Kabiro-Source-Version") == rawSaved.Version && bytes.Equal(rawRead.Body.Bytes(), bigAsset), "raw read")
	raw304 := httptest.NewRecorder()
	svc.Handle(context.Background(), protocol.SourceRequest{
		Method: http.MethodPost, Path: "/v1/workspaces/workspace-a/read",
		Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "assets%2Fhero.png", "if-none-match": `"` + rawSaved.Version + `"`},
	}, raw304)
	check(t, raw304.Code == 304 && raw304.Body.Len() == 0, "raw read 304")

	evRec, done := httptest.NewRecorder(), make(chan struct{})
	go func() {
		svc.Handle(context.Background(), protocol.SourceRequest{Method: "GET", Path: "/v1/workspaces/workspace-a/events"}, evRec)
		close(done)
	}()
	time.Sleep(25 * time.Millisecond)
	svc.Revoke()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("revocation left event stream open")
	}
	check(t, evRec.Code == 200 && strings.Contains(evRec.Body.String(), `"resync"`), evRec.Code)
	rawReadCall("workspace-a", "app.ts", 403)
	call("mkdir", map[string]any{"path": "revoked"}, 403)

	// Watch incremental add/delete, burst close, slow reader resync, excluded dirs & search/files ordering.
	sw, cw := testSource(t)
	must(t, os.Mkdir(filepath.Join(cw, "src"), 0755))
	must(t, os.Mkdir(filepath.Join(cw, "keep"), 0755))
	wCtx, wCancel := context.WithCancel(context.Background())
	defer wCancel()
	stream, err := sw.Watch(wCtx)
	must(t, err)
	_, err = sw.Write("src/human.ts", []byte("human"), "")
	must(t, err)
	awaitChange(t, stream, "src/human.ts", true)
	must(t, os.WriteFile(filepath.Join(cw, "src", "human.ts"), []byte("runtime"), 0644))
	awaitChange(t, stream, "src/human.ts", true)
	must(t, os.Mkdir(filepath.Join(cw, "added"), 0755))
	awaitChange(t, stream, "added", true)
	must(t, os.WriteFile(filepath.Join(cw, "added", "child.ts"), []byte("ok"), 0644))
	awaitChange(t, stream, "added/child.ts", true)
	must(t, os.Remove(filepath.Join(cw, "added", "child.ts")))
	awaitChange(t, stream, "added/child.ts", true)
	must(t, os.Remove(filepath.Join(cw, "added")))
	awaitChange(t, stream, "added", true)
	must(t, os.WriteFile(filepath.Join(cw, "keep", "live.ts"), []byte("ok"), 0644))
	awaitChange(t, stream, "keep/live.ts", true)
	wCancel()
	awaitStreamClosed(t, stream, "cancel retained watch")

	sb, cb := testSource(t)
	st2, err := sb.Watch(context.Background())
	must(t, err)
	for i := range 256 {
		must(t, os.WriteFile(filepath.Join(cb, "burst"), []byte{byte(i)}, 0644))
	}
	must(t, sb.Close())
	awaitStreamClosed(t, st2, "Close blocked")
	w := &sourceWatch{changes: make(chan Change, watchQueue)}
	for range watchQueue + 1 {
		w.emit(Change{Path: "app.ts", Kind: "updated"})
	}
	check(t, len(w.changes) == 1 && (<-w.changes).Kind == "resync", "resync")
	for _, d := range []string{"node_modules", ".next", ".turbo", "dist", "build", "target", ".venv", "__pycache__", ".cache", "coverage"} {
		check(t, excludedWatchPath(d) && excludedWatchPath("apps/web/"+d+"/index.js"), d)
	}
	for _, ok := range []string{"", "src", "src/app.ts", "packages/core/builder.ts", "docs/targets.md"} {
		check(t, !excludedWatchPath(ok), ok)
	}

	s3, c3 := testSource(t)
	out := t.TempDir()
	must(t, os.WriteFile(filepath.Join(out, "secret.ts"), []byte("PRIVATE_SEARCH_MATCH"), 0600))
	must(t, os.Symlink(out, filepath.Join(c3, "linked")))
	must(t, os.Link(filepath.Join(out, "secret.ts"), filepath.Join(c3, "hardlink.ts")))
	must(t, os.Mkdir(filepath.Join(c3, ".git"), 0700))
	must(t, os.WriteFile(filepath.Join(c3, ".git", "config"), []byte("PRIVATE_SEARCH_MATCH"), 0600))
	sec, err := s3.Search(context.Background(), Search{Query: "PRIVATE_SEARCH_MATCH", Include: []string{"**"}})
	check(t, err == nil && len(sec.Results) == 0, "protected search")
	for _, d := range []string{"src", "a", "b", "b/nested"} {
		must(t, os.MkdirAll(filepath.Join(c3, d), 0755))
	}
	for rel, body := range map[string][]byte{
		"src/app.ts": []byte("hello\n😀 café TODO\ntodos TODO\n"), "z.ts": []byte("alpha Needle alpha\n"),
		"a/one.ts": []byte("Needle first\nneedle lower\n"), "a/two.ts": []byte("no match\n"),
		"b/file.ts": []byte("NeedleX Needle\n"), "b/nested/end.ts": []byte("café Needle\n"),
		"b/binary.ts": {'N', 'e', 'e', 'd', 'l', 'e', 0x00, 'x'},
	} {
		must(t, os.WriteFile(filepath.Join(c3, rel), body, 0644))
	}
	res, e1 := s3.Search(context.Background(), Search{Query: "todo", WholeWord: true, Include: []string{"**/*.ts"}})
	ex, e2 := s3.Search(context.Background(), Search{Query: "T.DO", Regex: true, MatchCase: true, Exclude: []string{"src/**"}})
	cCtx, cCancel := context.WithCancel(context.Background())
	cCancel()
	_, e3 := s3.Search(cCtx, Search{Query: "TODO"})
	lit, e4 := s3.Search(context.Background(), Search{Query: "Needle", MatchCase: true, WholeWord: true})
	lim, e5 := s3.Search(context.Background(), Search{Query: "Needle", MatchCase: true, WholeWord: true, MaxResults: 2})
	want := []string{"a/one.ts", "b/file.ts", "b/nested/end.ts", "z.ts"}
	listed, fErr := s3.Files(context.Background())
	wantFiles := []string{"a/one.ts", "a/two.ts", "b/binary.ts", "b/file.ts", "b/nested/end.ts", "src/app.ts", "z.ts"}
	check(t, e1 == nil && len(res.Results) == 1 && len(res.Results[0].Matches) == 2 && res.Results[0].Matches[0].Line == 2 && res.Results[0].Matches[0].Character == 8 && res.Results[0].Matches[0].Length == 4 && e2 == nil && len(ex.Results) == 0 && e3 != nil && e4 == nil && !lit.Truncated && len(lit.Results) == len(want) && lit.Results[2].Matches[0].Character == 6 && e5 == nil && lim.Truncated && len(lim.Results) == 2 && lim.Results[0].Path == "a/one.ts" && lim.Results[1].Path == "b/file.ts" && fErr == nil && !listed.Truncated && len(listed.Files) == len(wantFiles), "search/files")
	for i, w := range want {
		check(t, lit.Results[i].Path == w && len(lit.Results[i].Matches) == 1, i, w)
	}
	for i, w := range wantFiles {
		check(t, listed.Files[i] == w, i, w)
	}
}

func TestSourceWatchUnreadableSubtreeKeepsAccessibleFilesLive(t *testing.T) {
	if os.Geteuid() == 0 {
		dir, err := os.MkdirTemp("", "kabiro-source-watch-unpriv-")
		must(t, err)
		defer os.RemoveAll(dir)
		must(t, os.Chmod(dir, 0755))
		bin, err := os.ReadFile(os.Args[0])
		must(t, err)
		exe := filepath.Join(dir, "workspacefiles.test")
		must(t, os.WriteFile(exe, bin, 0555))
		must(t, os.Chmod(exe, 0555))
		child := exec.Command(exe, "-test.run=^"+t.Name()+"$", "-test.v")
		child.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000}}
		out, err := child.CombinedOutput()
		checkf(t, err == nil, "unprivileged watch: %v\n%s", err, out)
		return
	}
	source, checkout := testSource(t)
	must(t, os.Mkdir(filepath.Join(checkout, "src"), 0755))
	priv := filepath.Join(checkout, "private")
	must(t, os.Mkdir(priv, 0000))
	t.Cleanup(func() { _ = os.Chmod(priv, 0700) })
	_, err := source.List("private")
	check(t, errors.Is(err, syscall.EACCES), err)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := source.Watch(ctx)
	must(t, err)
	another := filepath.Join(checkout, "another-private")
	must(t, os.Mkdir(another, 0000))
	t.Cleanup(func() { _ = os.Chmod(another, 0700) })
	awaitChange(t, stream, "another-private", false)
	_, err = source.Write("src/after.ts", []byte("readable"), "")
	must(t, err)
	awaitChange(t, stream, "src/after.ts", false)
	info, sErr := os.Stat(priv)
	_, lErr := source.List("private")
	must(t, os.Chmod(checkout, 0000))
	t.Cleanup(func() { _ = os.Chmod(checkout, 0700) })
	_, wErr := source.Watch(ctx)
	check(t, sErr == nil && info.Mode().Perm() == 0 && errors.Is(lErr, syscall.EACCES) && errors.Is(wErr, syscall.EACCES), "unreadable")
}
