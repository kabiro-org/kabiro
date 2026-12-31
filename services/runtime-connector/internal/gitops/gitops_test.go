package gitops

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func ownedTempDir(t *testing.T, prefix string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", prefix)
	testutil.Must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func commitGit(t *testing.T, ws string, args ...string) string {
	t.Helper()
	out, err := GitOutput(context.Background(), ws, args...)
	testutil.Must(t, err)
	return out
}

func commitFile(t *testing.T, ws, name, text string) {
	t.Helper()
	p := filepath.Join(ws, name)
	testutil.Must(t, os.WriteFile(p, []byte(text), 0600))
}

func commitChange(t *testing.T, ws, name, text, msg string) string {
	t.Helper()
	commitFile(t, ws, name, text)
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "-c", "commit.gpgsign=false", "commit", "-m", msg)
	return commitGit(t, ws, "rev-parse", "HEAD")
}

func commitRepository(t *testing.T) (string, protocol.Message) {
	t.Helper()
	ws := ownedTempDir(t, "kabiro-git-")
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "F"}, {"config", "user.email", "f@k.local"}, {"config", "commit.gpgsign", "false"}} {
		commitGit(t, ws, args...)
	}
	head := commitChange(t, ws, "app.txt", "base\n", "Base")
	return ws, protocol.Message{OperationID: "11111111-1111-4111-8111-111111111111", ExpectedSHA: head, CommitMessage: "Impl", AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost", Branch: "kabiro/change"}
}

func TestParentGitRejectsInvalidIntent(t *testing.T) {
	base := protocol.Message{OperationID: "11111111-1111-4111-8111-111111111111", ExpectedSHA: strings.Repeat("a", 40), CommitSHA: strings.Repeat("b", 40), Branch: "main", CommitMessage: "message", AuthorName: "Author", AuthorEmail: "author@example.com"}
	for _, tc := range []struct {
		name    string
		prepare bool
		change  func(*protocol.Message)
	}{
		{"branch-option", false, func(m *protocol.Message) { m.Branch = "--all" }},
		{"branch-refspec", false, func(m *protocol.Message) { m.Branch = "main:other" }},
		{"push-expected", false, func(m *protocol.Message) { m.ExpectedSHA = "--all" }},
		{"push-commit", false, func(m *protocol.Message) { m.CommitSHA = "HEAD" }},
		{"prepare-expected", true, func(m *protocol.Message) { m.ExpectedSHA = "HEAD" }},
		{"operation", true, func(m *protocol.Message) { m.OperationID = "not-a-uuid" }},
		{"author-name", true, func(m *protocol.Message) { m.AuthorName = "Author\nInjected" }},
		{"author-email", true, func(m *protocol.Message) { m.AuthorEmail = "author@example.com\rInjected" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			msg := base
			tc.change(&msg)
			var err error
			if tc.prepare {
				_, err = PrepareCommit(t.Context(), t.TempDir(), msg)
			} else {
				_, err = PushCommit(t.Context(), t.TempDir(), msg)
			}
			if err == nil || !strings.Contains(err.Error(), "incomplete") {
				t.Fatalf("intent reached Git: %v", err)
			}
		})
	}
}

func integrationFixture(t *testing.T, conflict bool) (string, protocol.Message) {
	t.Helper()
	ws, msg := commitRepository(t)
	commitGit(t, ws, "checkout", "-b", msg.Branch)
	msg.ExpectedSHA = commitChange(t, ws, "app.txt", "B\n", "B")
	commitGit(t, ws, "checkout", "main")
	name := "other.txt"
	if conflict {
		name = "app.txt"
	}
	msg.MergeParentSHA = commitChange(t, ws, name, "A\n", "A")
	remote := ownedTempDir(t, "kabiro-int-")
	commitGit(t, remote, "init", "--bare")
	commitGit(t, ws, "push", remote, msg.MergeParentSHA+":refs/heads/main")
	msg.RepositoryURL, msg.Action = "file://"+remote, "git-prepare-integration"
	commitGit(t, ws, "checkout", msg.Branch)
	return ws, msg
}

