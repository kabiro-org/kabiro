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

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	check  = testutil.Check
	checkf = testutil.Checkf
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
	t.Cleanup(srv.Close)
	t.Cleanup(svc.Revoke)
	return svc, srv, access
}

func serviceRequest(t *testing.T, srv *httptest.Server, access Access, op string, body any) *http.Response {
	t.Helper()
	var payload io.Reader
	if s, ok := body.(string); ok {
		payload = strings.NewReader(s)
	} else {
		enc, err := json.Marshal(body)
		must(t, err)
		payload = bytes.NewReader(enc)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/workspaces/"+access.WorkspaceID+"/"+op, payload)
	must(t, err)
	req.Header.Set("Authorization", "Bearer "+access.Token)
	req.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
	req.Header.Set("X-Kabiro-Source-Epoch", "7")
	resp, err := srv.Client().Do(req)
	must(t, err)
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func awaitChange(t *testing.T, stream <-chan Change, name string) {
	t.Helper()
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for {
		select {
		case c, open := <-stream:
			check(t, open, "watch ended before observing change")
			if c.Path == name || c.Kind == "resync" {
				return
			}
		case <-timer.C:
			t.Fatalf("source watch did not observe %q", name)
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

func TestSourceWithoutExecution(t *testing.T) {
	source, checkout := testSource(t)
	must(t, os.WriteFile(filepath.Join(checkout, "app.ts"), []byte("original"), 0755))
	read, err := source.Read("app.ts")
	checkf(t, err == nil && string(read.Content) == "original" && read.Version != "", "read: %#v %v", read, err)
	saved, err := source.Write("app.ts", []byte("human edit"), read.Version)
	checkf(t, err == nil && saved.Version != read.Version, "save: %#v %v", saved, err)
	content, err := os.ReadFile(filepath.Join(checkout, "app.ts"))
	info, sErr := os.Stat(filepath.Join(checkout, "app.ts"))
	check(t, err == nil && string(content) == "human edit" && sErr == nil && info.Mode().Perm() == 0755, "edit or mode mismatch")
	must(t, os.WriteFile(filepath.Join(checkout, "app.ts"), []byte("agent edit"), 0755))
	_, err = source.Write("app.ts", []byte("stale human edit"), saved.Version)
	content, _ = os.ReadFile(filepath.Join(checkout, "app.ts"))
	check(t, errors.Is(err, ErrConflict) && string(content) == "agent edit", "stale write not rejected")
}

func TestSourceCreateAndConcurrentSaves(t *testing.T) {
	source, checkout := testSource(t)
	created, err := source.Write("new.txt", []byte("initial"), "")
	must(t, err)
	_, err = source.Write("new.txt", []byte("blind overwrite"), "")
	check(t, errors.Is(err, ErrConflict), "create overwrote existing file")
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, c := range []string{"first", "second"} {
		wg.Add(1)
		go func() { defer wg.Done(); _, err := source.Write("new.txt", []byte(c), created.Version); results <- err }()
	}
	wg.Wait()
	close(results)
	var conflicts, successes int
	for err := range results {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, ErrConflict):
			conflicts++
		default:
			t.Fatal(err)
		}
	}
	entries, _ := os.ReadDir(checkout)
	checkf(t, conflicts == 1 && successes == 1 && len(entries) == 1, "CAS=%d/%d entries=%d", successes, conflicts, len(entries))
}

func TestSourceContainsPathsLinksAndSpecialFiles(t *testing.T) {
	source, checkout := testSource(t)
	outside := t.TempDir()
	must(t, os.WriteFile(filepath.Join(outside, "secret"), []byte("not source"), 0600))
	must(t, os.Mkdir(filepath.Join(checkout, ".git"), 0700))
	must(t, os.WriteFile(filepath.Join(checkout, ".git", "config"), []byte("private metadata"), 0600))
	for name, target := range map[string]string{"escape": outside, "metadata": ".git"} {
		must(t, os.Symlink(target, filepath.Join(checkout, name)))
	}
	must(t, unix.Mkfifo(filepath.Join(checkout, "pipe"), 0600))
	must(t, os.Link(filepath.Join(outside, "secret"), filepath.Join(checkout, "hardlink")))
	for _, name := range []string{"../secret", "/etc/passwd", "a/../b", "a//b", ".git/config", "escape/secret", "metadata/config", "pipe", "hardlink"} {
		t.Run(name, func(t *testing.T) {
			_, rErr := source.Read(name)
			_, wErr := source.Write(name, []byte("overwrite"), "")
			check(t, rErr != nil && wErr != nil, "unsafe path accepted", name)
		})
	}
	entries, err := source.List("")
	content, _ := os.ReadFile(filepath.Join(outside, "secret"))
	check(t, err == nil && len(entries) == 0 && string(content) == "not source", "exposed or modified protected data")
}

func TestExplorerOperationsContainProtectedChildren(t *testing.T) {
	source, checkout := testSource(t)
	outside := t.TempDir()
	must(t, os.WriteFile(filepath.Join(outside, "secret"), []byte("outside"), 0600))
	must(t, source.Mkdir("folder"))
	_, err := source.Write("folder/keep.txt", []byte("keep"), "")
	must(t, err)
	must(t, os.Symlink(outside, filepath.Join(checkout, "escape")))
	for _, name := range []string{"../outside", ".git", "escape/secret", "escape"} {
		check(t, source.Mkdir(name) != nil && source.Delete(name, true) != nil && source.Rename("folder/keep.txt", name, true) != nil, "unsafe explorer op", name)
	}
	must(t, os.Mkdir(filepath.Join(checkout, "folder", ".git"), 0700))
	check(t, errors.Is(source.Delete("folder", true), ErrPath), "recursive delete allowed protected descendant")
	c1, e1 := os.ReadFile(filepath.Join(checkout, "folder", "keep.txt"))
	c2, _ := os.ReadFile(filepath.Join(outside, "secret"))
	check(t, e1 == nil && string(c1) == "keep" && string(c2) == "outside", "rejected deletion modified source/outside")
	source.Close()
	check(t, errors.Is(source.Mkdir("closed"), os.ErrClosed), "closed source admitted mkdir")
}

func TestSourceBoundsAndClose(t *testing.T) {
	source, checkout := testSource(t)
	oversize := bytes.Repeat([]byte("x"), MaxFileBytes+1)
	_, err := source.Write("large", oversize, "")
	check(t, errors.Is(err, ErrTooLarge), "oversize write", err)
	must(t, os.WriteFile(filepath.Join(checkout, "large"), oversize, 0600))
	_, err = source.Read("large")
	check(t, errors.Is(err, ErrTooLarge), "oversize read", err)
	must(t, source.Close())
	_, err = source.Read("large")
	check(t, errors.Is(err, os.ErrClosed), "closed source read", err)
}

func TestSourceSaveRecoversIdenticalLostAcknowledgement(t *testing.T) {
	source, _ := testSource(t)
	created, err := source.Write("app.ts", []byte("original"), "")
	must(t, err)
	rep, err := source.Write("app.ts", []byte("original"), "")
	check(t, err == nil && rep.Version == created.Version && rep.Mtime == created.Mtime, "create replay rewrote source")
	saved, err := source.Write("app.ts", []byte("edited"), created.Version)
	must(t, err)
	rep, err = source.Write("app.ts", []byte("edited"), created.Version)
	check(t, err == nil && rep.Version == saved.Version && rep.Mtime == saved.Mtime, "save replay rewrote source")
}

func TestIndependentSourceServiceScopeAndWrites(t *testing.T) {
	svc, srv, access := testService(t)
	resp := serviceRequest(t, srv, access, "write", map[string]any{"path": "app.ts", "content": []byte("original"), "version": ""})
	check(t, resp.StatusCode == http.StatusOK, "create source", resp.StatusCode)
	var created File
	must(t, json.NewDecoder(resp.Body).Decode(&created))
	check(t, created.Version != "" && string(created.Content) == "original", "create ack mismatch")
	check(t, serviceRequest(t, srv, access, "read", map[string]string{"path": "app.ts"}).StatusCode == http.StatusOK, "read failed")
	for _, alt := range []Access{
		{WorkspaceID: "workspace-b", ServiceID: access.ServiceID, Token: access.Token},
		{WorkspaceID: access.WorkspaceID, ServiceID: "source-b", Token: access.Token},
		{WorkspaceID: access.WorkspaceID, ServiceID: access.ServiceID, Token: "wrong"},
	} {
		r := serviceRequest(t, srv, alt, "read", map[string]string{"path": "app.ts"})
		body, _ := io.ReadAll(r.Body)
		check(t, r.StatusCode != http.StatusOK && !bytes.Contains(body, []byte(access.Token)) && !bytes.Contains(body, []byte("original")), "scope denial leaked or succeeded")
	}
	check(t, serviceRequest(t, srv, access, "write", map[string]any{"path": "app.ts", "content": []byte("stale"), "version": ""}).StatusCode == http.StatusConflict, "blind overwrite")
	check(t, serviceRequest(t, srv, access, "write", map[string]any{"path": "app.ts", "content": []byte("edited"), "version": created.Version}).StatusCode == http.StatusOK, "observed-version save")
	svc.Revoke()
	check(t, serviceRequest(t, srv, access, "read", map[string]string{"path": "app.ts"}).StatusCode == http.StatusForbidden, "revoked service admitted read")
}

func TestIndependentSourceServiceRevokesWatch(t *testing.T) {
	svc, srv, access := testService(t)
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL+"/v1/workspaces/"+access.WorkspaceID+"/events", nil)
	must(t, err)
	req.Header.Set("Authorization", "Bearer "+access.Token)
	req.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
	req.Header.Set("X-Kabiro-Source-Epoch", "7")
	resp, err := srv.Client().Do(req)
	check(t, err == nil && resp.StatusCode == http.StatusOK, "open events", err)
	defer resp.Body.Close()
	svc.Revoke()
	done := make(chan error, 1)
	go func() { _, err := io.ReadAll(resp.Body); done <- err }()
	select {
	case err := <-done:
		must(t, err)
	case <-time.After(time.Second):
		t.Fatal("revocation left event stream open")
	}
}

func TestIndependentSourceServiceRejectsUnknownCommands(t *testing.T) {
	_, srv, access := testService(t)
	for _, op := range []string{"shell", "exec", "tunnel", "write"} {
		checkf(t, serviceRequest(t, srv, access, op, map[string]any{"path": "app.ts", "command": "node -v"}).StatusCode != http.StatusOK, "accepted %s", op)
	}
}

func TestIndependentSourceExplorerOperations(t *testing.T) {
	svc, srv, access := testService(t)
	call := func(op string, body map[string]any, status int) {
		t.Helper()
		got := serviceRequest(t, srv, access, op, body).StatusCode
		checkf(t, got == status, "%s returned %d, want %d", op, got, status)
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
	svc.Revoke()
	call("mkdir", map[string]any{"path": "revoked"}, 403)
}

func TestSourceWatchesHumanAndRuntimeWritesWithoutCompute(t *testing.T) {
	source, checkout := testSource(t)
	must(t, os.Mkdir(filepath.Join(checkout, "src"), 0755))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := source.Watch(ctx)
	must(t, err)
	_, err = source.Write("src/human.ts", []byte("human"), "")
	must(t, err)
	awaitChange(t, stream, "src/human.ts")
	must(t, os.WriteFile(filepath.Join(checkout, "src", "human.ts"), []byte("runtime edit"), 0644))
	awaitChange(t, stream, "src/human.ts")
	must(t, os.Mkdir(filepath.Join(checkout, "new"), 0755))
	awaitChange(t, stream, "new")
	must(t, os.WriteFile(filepath.Join(checkout, "new", "nested.ts"), []byte("runtime"), 0644))
	awaitChange(t, stream, "new/nested.ts")
	cancel()
	awaitStreamClosed(t, stream, "cancellation retained watch")
}

func TestSourceWatchCloseAndBoundedOverflow(t *testing.T) {
	source, checkout := testSource(t)
	stream, err := source.Watch(context.Background())
	must(t, err)
	for i := range 256 {
		must(t, os.WriteFile(filepath.Join(checkout, "burst"), []byte{byte(i)}, 0644))
	}
	must(t, source.Close())
	awaitStreamClosed(t, stream, "Close blocked on slow watch reader")
}

func TestSourceWatchSlowReaderGetsResync(t *testing.T) {
	w := &sourceWatch{changes: make(chan Change, watchQueue)}
	for range watchQueue + 1 {
		w.emit(Change{Path: "app.ts", Kind: "updated"})
	}
	check(t, len(w.changes) == 1 && (<-w.changes).Kind == "resync", "slow reader backlog or missing resync")
}

func TestSourceWatchUnreadableSubtreeKeepsAccessibleFilesLive(t *testing.T) {
	if os.Geteuid() == 0 {
		dir, err := os.MkdirTemp("", "kabiro-source-watch-unprivileged-")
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
		checkf(t, err == nil, "unprivileged watch failed: %v\n%s", err, out)
		return
	}
	source, checkout := testSource(t)
	must(t, os.Mkdir(filepath.Join(checkout, "src"), 0755))
	priv := filepath.Join(checkout, "private")
	must(t, os.Mkdir(priv, 0000))
	t.Cleanup(func() { _ = os.Chmod(priv, 0700) })
	_, err := source.List("private")
	check(t, errors.Is(err, syscall.EACCES), "unreadable source not enforced", err)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := source.Watch(ctx)
	must(t, err)
	another := filepath.Join(checkout, "another-private")
	must(t, os.Mkdir(another, 0000))
	t.Cleanup(func() { _ = os.Chmod(another, 0700) })
	awaitChange(t, stream, "another-private")
	_, err = source.Write("src/after.ts", []byte("readable source"), "")
	must(t, err)
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for {
		select {
		case c, open := <-stream:
			check(t, open, "watch ended after unreadable child")
			if c.Path != "src/after.ts" {
				continue
			}
			info, sErr := os.Stat(priv)
			_, lErr := source.List("private")
			check(t, sErr == nil && info.Mode().Perm() == 0 && errors.Is(lErr, syscall.EACCES), "private dir access widened")
			must(t, os.Chmod(checkout, 0000))
			t.Cleanup(func() { _ = os.Chmod(checkout, 0700) })
			_, wErr := source.Watch(ctx)
			check(t, errors.Is(wErr, syscall.EACCES), "unreadable root watchable", wErr)
			return
		case <-timer.C:
			t.Fatal("readable source changes lost")
		}
	}
}

func TestSourceSearchCanonicalFilesAndUnicode(t *testing.T) {
	source, checkout := testSource(t)
	must(t, os.Mkdir(filepath.Join(checkout, "src"), 0755))
	must(t, os.WriteFile(filepath.Join(checkout, "src", "app.ts"), []byte("hello\n😀 café TODO\ntodos TODO\n"), 0644))
	res, err := source.Search(context.Background(), Search{Query: "todo", WholeWord: true, Include: []string{"**/*.ts"}})
	check(t, err == nil && len(res.Results) == 1 && len(res.Results[0].Matches) == 2, "search mismatch", res, err)
	m := res.Results[0].Matches[0]
	checkf(t, m.Line == 2 && m.Character == 8 && m.Length == 4 && m.LineText == "😀 café TODO", "Unicode match: %#v", m)
	res, err = source.Search(context.Background(), Search{Query: "T.DO", Regex: true, MatchCase: true, Exclude: []string{"src/**"}})
	check(t, err == nil && len(res.Results) == 0, "excluded search mismatch")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = source.Search(ctx, Search{Query: "TODO"})
	check(t, err != nil, "cancelled search continued")
}

func TestSourceSearchCannotReadProtectedLinks(t *testing.T) {
	source, checkout := testSource(t)
	outside := t.TempDir()
	must(t, os.WriteFile(filepath.Join(outside, "secret.ts"), []byte("PRIVATE_SEARCH_MATCH"), 0600))
	must(t, os.Symlink(outside, filepath.Join(checkout, "linked")))
	must(t, os.Link(filepath.Join(outside, "secret.ts"), filepath.Join(checkout, "hardlink.ts")))
	must(t, os.Mkdir(filepath.Join(checkout, ".git"), 0700))
	must(t, os.WriteFile(filepath.Join(checkout, ".git", "config"), []byte("PRIVATE_SEARCH_MATCH"), 0600))
	res, err := source.Search(context.Background(), Search{Query: "PRIVATE_SEARCH_MATCH", Include: []string{"**"}})
	check(t, err == nil && len(res.Results) == 0, "search read protected source", res, err)
}

func TestSourceSearchLiteralFastPathAndDeterministicOrder(t *testing.T) {
	source, checkout := testSource(t)
	for _, dir := range []string{"a", "b", "b/nested"} {
		must(t, os.MkdirAll(filepath.Join(checkout, dir), 0755))
	}
	files := map[string][]byte{
		"z.ts":            []byte("alpha Needle alpha\n"),
		"a/one.ts":        []byte("Needle first\nneedle lower\n"),
		"a/two.ts":        []byte("no match here\n"),
		"b/file.ts":       []byte("NeedleX Needle\n"),
		"b/nested/end.ts": []byte("café Needle\n"),
		"b/binary.ts":     {'N', 'e', 'e', 'd', 'l', 'e', 0x00, 'x'},
	}
	for rel, content := range files {
		must(t, os.WriteFile(filepath.Join(checkout, rel), content, 0644))
	}
	res, err := source.Search(context.Background(), Search{Query: "Needle", MatchCase: true, WholeWord: true})
	must(t, err)
	wantPaths := []string{"a/one.ts", "b/file.ts", "b/nested/end.ts", "z.ts"}
	checkf(t, !res.Truncated && len(res.Results) == len(wantPaths), "unexpected results: %#v", res)
	for i, want := range wantPaths {
		checkf(t, res.Results[i].Path == want && len(res.Results[i].Matches) == 1, "index %d: got %#v want %s", i, res.Results[i], want)
	}
	checkf(t, res.Results[2].Matches[0].Character == 6 && res.Results[2].Matches[0].Length == 6, "unicode char offset: %#v", res.Results[2].Matches[0])
	limited, err := source.Search(context.Background(), Search{Query: "Needle", MatchCase: true, WholeWord: true, MaxResults: 2})
	must(t, err)
	checkf(t, limited.Truncated && len(limited.Results) == 2 && limited.Results[0].Path == "a/one.ts" && limited.Results[1].Path == "b/file.ts", "limited mismatch: %#v", limited)
}

func TestSourceWatchIncrementalDirAddAndDeleteAvoidsResync(t *testing.T) {
	source, checkout := testSource(t)
	must(t, os.Mkdir(filepath.Join(checkout, "keep"), 0755))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := source.Watch(ctx)
	must(t, err)
	awaitNoResync := func(target string) {
		t.Helper()
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		for {
			select {
			case c, open := <-stream:
				check(t, open, "watch ended early")
				checkf(t, c.Kind != "resync", "unexpected resync while waiting for %s", target)
				if c.Path == target {
					return
				}
			case <-timer.C:
				t.Fatalf("did not observe %q", target)
			}
		}
	}
	must(t, os.Mkdir(filepath.Join(checkout, "added"), 0755))
	awaitNoResync("added")
	must(t, os.WriteFile(filepath.Join(checkout, "added", "child.ts"), []byte("ok"), 0644))
	awaitNoResync("added/child.ts")
	must(t, os.Remove(filepath.Join(checkout, "added", "child.ts")))
	awaitNoResync("added/child.ts")
	must(t, os.Remove(filepath.Join(checkout, "added")))
	awaitNoResync("added")
	must(t, os.WriteFile(filepath.Join(checkout, "keep", "live.ts"), []byte("ok"), 0644))
	awaitNoResync("keep/live.ts")
}

func TestSourceNestedListAndRecursiveDeleteTree(t *testing.T) {
	source, _ := testSource(t)
	for _, dir := range []string{"tree", "tree/a", "tree/b", "tree/b/deep"} {
		must(t, source.Mkdir(dir))
	}
	for _, file := range []string{"tree/root.txt", "tree/a/1.txt", "tree/a/2.txt", "tree/b/deep/3.txt"} {
		_, err := source.Write(file, []byte(file), "")
		must(t, err)
	}
	entries, err := source.List("tree/a")
	must(t, err)
	checkf(t, len(entries) == 2, "nested list count=%d", len(entries))
	must(t, source.Delete("tree", true))
	_, err = source.Stat("tree")
	check(t, errors.Is(err, unix.ENOENT), "tree still exists", err)
}
