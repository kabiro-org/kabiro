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
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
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
		svc.Handle(context.Background(), protocol.SourceRequest{Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/" + op, Headers: hdrs, Body: bytes.NewReader(body)}, r)
		testutil.Checkf(t, r.Code == want, "%s got %d want %d", op, r.Code, want)
		return r
	}
	var savedF File
	big := bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 1<<16)
	testutil.Must(t, json.NewDecoder(req("workspace-a", "write", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape("app.ts")}, big, 200).Body).Decode(&savedF))
	rRead := req("workspace-a", "read", map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": "app.ts"}, nil, 200)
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
	// Fork reconciliation switches branch/revision, scrubs gitignored files, stale branches, missing origin, index.lock & opencode DB, and rejects wrong project.
	forkParent := t.TempDir()
	testutil.Must(t, InitializeActor(ctx, forkParent, Initialization{WorkspaceID: "ws-base", ProjectID: "proj", Revision: tipRev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/h.git", Branch: "main"}))
	forkCheckout := filepath.Join(forkParent, "project")
	testutil.Must(t, os.WriteFile(filepath.Join(forkCheckout, ".gitignore"), []byte(".env\nnode_modules/\n"), 0644))
	testutil.Must(t, os.WriteFile(filepath.Join(forkCheckout, ".env"), []byte("SECRET=leak\n"), 0600))
	testutil.Must(t, os.WriteFile(filepath.Join(forkCheckout, "dirty.tmp"), []byte("stale"), 0644))
	testutil.Must(t, os.WriteFile(filepath.Join(forkCheckout, ".git", "index.lock"), []byte("lock"), 0600))
	testutil.Must(t, os.WriteFile(filepath.Join(forkCheckout, ".git", "kabiro-opencode.db"), []byte("db"), 0600))
	_, _ = initGit(ctx, forkCheckout, "branch", "stale-user-branch")
	_, _ = initGit(ctx, forkCheckout, "remote", "remove", "origin")
	testutil.Must(t, ReconcileForkedCheckout(ctx, forkCheckout, Initialization{WorkspaceID: "ws-fork", ProjectID: "proj", Revision: sideRev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/h.git", Branch: "feature/side"}))
	sideContent, _ := os.ReadFile(filepath.Join(forkCheckout, "source.txt"))
	_, dirtyErr := os.Lstat(filepath.Join(forkCheckout, "dirty.tmp"))
	_, envErr := os.Lstat(filepath.Join(forkCheckout, ".env"))
	_, dbErr := os.Lstat(filepath.Join(forkCheckout, ".git", "kabiro-opencode.db"))
	_, staleBranchErr := initGit(ctx, forkCheckout, "show-ref", "--verify", "--quiet", "refs/heads/stale-user-branch")
	wrongProjErr := ReconcileForkedCheckout(ctx, forkCheckout, Initialization{WorkspaceID: "ws-fork", ProjectID: "other-proj", Revision: sideRev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/h.git", Branch: "feature/side"})
	testutil.Check(t, string(sideContent) == "side" && os.IsNotExist(dirtyErr) && os.IsNotExist(envErr) && os.IsNotExist(dbErr) && staleBranchErr != nil && wrongProjErr != nil, string(sideContent), dirtyErr, envErr, dbErr, staleBranchErr, wrongProjErr)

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
