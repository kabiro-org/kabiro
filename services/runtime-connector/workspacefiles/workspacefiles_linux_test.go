package workspacefiles

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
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

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func testSource(t *testing.T) (*Source, string) {
	t.Helper()
	checkout := t.TempDir()
	s, err := Open(checkout)
	testutil.Must(t, err)
	t.Cleanup(func() { s.Close() })
	return s, checkout
}

func TestSourceRejectsGitSymlinkAncestors(t *testing.T) {
	s, dir := testSource(t)
	testutil.Must(t, os.Mkdir(filepath.Join(dir, ".git"), 0755))
	testutil.Must(t, os.WriteFile(filepath.Join(dir, ".git", "config"), []byte("protected"), 0644))
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "ordinary"), []byte("ordinary"), 0644))
	testutil.Must(t, os.Symlink(".git", filepath.Join(dir, "gitlink")))
	for _, tc := range []struct {
		name string
		run  func() error
	}{
		{"read", func() error {
			f, _, _, err := s.OpenRead("gitlink/config")
			if f != nil {
				_ = f.Close()
			}
			return err
		}},
		{"stat", func() error { _, err := s.Stat("gitlink/config"); return err }},
		{"list", func() error { _, err := s.List("gitlink/subdir"); return err }},
		{"write", func() error { _, err := s.WriteStream("gitlink/new", strings.NewReader("bad"), ""); return err }},
		{"mkdir", func() error { return s.Mkdir("gitlink/newdir") }},
		{"rename-source", func() error { return s.Rename("gitlink/config", "ordinary", true) }},
		{"rename-destination", func() error { return s.Rename("ordinary", "gitlink/config", true) }},
		{"delete", func() error { return s.Delete("gitlink/config", false) }},
		{"delete-recursive", func() error { return s.Delete("gitlink/config", true) }},
	} {
		t.Run(tc.name, func(t *testing.T) { testutil.Check(t, errors.Is(tc.run(), ErrPath), tc.name) })
	}
	data, err := os.ReadFile(filepath.Join(dir, ".git", "config"))
	testutil.Check(t, err == nil && string(data) == "protected", string(data), err)
}

