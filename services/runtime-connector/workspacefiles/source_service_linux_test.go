package workspacefiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func testSource(t *testing.T) (*Source, string) {
	t.Helper()
	checkout := t.TempDir()
	source, err := Open(checkout)
	must(t, err)
	t.Cleanup(func() { source.Close() })
	return source, checkout
}

func testService(t *testing.T) (*Service, *httptest.Server, Access) {
	t.Helper()
	source, _ := testSource(t)
	access := Access{WorkspaceID: "workspace-a", ServiceID: "source-a", Epoch: 7, Token: strings.Repeat("a", 32)}
	svc, err := NewService(source, access)
	must(t, err)
	srv := httptest.NewServer(svc)
	t.Cleanup(func() { svc.Revoke(); srv.Close() })
	return svc, srv, access
}

func serviceRequest(t *testing.T, srv *httptest.Server, access Access, op string, body any) *http.Response {
	t.Helper()
	enc, err := json.Marshal(body)
	must(t, err)
	req, err := http.NewRequest("POST", srv.URL+"/v1/workspaces/"+access.WorkspaceID+"/"+op, bytes.NewReader(enc))
	must(t, err)
	req.Header.Set("Authorization", "Bearer "+access.Token)
	req.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
	req.Header.Set("X-Kabiro-Source-Epoch", "7")
	resp, err := srv.Client().Do(req)
	must(t, err)
	t.Cleanup(func() { resp.Body.Close() })
	return resp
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

func TestSourceReadWriteCASBoundsConfinementAndExplorer(t *testing.T) {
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
	check(t, err == nil && e1 == nil && e2 == nil && saved.Version != read.Version && rep.Version == saved.Version && rep.Mtime == saved.Mtime && string(content) == "human edit" && info.Mode().Perm() == 0755 && errors.Is(staleErr, ErrConflict) && string(afterStale) == "agent edit", "rw/cas/replay")

	created, err := source.Write("new.txt", []byte("initial"), "")
	must(t, err)
	cRep, cErr := source.Write("new.txt", []byte("initial"), "")
	_, ovErr := source.Write("new.txt", []byte("blind"), "")
	check(t, cErr == nil && cRep.Version == created.Version && errors.Is(ovErr, ErrConflict), "create CAS")
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, c := range []string{"first", "second"} {
		wg.Add(1)
		go func(v string) {
			defer wg.Done()
			_, e := source.Write("new.txt", []byte(v), created.Version)
			results <- e
		}(c)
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

	// Path confinement: symlinks, hardlinks, FIFOs, .git, traversal & protected recursive delete.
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
	check(t, eList == nil && len(entries) == 0 && errors.Is(delGitErr, ErrPath) && string(keepData) == "keep" && string(outData) == "not source", "confinement")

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
	clMkdir := s2.Mkdir("closed")
	check(t, nErr == nil && len(nested) == 2 && errors.Is(stErr, unix.ENOENT) && errors.Is(wOver, ErrTooLarge) && errors.Is(rOver, ErrTooLarge) && errors.Is(clRead, os.ErrClosed) && errors.Is(clMkdir, os.ErrClosed), "tree/bounds/close")
}

func TestIndependentSourceServiceHTTPExplorerAndRevocation(t *testing.T) {
	svc, srv, access := testService(t)
	call := func(op string, body map[string]any, want int) *http.Response {
		r := serviceRequest(t, srv, access, op, body)
		checkf(t, r.StatusCode == want, "%s got %d want %d", op, r.StatusCode, want)
		return r
	}
	var created File
	must(t, json.NewDecoder(call("write", map[string]any{"path": "app.ts", "content": []byte("original"), "version": ""}, 200).Body).Decode(&created))
	check(t, created.Version != "" && string(created.Content) == "original", "created")
	call("read", map[string]any{"path": "app.ts"}, 200)
	for _, alt := range []Access{
		{WorkspaceID: "workspace-b", ServiceID: access.ServiceID, Token: access.Token},
		{WorkspaceID: access.WorkspaceID, ServiceID: "source-b", Token: access.Token},
		{WorkspaceID: access.WorkspaceID, ServiceID: access.ServiceID, Token: "wrong"},
	} {
		r := serviceRequest(t, srv, alt, "read", map[string]string{"path": "app.ts"})
		body, _ := io.ReadAll(r.Body)
		check(t, r.StatusCode != 200 && !bytes.Contains(body, []byte(access.Token)) && !bytes.Contains(body, []byte("original")), "scope")
	}
	call("write", map[string]any{"path": "app.ts", "content": []byte("stale"), "version": ""}, 409)
	call("write", map[string]any{"path": "app.ts", "content": []byte("edited"), "version": created.Version}, 200)
	for _, op := range []string{"shell", "exec", "tunnel", "write"} {
		check(t, serviceRequest(t, srv, access, op, map[string]any{"path": "app.ts", "command": "node -v"}).StatusCode != 200, op)
	}
	call("mkdir", map[string]any{"path": "src"}, 200)
	call("mkdir", map[string]any{"path": "src"}, 200)
	call("write", map[string]any{"path": "src/app.ts", "content": []byte("source")}, 200)
	call("rename", map[string]any{"path": "src/app.ts", "destination": "src/main.ts", "overwrite": false}, 200)
	call("read", map[string]any{"path": "src/app.ts"}, 404)
	call("read", map[string]any{"path": "src/main.ts"}, 200)
	call("write", map[string]any{"path": "src/other.ts", "content": []byte("other")}, 200)
	call("rename", map[string]any{"path": "src/main.ts", "destination": "src/other.ts", "overwrite": false}, 409)
	call("delete", map[string]any{"path": "src", "recursive": false}, 409)
	call("delete", map[string]any{"path": "src", "recursive": true}, 200)
	call("stat", map[string]any{"path": "src"}, 404)
	for _, name := range []string{"", ".git", "../outside"} {
		call("delete", map[string]any{"path": name, "recursive": true}, 403)
		call("mkdir", map[string]any{"path": name}, 403)
	}

	req, _ := http.NewRequest("GET", srv.URL+"/v1/workspaces/"+access.WorkspaceID+"/events", nil)
	req.Header.Set("Authorization", "Bearer "+access.Token)
	req.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
	req.Header.Set("X-Kabiro-Source-Epoch", "7")
	evResp, err := srv.Client().Do(req)
	check(t, err == nil && evResp.StatusCode == 200, err)
	defer evResp.Body.Close()
	svc.Revoke()
	done := make(chan error, 1)
	go func() { _, e := io.ReadAll(evResp.Body); done <- e }()
	select {
	case e := <-done:
		must(t, e)
	case <-time.After(time.Second):
		t.Fatal("revocation left event stream open")
	}
	call("read", map[string]any{"path": "app.ts"}, 403)
	call("mkdir", map[string]any{"path": "revoked"}, 403)
}

func TestSourceWatchSearchSecurityAndOrdering(t *testing.T) {
	// Watch incremental dir add/delete avoiding resync, burst close, slow reader resync & excluded dirs.
	source, checkout := testSource(t)
	must(t, os.Mkdir(filepath.Join(checkout, "src"), 0755))
	must(t, os.Mkdir(filepath.Join(checkout, "keep"), 0755))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := source.Watch(ctx)
	must(t, err)
	_, err = source.Write("src/human.ts", []byte("human"), "")
	must(t, err)
	awaitChange(t, stream, "src/human.ts", true)
	must(t, os.WriteFile(filepath.Join(checkout, "src", "human.ts"), []byte("runtime"), 0644))
	awaitChange(t, stream, "src/human.ts", true)
	must(t, os.Mkdir(filepath.Join(checkout, "added"), 0755))
	awaitChange(t, stream, "added", true)
	must(t, os.WriteFile(filepath.Join(checkout, "added", "child.ts"), []byte("ok"), 0644))
	awaitChange(t, stream, "added/child.ts", true)
	must(t, os.Remove(filepath.Join(checkout, "added", "child.ts")))
	awaitChange(t, stream, "added/child.ts", true)
	must(t, os.Remove(filepath.Join(checkout, "added")))
	awaitChange(t, stream, "added", true)
	must(t, os.WriteFile(filepath.Join(checkout, "keep", "live.ts"), []byte("ok"), 0644))
	awaitChange(t, stream, "keep/live.ts", true)
	cancel()
	awaitStreamClosed(t, stream, "cancel retained watch")

	s2, c2 := testSource(t)
	st2, err := s2.Watch(context.Background())
	must(t, err)
	for i := range 256 {
		must(t, os.WriteFile(filepath.Join(c2, "burst"), []byte{byte(i)}, 0644))
	}
	must(t, s2.Close())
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

	// Search security (symlink/hardlink/.git), Unicode offsets, exclude, cancel & literal fast-path deterministic order.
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
	check(t, e1 == nil && len(res.Results) == 1 && len(res.Results[0].Matches) == 2 && res.Results[0].Matches[0].Line == 2 && res.Results[0].Matches[0].Character == 8 && res.Results[0].Matches[0].Length == 4 && e2 == nil && len(ex.Results) == 0 && e3 != nil && e4 == nil && !lit.Truncated && len(lit.Results) == len(want) && lit.Results[2].Matches[0].Character == 6 && e5 == nil && lim.Truncated && len(lim.Results) == 2 && lim.Results[0].Path == "a/one.ts" && lim.Results[1].Path == "b/file.ts", "search")
	for i, w := range want {
		check(t, lit.Results[i].Path == w && len(lit.Results[i].Matches) == 1, i, w)
	}
	listed, fErr := s3.Files(context.Background())
	wantFiles := []string{"a/one.ts", "a/two.ts", "b/binary.ts", "b/file.ts", "b/nested/end.ts", "src/app.ts", "z.ts"}
	check(t, fErr == nil && !listed.Truncated && len(listed.Files) == len(wantFiles), "files", fErr, listed.Files)
	for i, w := range wantFiles {
		check(t, listed.Files[i] == w, i, w, listed.Files[i])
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