func callPersonalGit(t *testing.T, ws string, in personalGitRequest) (string, error) {
	t.Helper()
	data, _ := json.Marshal(in)
	return PersonalGit(context.Background(), protocol.Assignment{WorkspaceFolder: ws}, protocol.Message{OperationID: "11111111-1111-4111-8111-111111111111", Data: string(data)})
}

func mustPersonalStatus(t *testing.T, ws string, in personalGitRequest) (st personalGitStatus) {
	t.Helper()
	raw, err := callPersonalGit(t, ws, in)
	testutil.Must(t, err)
	testutil.Must(t, json.Unmarshal([]byte(raw), &st))
	return st
}

func TestPersonalGitNumstat(t *testing.T) {
	for _, initial := range []bool{false, true} {
		t.Run(fmt.Sprintf("initial=%v", initial), func(t *testing.T) {
			var ws string
			if initial {
				ws = ownedTempDir(t, "kabiro-numstat-")
				commitGit(t, ws, "init", "--initial-branch=main")
				commitFile(t, ws, "app.txt", "base\n")
			} else {
				ws, _ = commitRepository(t)
			}
			commitFile(t, ws, "app.txt", "staged\nextra\n")
			commitGit(t, ws, "add", "app.txt")
			commitFile(t, ws, "app.txt", "staged\nextra\nunstaged\n")
			commitFile(t, ws, "binary.bin", "\x00binary")
			commitGit(t, ws, "add", "binary.bin")
			status, err := ReadPorcelainStatus(context.Background(), ws)
			testutil.Must(t, err)
			for _, file := range status.Files {
				if file.Path == "app.txt" {
					wantDeleted := 1
					if initial {
						wantDeleted = 0
					}
					testutil.Check(t, file.Additions == 3 && file.Deletions == wantDeleted, file)
				} else {
					testutil.Check(t, file.Additions == 0 && file.Deletions == 0, file)
				}
			}
			testutil.Check(t, len(status.Files) == 2, status)
		})
	}
	files := []PersonalGitFile{{Path: "new\tname.txt"}, {Path: "binary.bin"}}
	mergePersonalGitNumstat(files, "2\t1\t\x00old.txt\x00new\tname.txt\x00-\t-\tbinary.bin\x00invalid\x00-1\t2\tnew\tname.txt\x00")
	testutil.Check(t, files[0].Additions == 2 && files[0].Deletions == 1 && files[1].Additions == 0, files)
}