func TestSourceWatchHubSubscriberLimit(t *testing.T) {
	s, _ := testSource(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	for range 16 {
		_, err := s.subscribeWatch(ctx)
		testutil.Must(t, err)
	}
	_, err := s.subscribeWatch(ctx)
	testutil.Check(t, errors.Is(err, ErrTooLarge), err)
	s.watchMu.Lock()
	testutil.Check(t, len(s.watchHub.subscribers) == 16, len(s.watchHub.subscribers))
	s.watchMu.Unlock()
}

func TestCompanionSearchCumulativeByteBudget(t *testing.T) {
	parent := t.TempDir()
	checkout := filepath.Join(parent, "project")
	testutil.Must(t, os.Mkdir(checkout, 0755))
	companion := filepath.Join(parent, "repos", "dependency")
	testutil.Must(t, os.MkdirAll(companion, 0755))
	for _, name := range []string{"a.txt", "b.txt", "c.txt"} {
		f, err := os.Create(filepath.Join(companion, name))
		testutil.Must(t, err)
		testutil.Must(t, f.Truncate(24<<20))
		testutil.Must(t, f.Close())
	}
	s, err := Open(checkout)
	testutil.Must(t, err)
	defer s.Close()
	result, err := s.SearchAt(t.Context(), "@repos/dependency", Search{Query: "absent"})
	testutil.Check(t, err == nil && result.Truncated && len(result.Results) == 0, result, err)
}

func TestCompanionSourceConfinementAndReadOnly(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "actor")
	testutil.Must(t, os.Mkdir(parent, 0755))
	checkout := filepath.Join(parent, "project")
	testutil.Must(t, os.Mkdir(checkout, 0755))
	s, err := Open(checkout)
	testutil.Must(t, err)
	t.Cleanup(func() { _ = s.Close() })
	entries, err := s.List("@repos")
	testutil.Check(t, err == nil && len(entries) == 0, entries, err)
	for _, alias := range []string{"zeta", "alpha", "INVALID"} {
		testutil.Must(t, os.MkdirAll(filepath.Join(parent, "repos", alias, "src"), 0755))
		testutil.Must(t, os.WriteFile(filepath.Join(parent, "repos", alias, "src", "read.txt"), []byte("companion marker"), 0644))
	}
	outside := t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(outside, "secret"), []byte("secret"), 0644))
	testutil.Must(t, os.Symlink(outside, filepath.Join(parent, "repos", "escape")))
	testutil.Must(t, os.Symlink(outside, filepath.Join(parent, "repos", "alpha", "link")))
	entries, err = s.List("@repos")
	testutil.Check(t, err == nil && len(entries) == 2 && entries[0].Name == "alpha" && entries[1].Name == "zeta", entries, err)
	entries, err = s.List("@repos/alpha")
	testutil.Check(t, err == nil && len(entries) == 1 && entries[0].Name == "src", entries, err)
	f, _, _, err := s.OpenRead("@repos/alpha/src/read.txt")
	testutil.Must(t, err)
	data, err := io.ReadAll(f)
	_ = f.Close()
	testutil.Check(t, err == nil && string(data) == "companion marker", string(data), err)
	for _, name := range []string{"@repos/../project", "@repos/alpha/../zeta/src/read.txt", "@repos/alpha/.git/config", "@repos/escape/secret", "@repos/alpha/link/secret", "@repos/INVALID/src/read.txt"} {
		t.Run(name, func(t *testing.T) {
			f, _, _, err := s.OpenRead(name)
			if f != nil {
				_ = f.Close()
			}
			testutil.Check(t, err != nil, name)
		})
	}
	for _, name := range []string{"@repos", "@repos/alpha", "@repos/alpha/src/read.txt", "@repos/../project"} {
		t.Run("read-only:"+name, func(t *testing.T) {
			_, writeErr := s.WriteStream(name, bytes.NewReader(nil), "")
			for _, err := range []error{writeErr, s.Mkdir(name), s.Rename(name, "target", false), s.Rename("target", name, false), s.Delete(name, true)} {
				testutil.Check(t, errors.Is(err, ErrReadOnly), err)
			}
		})
	}
	files, err := s.Files(context.Background())
	testutil.Check(t, err == nil && len(files.Files) == 0, files, err)
	entries, err = s.List("")
	testutil.Check(t, err == nil && len(entries) == 0, entries, err)
	primarySearch, err := s.Search(context.Background(), Search{Query: "marker"})
	testutil.Check(t, err == nil && len(primarySearch.Results) == 0, primarySearch, err)
	files, err = s.FilesAt(context.Background(), "@repos/alpha")
	testutil.Check(t, err == nil && len(files.Files) == 1 && files.Files[0] == "@repos/alpha/src/read.txt", files, err)
	search, err := s.SearchAt(context.Background(), "@repos/alpha", Search{Query: "marker", Include: []string{"**/*.txt"}})
	testutil.Check(t, err == nil && len(search.Results) == 1, search, err)
	// The repos parent itself is not an allowed symlink, either.
	testutil.Must(t, os.Rename(filepath.Join(parent, "repos"), filepath.Join(parent, "repos-pinned")))
	testutil.Must(t, os.Symlink(outside, filepath.Join(parent, "repos")))
	_, err = s.List("@repos")
	testutil.Check(t, errors.Is(err, ErrPath), err)
	_, err = s.Stat("@repos/alpha/src/read.txt")
	testutil.Check(t, errors.Is(err, ErrPath), err)
	testutil.Must(t, os.Remove(filepath.Join(parent, "repos")))
	testutil.Must(t, os.Rename(filepath.Join(parent, "repos-pinned"), filepath.Join(parent, "repos")))
	_, err = s.Stat("@repos/alpha/src/read.txt")
	testutil.Must(t, err)
	// A cached root must not keep exposing a pruned or replaced checkout.
	testutil.Must(t, os.Rename(filepath.Join(parent, "repos", "alpha"), filepath.Join(parent, "old-alpha")))
	_, err = s.List("@repos")
	testutil.Must(t, err)
	_, cached := s.companions["alpha"]
	testutil.Check(t, !cached, "pruned companion handle retained")
	_, err = s.Stat("@repos/alpha/src/read.txt")
	testutil.Check(t, errors.Is(err, os.ErrNotExist), err)
	testutil.Must(t, os.MkdirAll(filepath.Join(parent, "repos", "alpha"), 0755))
	testutil.Must(t, os.WriteFile(filepath.Join(parent, "repos", "alpha", "new.txt"), []byte("new"), 0644))
	entries, err = s.List("@repos/alpha")
	testutil.Check(t, err == nil && len(entries) == 1 && entries[0].Name == "new.txt", entries, err)
	// Replacing the absolute Actor directory must not replace its pinned root.
	testutil.Must(t, os.MkdirAll(filepath.Join(outside, "repos", "alpha"), 0755))
	testutil.Must(t, os.WriteFile(filepath.Join(outside, "repos", "alpha", "secret"), []byte("secret"), 0644))
	testutil.Must(t, os.Rename(parent, parent+"-pinned"))
	testutil.Must(t, os.Symlink(outside, parent))
	entries, err = s.List("@repos/alpha")
	testutil.Check(t, err == nil && len(entries) == 1 && entries[0].Name == "new.txt", entries, err)
}