func TestPersonalAndParentGitSecurityLifecycleAndIntegration(t *testing.T) {
	ws, base := commitRepository(t)
	initial := base.ExpectedSHA
	commitFile(t, ws, "app.txt", "human\n")
	commitFile(t, ws, "new.txt", "new\n")
	st := mustPersonalStatus(t, ws, personalGitRequest{Action: "status", Branch: "main"})
	diff, eD := callPersonalGit(t, ws, personalGitRequest{Action: "diff", Branch: "main", Path: "app.txt"})
	show, eS := callPersonalGit(t, ws, personalGitRequest{Action: "show", Branch: "main", Path: "app.txt", Ref: "HEAD"})
	testutil.Check(t, st.Head == initial && len(st.Files) == 2 && eD == nil && strings.Contains(diff, "human") && eS == nil && strings.Contains(show, "base"), st)
	for _, bad := range []personalGitRequest{{Action: "diff", Branch: "main", Path: "../out"}, {Action: "diff", Branch: "main", Path: ".git/config"}, {Action: "push", Branch: "main", ExpectedHead: initial}} {
		_, err := callPersonalGit(t, ws, bad)
		testutil.Check(t, err != nil, bad)
	}
	testutil.Must(t, os.WriteFile(filepath.Join(ws, ".git", "hooks", "pre-commit"), []byte("#!/bin/sh\nexit 1\n"), 0755))
	mustPersonalStatus(t, ws, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"})
	st = mustPersonalStatus(t, ws, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Staged", AuthorName: "D", AuthorEmail: "d@k.invalid"})
	st = mustPersonalStatus(t, ws, personalGitRequest{Action: "discard", Branch: "main", ExpectedHead: st.Head, Path: "new.txt"})
	st = mustPersonalStatus(t, ws, personalGitRequest{Action: "branch-create", Branch: "main", ExpectedHead: st.Head, TargetBranch: "feat/q"})
	testutil.Check(t, st.Branch == "feat/q", st)

	// Verify commit-files reports renames with oldPath AND merge-commit files via -m --first-parent.
	commitGit(t, ws, "mv", "app.txt", "renamed.txt")
	commitGit(t, ws, "-c", "commit.gpgsign=false", "commit", "-m", "Rename")
	renameSha := commitGit(t, ws, "rev-parse", "HEAD")
	renameRaw, err := callPersonalGit(t, ws, personalGitRequest{Action: "commit-files", Branch: "main", Ref: renameSha})
	testutil.Must(t, err)
	testutil.Check(t, strings.Contains(renameRaw, `"path":"renamed.txt"`) && strings.Contains(renameRaw, `"oldPath":"app.txt"`), renameRaw)
	commitGit(t, ws, "checkout", "main")
	commitChange(t, ws, "side.txt", "side\n", "Side")
	commitGit(t, ws, "-c", "commit.gpgsign=false", "merge", "--no-ff", "-m", "Merge feat/q", "feat/q")
	mergeSha := commitGit(t, ws, "rev-parse", "HEAD")
	mergeRaw, err := callPersonalGit(t, ws, personalGitRequest{Action: "commit-files", Branch: "main", Ref: mergeSha})
	testutil.Must(t, err)
	testutil.Check(t, strings.Contains(mergeRaw, `"path":"renamed.txt"`), mergeRaw)

	// Verify commit --amend + stash-push / stash-pop lifecycle.
	st = mustPersonalStatus(t, ws, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: mergeSha, Message: "Amended\n\nMulti-line body", Amend: true, AuthorName: "D", AuthorEmail: "d@k.invalid"})
	testutil.Check(t, st.Head != mergeSha, st)
	commitFile(t, ws, "wip.txt", "wip\n")
	st = mustPersonalStatus(t, ws, personalGitRequest{Action: "stash-push", Branch: "main", ExpectedHead: st.Head})
	testutil.Check(t, len(st.Files) == 0 && st.StashCount == 1, st)
	st = mustPersonalStatus(t, ws, personalGitRequest{Action: "stash-pop", Branch: "main", ExpectedHead: st.Head})
	testutil.Check(t, len(st.Files) == 1 && st.StashCount == 0, st)

	// Scoped HTTP fetch & fast-forward pull.
	ws2, b2 := commitRepository(t)
	sRoot := ownedTempDir(t, "kabiro-http-")
	bare, remote := filepath.Join(sRoot, "repo.git"), filepath.Join(sRoot, "w")
	commitGit(t, ws2, "init", "--bare", bare)
	commitGit(t, bare, "symbolic-ref", "HEAD", "refs/heads/main")
	commitGit(t, ws2, "push", bare, "HEAD:refs/heads/main")
	commitGit(t, ws2, "clone", "--", bare, remote)
	commitGit(t, remote, "config", "user.name", "R")
	commitGit(t, remote, "config", "user.email", "r@k.invalid")
	remoteHead := commitChange(t, remote, "r.txt", "r\n", "R")
	commitGit(t, remote, "push", "origin", "main")
	gitBin, _ := exec.LookPath("git")
	srv := httptest.NewServer(&cgi.Handler{Path: gitBin, Args: []string{"http-backend"}, Env: []string{"GIT_PROJECT_ROOT=" + sRoot, "GIT_HTTP_EXPORT_ALL=1", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=*"}})
	defer srv.Close()
	repoURL := srv.URL + "/repo.git"
	testutil.Check(t, mustPersonalStatus(t, ws2, personalGitRequest{Action: "fetch", Branch: "main", ExpectedHead: b2.ExpectedSHA, Repository: repoURL}).Head == b2.ExpectedSHA &&
		mustPersonalStatus(t, ws2, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: b2.ExpectedSHA, Repository: repoURL}).Head == remoteHead, "fetch/pull")
	cleanSt := mustPersonalStatus(t, ws2, personalGitRequest{Action: "status", Branch: "main", SkipEnrich: true})
	testutil.Check(t, cleanSt.LocalOnlyCommits != nil && *cleanSt.LocalOnlyCommits == 0, "clean localOnlyCommits")
	mustPersonalStatus(t, ws2, personalGitRequest{Action: "branch-create", Branch: "main", TargetBranch: "feat/unpushed", ExpectedHead: cleanSt.Head})
	commitFile(t, ws2, "local-only.txt", "unpushed\n")
	mustPersonalStatus(t, ws2, personalGitRequest{Action: "stage", Branch: "main", Path: "local-only.txt"})
	mustPersonalStatus(t, ws2, personalGitRequest{Action: "commit", Branch: "main", Message: "local branch commit", AuthorName: "Test", AuthorEmail: "test@kabiro.test", ExpectedHead: cleanSt.Head})
	unpushedSt := mustPersonalStatus(t, ws2, personalGitRequest{Action: "status", Branch: "main", SkipEnrich: true})
	testutil.Check(t, unpushedSt.Ahead == 0 && unpushedSt.LocalOnlyCommits != nil && *unpushedSt.LocalOnlyCommits == 1, "unpushed local branch detected")

	t.Setenv("KABIRO_NATIVE_PROJECT", "secret")
	t.Setenv("GIT_DIR", "/evil")
	joined := strings.Join(hardenedGitEnv(), "\n")
	testutil.Check(t, !strings.Contains(joined, "secret") && !strings.Contains(joined, "GIT_DIR=") && ValidGitBranchName("feat/ok_1.0") && !ValidGitBranchName("a..b"), "env/branch")

	pws, pmsg := commitRepository(t)
	premote := ownedTempDir(t, "kabiro-push-")
	commitGit(t, premote, "init", "--bare")
	commitGit(t, pws, "push", premote, "HEAD:refs/heads/"+pmsg.Branch)
	pmsg.RepositoryURL = "file://" + premote
	commitFile(t, pws, "app.txt", "impl\n")
	sha, err := PrepareCommit(context.Background(), pws, pmsg)
	testutil.Must(t, err)
	pmsg.CommitSHA = sha
	pushed, err := PushCommit(context.Background(), pws, pmsg)
	testutil.Check(t, err == nil && pushed == sha, err)

	iws, imsg := integrationFixture(t, false)
	mSHA, err := PrepareCommit(context.Background(), iws, imsg)
	testutil.Must(t, err)
	rec, err := PrepareCommit(context.Background(), iws, imsg)
	cws, cmsg := integrationFixture(t, true)
	_, cErr := PrepareCommit(context.Background(), cws, cmsg)
	badOrd := cmsg
	badOrd.Action, badOrd.MergeParentSHA = "git-prepare-commit", ""
	_, ordErr := PrepareCommit(context.Background(), cws, badOrd)
	testutil.Check(t, err == nil && rec == mSHA && cErr != nil && cErr.Error() == "integration has conflicts" && ordErr != nil, "integration")

	// Hung git cancelled by context.
	hws, hmsg := commitRepository(t)
	commitFile(t, hws, "app.txt", "x\n")
	shimDir := ownedTempDir(t, "kabiro-shim-")
	testutil.Must(t, os.Chmod(shimDir, 0755))
	testutil.Must(t, os.WriteFile(filepath.Join(shimDir, "git"), []byte(fmt.Sprintf("#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = status ] && exec sleep 30; done\nexec %s \"$@\"\n", gitBin)), 0755))
	t.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_, hErr := PrepareCommit(ctx, hws, hmsg)
	testutil.Check(t, hErr != nil, "hung")
}