func awaitChange(t *testing.T, stream <-chan Change, name string, forbidResync bool) {
	t.Helper()
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for {
		select {
		case c, open := <-stream:
			testutil.Check(t, open && (!forbidResync || c.Kind != "resync"), name, c)
			if c.Path == name || (!forbidResync && c.Kind == "resync") {
				return
			}
		case <-timer.C:
			t.Fatalf("watch missed %q", name)
		}
	}
}

func initRepo(t *testing.T, repo string, files map[string]string, msg string) string {
	t.Helper()
	if _, err := os.Stat(filepath.Join(repo, ".git")); err != nil {
		for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "F"}, {"config", "user.email", "f@k.invalid"}} {
			_, err := initGit(context.Background(), repo, args...)
			testutil.Must(t, err)
		}
	}
	for name, content := range files {
		testutil.Must(t, os.WriteFile(filepath.Join(repo, name), []byte(content), 0644))
	}
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", msg}} {
		_, err := initGit(context.Background(), repo, args...)
		testutil.Must(t, err)
	}
	rev, err := initGit(context.Background(), repo, "rev-parse", "HEAD")
	testutil.Must(t, err)
	return rev
}

func TestSourceCASConfinementHTTPWatchSearchAndInit(t *testing.T) {
	// CAS, race, confinement, recursive delete & size bound.
	source, checkout := testSource(t)
	writeFile := func(s *Source, name string, data []byte, obs string) (File, error) {
		return s.WriteStream(name, bytes.NewReader(data), obs)
	}
	testutil.Must(t, os.WriteFile(filepath.Join(checkout, "app.ts"), []byte("orig"), 0755))
	rf, _, readVer, err := source.OpenRead("app.ts")
	if rf != nil {
		rf.Close()
	}
	saved, e1 := writeFile(source, "app.ts", []byte("human"), readVer)
	_, replayStale := writeFile(source, "app.ts", []byte("human"), readVer)
	testutil.Must(t, os.WriteFile(filepath.Join(checkout, "app.ts"), []byte("agent-updated"), 0755))
	_, staleErr := writeFile(source, "app.ts", []byte("stale"), saved.Version)
	created, _ := writeFile(source, "new.txt", []byte("init"), "")
	_, ovErr := writeFile(source, "new.txt", []byte("blind"), "")
	testutil.Check(t, err == nil && e1 == nil && errors.Is(replayStale, ErrConflict) && errors.Is(staleErr, ErrConflict) && errors.Is(ovErr, ErrConflict), "cas")

	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, c := range []string{"first", "second"} {
		wg.Go(func() { _, e := writeFile(source, "new.txt", []byte(c), created.Version); results <- e })
	}
	wg.Wait()
	close(results)
	okN, confN := 0, 0
	for e := range results {
		if e == nil {
			okN++
		} else if errors.Is(e, ErrConflict) {
			confN++
		}
	}
	testutil.Check(t, okN == 1 && confN == 1, okN, confN)

	outside := t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(outside, "s"), []byte("x"), 0600))
	testutil.Must(t, os.Symlink(outside, filepath.Join(checkout, "esc")))
	testutil.Must(t, unix.Mkfifo(filepath.Join(checkout, "pipe"), 0600))
	for _, name := range []string{"../s", "/etc/passwd", ".git/config", "esc/s", "pipe"} {
		f, _, _, rErr := source.OpenRead(name)
		if f != nil {
			f.Close()
		}
		testutil.Check(t, rErr != nil, name)
	}
	_, wOver := writeFile(source, "large", bytes.Repeat([]byte("x"), MaxFileBytes+1), "")
	testutil.Check(t, errors.Is(wOver, ErrTooLarge), wOver)

	// HTTP Service, ETag 304, CRUD & revocation.
	srcSvc, _ := testSource(t)
	svc, err := NewService(srcSvc, "workspace-a")
	testutil.Must(t, err)
	t.Cleanup(svc.Revoke)
	req := func(ws, op string, hdrs map[string]string, body []byte, want int) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		httpReq := httptest.NewRequest(http.MethodPost, "/v1/workspaces/"+ws+"/"+op, bytes.NewReader(body))
		for k, v := range hdrs {
			httpReq.Header.Set(k, v)
		}
		svc.ServeHTTP(r, httpReq)
		testutil.Checkf(t, r.Code == want, "%s got %d want %d", op, r.Code, want)
		return r
	}
	var savedF File
	big := bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 1<<16)
	testutil.Must(t, json.NewDecoder(req("workspace-a", "write", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape("app.ts")}, big, 200).Body).Decode(&savedF))
	rRead := req("workspace-a", "read", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "app.ts"}, nil, 200)
	testutil.Check(t, rRead.Header().Get("Content-Type") == "text/plain; charset=utf-8", "text ct")
	rGzip := req("workspace-a", "read", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "app.ts", "accept-encoding": "gzip"}, nil, 200)
	testutil.Check(t, rGzip.Header().Get("Content-Encoding") == "gzip" && rGzip.Body.Len() < len(big)/4, "gzip ratio")
	gzr, gErr := gzip.NewReader(bytes.NewReader(rGzip.Body.Bytes()))
	testutil.Must(t, gErr)
	unpacked, uErr := io.ReadAll(gzr)
	testutil.Must(t, uErr)
	_ = gzr.Close()
	testutil.Check(t, bytes.Equal(unpacked, big), "gzip roundtrip")
	req("workspace-a", "read", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "app.ts", "if-none-match": `"` + savedF.Version + `"`}, nil, 304)
	req("workspace-b", "read", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "app.ts"}, nil, 404)
	req("workspace-a", "mkdir", nil, []byte(`{"path":"src"}`), 200)
	req("workspace-a", "rename", nil, []byte(`{"path":"app.ts","destination":"src/main.ts"}`), 200)
	req("workspace-a", "delete", nil, []byte(`{"path":"src","recursive":true}`), 200)
	testutil.Check(t, rRead.Header().Get("X-Kabiro-Source-Version") == savedF.Version && bytes.Equal(rRead.Body.Bytes(), big), "raw")
	svc.Revoke()
	req("workspace-a", "mkdir", nil, []byte(`{"path":"revoked"}`), 403)

	// Watch + Search + Files.
	sw, cw := testSource(t)
	testutil.Must(t, os.Mkdir(filepath.Join(cw, "src"), 0755))
	wCtx, wCancel := context.WithCancel(context.Background())
	stream, err := sw.Watch(wCtx)
	testutil.Must(t, err)
	_, _ = writeFile(sw, "src/a.ts", []byte("hello\n😀 café TODO\n"), "")
	awaitChange(t, stream, "src/a.ts", true)
	wCancel()
	for range stream {
	}
	res, eS := sw.Search(context.Background(), Search{Query: "todo", WholeWord: true, Include: []string{"**/*.ts"}})
	listed, eF := sw.Files(context.Background())
	testutil.Check(t, eS == nil && len(res.Results) == 1 && res.Results[0].Matches[0].Character == 8 && eF == nil && len(listed.Files) == 1 && excludedWatchPath("apps/node_modules/x.js"), res, listed)

	// Init and shallow/side clones.
	ctx, repo := context.Background(), filepath.Join(t.TempDir(), "origin")
	testutil.Must(t, os.Mkdir(repo, 0755))
	firstRev := initRepo(t, repo, map[string]string{".gitignore": "node_modules/\n", "source.txt": "v0"}, "v0")
	tipRev := initRepo(t, repo, map[string]string{"source.txt": "v3"}, "v3")
	_, _ = initGit(ctx, repo, "checkout", "-b", "feature/side")
	sideRev := initRepo(t, repo, map[string]string{"source.txt": "side"}, "side")
	_, _ = initGit(ctx, repo, "checkout", "main")
	for _, tc := range []struct {
		rev, branch, want string
		shallow           bool
	}{{tipRev, "main", "v3", false}, {firstRev, "", "v0", false}, {sideRev, "", "side", false}, {tipRev, "", "v3", true}} {
		p := t.TempDir()
		testutil.Must(t, InitializeActor(ctx, p, Initialization{WorkspaceID: "ws-t", ProjectID: "proj", Revision: tc.rev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/h.git", Branch: tc.branch, Shallow: tc.shallow}))
		c, _ := os.ReadFile(filepath.Join(p, "project", "source.txt"))
		testutil.Check(t, string(c) == tc.want, tc)
	}

	// Unprivileged watch survives unreadable sibling.
	if os.Geteuid() != 0 {
		su, cu := testSource(t)
		testutil.Must(t, os.Mkdir(filepath.Join(cu, "src"), 0755))
		priv := filepath.Join(cu, "private")
		testutil.Must(t, os.Mkdir(priv, 0000))
		t.Cleanup(func() { _ = os.Chmod(priv, 0700) })
		uCtx, uCancel := context.WithCancel(context.Background())
		defer uCancel()
		st, err := su.Watch(uCtx)
		testutil.Must(t, err)
		_, _ = writeFile(su, "src/after.ts", []byte("ok"), "")
		awaitChange(t, st, "src/after.ts", false)
	} else {
		dir, err := os.MkdirTemp("", "kabiro-watch-unpriv-")
		testutil.Must(t, err)
		defer os.RemoveAll(dir)
		testutil.Must(t, os.Chmod(dir, 0755))
		bin, _ := os.ReadFile(os.Args[0])
		exe := filepath.Join(dir, "workspacefiles.test")
		testutil.Must(t, os.WriteFile(exe, bin, 0555))
		child := exec.Command(exe, "-test.run=^TestSourceCASConfinementHTTPWatchSearchAndInit$")
		child.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}}
		if out, err := child.CombinedOutput(); err != nil {
			t.Fatalf("unpriv: %v\n%s", err, string(out))
		}
	}
}
