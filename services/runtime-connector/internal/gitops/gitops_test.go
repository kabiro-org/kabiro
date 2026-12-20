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
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(dir, 1000, 1000))
	}
	return dir
}

func chownRootTree(t *testing.T, dir string) {
	t.Helper()
	if os.Geteuid() != 0 {
		return
	}
	testutil.Must(t, filepath.WalkDir(dir, func(p string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(p, 0, 0)
	}))
}

func commitGit(t *testing.T, ws string, args ...string) string {
	t.Helper()
	out, err := GitOutput(context.Background(), ws, args...)
	testutil.Must(t, err)
	return out
}

func remoteGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := Run(context.Background(), RunOptions{Workspace: dir}, args...)
	testutil.Must(t, err)
	return out
}

func commitFile(t *testing.T, ws, name, text string) {
	t.Helper()
	p := filepath.Join(ws, name)
	testutil.Must(t, os.WriteFile(p, []byte(text), 0600))
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(p, 1000, 1000))
	}
}

func commitChange(t *testing.T, ws, name, text, message string) string {
	t.Helper()
	commitFile(t, ws, name, text)
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "-c", "commit.gpgsign=false", "commit", "-m", message)
	return commitGit(t, ws, "rev-parse", "HEAD")
}

func commitRepository(t *testing.T) (string, protocol.Message) {
	t.Helper()
	ws := ownedTempDir(t, "kabiro-commit-git-")
	for _, args := range [][]string{
		{"init", "--initial-branch=main"}, {"config", "user.name", "Owned Git fixture"},
		{"config", "user.email", "owned@kabiro.local"}, {"config", "commit.gpgsign", "false"},
	} {
		commitGit(t, ws, args...)
	}
	head := commitChange(t, ws, "app.txt", "base\n", "Owned base")
	return ws, protocol.Message{
		OperationID: "owned-operation", ExpectedSHA: head, CommitMessage: "Owned implementation",
		AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost", Branch: "kabiro/owned-change",
	}
}

func installGitShim(t *testing.T, realGit, origPath, matchArg, action string) {
	t.Helper()
	shimDir := ownedTempDir(t, "kabiro-git-shim-")
	testutil.Must(t, os.Chmod(shimDir, 0755))
	script := fmt.Sprintf("#!/bin/sh\nfor arg in \"$@\"; do [ \"$arg\" = %s ] && %s; done\nexec %s \"$@\"\n", matchArg, action, realGit)
	testutil.Must(t, os.WriteFile(filepath.Join(shimDir, "git"), []byte(script), 0755))
	t.Setenv("PATH", shimDir+string(os.PathListSeparator)+origPath)
}

func integrationFixture(t *testing.T, conflict bool) (string, protocol.Message) {
	t.Helper()
	ws, msg := commitRepository(t)
	commitGit(t, ws, "checkout", "-b", msg.Branch)
	msg.ExpectedSHA = commitChange(t, ws, "app.txt", "ticket B\n", "Ticket B")
	commitGit(t, ws, "checkout", "main")
	name := "other.txt"
	if conflict {
		name = "app.txt"
	}
	msg.MergeParentSHA = commitChange(t, ws, name, "ticket A\n", "Ticket A")
	remote := ownedTempDir(t, "kabiro-integration-remote-")
	commitGit(t, remote, "init", "--bare")
	commitGit(t, ws, "push", remote, msg.MergeParentSHA+":refs/heads/main")
	chownRootTree(t, remote)
	msg.RepositoryURL, msg.Action = "file://"+remote, "git-prepare-integration"
	commitGit(t, ws, "checkout", msg.Branch)
	return ws, msg
}

func personalRepository(t *testing.T) (protocol.Assignment, string) {
	t.Helper()
	ws, msg := commitRepository(t)
	return protocol.Assignment{WorkspaceFolder: ws}, msg.ExpectedSHA
}

func callPersonalGit(t *testing.T, a protocol.Assignment, in personalGitRequest) (string, error) {
	t.Helper()
	data, err := json.Marshal(in)
	testutil.Must(t, err)
	return PersonalGit(context.Background(), a, protocol.Message{OperationID: "11111111-1111-4111-8111-111111111111", Data: string(data)})
}

func mustPersonalStatus(t *testing.T, a protocol.Assignment, in personalGitRequest) personalGitStatus {
	t.Helper()
	raw, err := callPersonalGit(t, a, in)
	testutil.Must(t, err)
	var st personalGitStatus
	testutil.Must(t, json.Unmarshal([]byte(raw), &st))
	return st
}

func TestPersonalGitStatusDiffCommitAndRejections(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "human edit\n")
	commitFile(t, a.WorkspaceFolder, "new.txt", "new human file\n")
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main"})
	testutil.Checkf(t, st.Head == initial && st.Branch == "main" && len(st.Files) == 2, "invalid status: %+v", st)
	for _, p := range []string{"app.txt", "new.txt"} {
		diff, err := callPersonalGit(t, a, personalGitRequest{Action: "diff", Branch: "main", Path: p})
		testutil.Checkf(t, err == nil && strings.Contains(diff, "human"), "diff %s: %s, %v", p, diff, err)
	}
	for _, bad := range []personalGitRequest{
		{Action: "pull", Branch: "main", ExpectedHead: initial},
		{Action: "commit", Branch: "main", ExpectedHead: strings.Repeat("a", 40), Message: "Wrong HEAD"},
		{Action: "diff", Branch: "main", Path: "../outside"},
		{Action: "diff", Branch: "main", Path: ".git/config"},
		{Action: "diff", Branch: "main", Path: "src/../../outside"},
		{Action: "status", Branch: "main; touch /tmp/no"},
		{Action: "push", Branch: "main", ExpectedHead: initial},
	} {
		_, err := callPersonalGit(t, a, bad)
		testutil.Checkf(t, err != nil && commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD") == initial, "unsafe op admitted: %+v", bad)
	}
	_, err := PersonalGit(context.Background(), a, protocol.Message{OperationID: "not-a-uuid", Data: `{"action":"status","branch":"main"}`})
	testutil.Check(t, err != nil, "invalid operation identity admitted")

	testutil.Must(t, os.WriteFile(filepath.Join(a.WorkspaceFolder, ".git", "hooks", "pre-commit"), []byte("#!/bin/sh\nexit 1\n"), 0755))
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Saved personal work", AuthorName: "Personal Developer", AuthorEmail: "developer@kabiro.invalid"})
	testutil.Checkf(t, st.Head != initial && len(st.Files) == 0 && strings.Contains(commitGit(t, a.WorkspaceFolder, "show", "-s", "--format=%B", "HEAD"), "Kabiro-Operation: 11111111-1111-4111-8111-111111111111") && commitGit(t, a.WorkspaceFolder, "rev-list", "--count", "HEAD") == "2", "commit mismatch: %+v", st)

	commitGit(t, a.WorkspaceFolder, "checkout", "--detach", st.Head)
	_, err = callPersonalGit(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: st.Head, Message: "Detached"})
	testutil.Check(t, err != nil, "detached mutation admitted")
}

func TestPersonalGitFetchAndPullUseScopedHTTPWithoutOverwritingLocalCommits(t *testing.T) {
	a, initial := personalRepository(t)
	serverRoot := ownedTempDir(t, "kabiro-personal-http-")
	bare, remote := filepath.Join(serverRoot, "repository.git"), filepath.Join(serverRoot, "writer")
	commitGit(t, a.WorkspaceFolder, "init", "--bare", bare)
	commitGit(t, bare, "symbolic-ref", "HEAD", "refs/heads/main")
	commitGit(t, a.WorkspaceFolder, "push", bare, "HEAD:refs/heads/main")
	commitGit(t, a.WorkspaceFolder, "clone", "--", bare, remote)
	commitGit(t, remote, "config", "user.name", "Remote fixture")
	commitGit(t, remote, "config", "user.email", "remote@kabiro.invalid")
	remoteHead := commitChange(t, remote, "remote.txt", "remote work\n", "Remote work")
	commitGit(t, remote, "push", "origin", "main")
	gitBin, err := exec.LookPath("git")
	testutil.Must(t, err)
	srv := httptest.NewServer(&cgi.Handler{
		Path: gitBin, Args: []string{"http-backend"},
		Env: []string{"GIT_PROJECT_ROOT=" + serverRoot, "GIT_HTTP_EXPORT_ALL=1", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=*"},
	})
	defer srv.Close()
	repoURL := srv.URL + "/repository.git"
	testutil.Check(t, mustPersonalStatus(t, a, personalGitRequest{Action: "fetch", Branch: "main", ExpectedHead: initial, Repository: repoURL}).Head == initial, "fetch changed checkout")
	testutil.Must(t, filepath.WalkDir(filepath.Join(a.WorkspaceFolder, ".git"), func(p string, e os.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		if b, e := os.ReadFile(p); e == nil && strings.Contains(string(b), repoURL) {
			t.Errorf("scoped fetch URL leaked: %s", p)
		}
		return nil
	}))
	testutil.Check(t, mustPersonalStatus(t, a, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: initial, Repository: repoURL}).Head == remoteHead, "pull did not ff")
	commitFile(t, a.WorkspaceFolder, "app.txt", "personal commit\n")
	mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: remoteHead, Message: "Personal commit", AuthorName: "Developer", AuthorEmail: "developer@kabiro.invalid"})
	localHead := commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD")
	commitChange(t, remote, "remote.txt", "more remote work\n", "More remote work")
	commitGit(t, remote, "push", "origin", "main")
	_, err = callPersonalGit(t, a, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: localHead, Repository: repoURL})
	testutil.Checkf(t, err != nil && strings.Contains(err.Error(), "Cannot fast-forward") && commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD") == localHead, "diverged pull: %v", err)
}

func TestPersonalGitStageUnstageDiscardShowBranchesStashAndBatches(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "modified\n")
	commitFile(t, a.WorkspaceFolder, "extra.txt", "untracked\n")
	rawShow, err := callPersonalGit(t, a, personalGitRequest{Action: "show", Branch: "main", Path: "app.txt", Ref: "HEAD"})
	testutil.Checkf(t, err == nil && strings.Contains(rawShow, "base"), "show HEAD: %s %v", rawShow, err)
	testutil.Check(t, len(mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"}).Files) == 2, "stage")
	mustPersonalStatus(t, a, personalGitRequest{Action: "unstage", Branch: "main", Path: "app.txt"})
	mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"})
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Staged only", AuthorName: "Developer", AuthorEmail: "dev@kabiro.invalid"})
	testutil.Checkf(t, len(st.Files) == 1 && st.Files[0].Path == "extra.txt", "expected extra.txt untracked: %+v", st)
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "discard", Branch: "main", ExpectedHead: st.Head, Path: "extra.txt"})
	base := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main", BaseSha: initial})
	testutil.Check(t, len(st.Files) == 0 && len(base.BaseFiles) == 1 && base.BaseFiles[0].Path == "app.txt", "discard/baseFiles")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "branch-create", Branch: "main", ExpectedHead: st.Head, TargetBranch: "feat/quick"})
	commitFile(t, a.WorkspaceFolder, "app.txt", "wip\n")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "stash-push", Branch: "main", ExpectedHead: st.Head, Message: "Quick WIP"})
	testutil.Check(t, st.Branch == "feat/quick" && len(st.Files) == 0 && len(st.Stashes) == 1, "branch/stash-push")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "stash-pop", Branch: "main", ExpectedHead: st.Head})
	testutil.Check(t, len(st.Files) == 1 && len(st.Stashes) == 0, "stash-pop")

	// Batched stage/unstage/discard with SkipEnrich and invalid path rejection.
	commitFile(t, a.WorkspaceFolder, "u1.txt", "one\n")
	commitFile(t, a.WorkspaceFolder, "u2.txt", "two\n")
	head := st.Head
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Paths: []string{"app.txt", "u1.txt"}, SkipEnrich: true})
	staged := 0
	for _, f := range st.Files {
		if f.Status[0] != ' ' && f.Status[0] != '?' {
			staged++
		}
	}
	testutil.Checkf(t, st.Head == head && len(st.Branches) == 0 && len(st.Commits) == 0 && len(st.Stashes) == 0 && staged == 2, "batch stage: %+v", st)
	_, err = callPersonalGit(t, a, personalGitRequest{Action: "discard", Branch: "main", ExpectedHead: head, Paths: []string{"app.txt", "../escape"}})
	testutil.Check(t, err != nil, "invalid batch path admitted")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "unstage", Branch: "main", Paths: []string{"app.txt", "u1.txt"}, SkipEnrich: true})
	testutil.Check(t, !hasStagedChanges(st.Files), "batch unstage")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "discard", Branch: "main", ExpectedHead: head, Paths: []string{"app.txt", "u1.txt", "u2.txt"}, SkipEnrich: true})
	testutil.Checkf(t, len(st.Files) == 0 && len(st.Branches) == 0 && len(st.Commits) == 0, "batch discard: %+v", st)
}

func TestParentGitSecurityHooksCancellationAndPorcelain(t *testing.T) {
	for k, v := range map[string]string{"KABIRO_CONNECTOR_TOKEN": "must-not-leak", "KABIRO_SECRET_GRANT": "must-not-leak", "GIT_DIR": "/attacker", "GIT_SSH_COMMAND": "touch /tmp/pwned", "LANG": "C"} {
		t.Setenv(k, v)
	}
	joined := strings.Join(hardenedGitEnv(false), "\n")
	for _, f := range []string{"must-not-leak", "GIT_DIR=", "GIT_SSH_COMMAND"} {
		testutil.Check(t, !strings.Contains(joined, f), f)
	}
	for _, req := range []string{"GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ALLOW_PROTOCOL=file:http:https", "LANG=C"} {
		testutil.Check(t, strings.Contains(joined, req), req)
	}
	cred, cleanup, err := commitGitEnvironment(protocol.Message{Username: "user", Password: "secret"})
	testutil.Must(t, err)
	defer cleanup()
	j := strings.Join(cred, "\n")
	testutil.Check(t, !strings.Contains(j, "must-not-leak") && strings.Contains(j, "GIT_ASKPASS=") && strings.Contains(j, "GIT_TERMINAL_PROMPT=0"), "cred env")

	// Repository hooks & fsmonitor ignored.
	ws, msg := commitRepository(t)
	marker, script := filepath.Join(t.TempDir(), "executed"), ""
	script = "#!/bin/sh\necho ran >> " + marker + "\nexit 0\n"
	hooks := filepath.Join(ws, ".git", "hooks")
	for _, name := range []string{"pre-commit", "commit-msg", "post-commit", "reference-transaction"} {
		testutil.Must(t, os.WriteFile(filepath.Join(hooks, name), []byte(script), 0700))
	}
	fsmon := filepath.Join(t.TempDir(), "fsmonitor")
	testutil.Must(t, os.WriteFile(fsmon, []byte(script), 0700))
	for _, args := range [][]string{{"config", "core.fsmonitor", fsmon}, {"config", "core.hooksPath", hooks}} {
		commitGit(t, ws, args...)
	}
	commitFile(t, ws, "app.txt", "implementation\n")
	_, err = PrepareCommit(context.Background(), ws, msg)
	testutil.Must(t, err)
	_, err = os.Stat(marker)
	testutil.Check(t, os.IsNotExist(err), "repo hook ran")

	// Non-admitted repository URLs rejected.
	for _, dest := range []string{"--upload-pack=touch /tmp/pwned", "ext::sh -c touch% /tmp/pwned", "ssh://attacker.example/repository.git", "/local/path/repository", "https://user:secret@forge.example/repository.git"} {
		iws, imsg := integrationFixture(t, false)
		imsg.RepositoryURL = dest
		_, e1 := PrepareCommit(context.Background(), iws, imsg)
		imsg.Action, imsg.CommitSHA = "git-push", commitGit(t, iws, "rev-parse", "HEAD")
		_, e2 := PushCommit(context.Background(), iws, imsg)
		testutil.Checkf(t, e1 != nil && strings.Contains(e1.Error(), "admitted repository URL") && e2 != nil && strings.Contains(e2.Error(), "admitted repository URL"), "accepted %q", dest)
	}

	// Branch validation & porcelain v2 edge cases.
	for _, b := range []string{"main", "feat/quick-fix_1.0"} {
		testutil.Check(t, ValidGitBranchName(b), b)
	}
	for _, b := range []string{"", "-flag", "@{-1}", "@", "a..b", "a//b", "/leading", "trailing/", "trailing.", "dir/.hidden", "dir/ref.lock", "bad space", "bad~1", "bad^1", "bad:ref", "bad?ref", "bad*ref", "bad[ref", "bad\\ref"} {
		testutil.Check(t, !ValidGitBranchName(b), b)
	}
	unborn := ownedTempDir(t, "kabiro-unborn-git-")
	commitGit(t, unborn, "init", "--initial-branch=main")
	_, err = readPersonalGitStatus(context.Background(), unborn)
	testutil.Check(t, err != nil, "unborn HEAD accepted")
	a, initial := personalRepository(t)
	commitGit(t, a.WorkspaceFolder, "mv", "app.txt", "renamed.txt")
	commitFile(t, a.WorkspaceFolder, "untracked file.txt", "spaces in path\n")
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main"})
	var sawRename, sawUntracked bool
	for _, f := range st.Files {
		sawRename = sawRename || (f.Path == "renamed.txt" && f.Status == "R ")
		sawUntracked = sawUntracked || (f.Path == "untracked file.txt" && f.Status == "??")
	}
	stagedDiff, dErr := callPersonalGit(t, a, personalGitRequest{Action: "diff", Branch: "main", Scope: "staged", Path: "renamed.txt"})
	commitGit(t, a.WorkspaceFolder, "checkout", "--detach", initial)
	detached, detErr := readPersonalGitStatus(context.Background(), a.WorkspaceFolder)
	testutil.Check(t, st.Head == initial && sawRename && sawUntracked && dErr == nil && strings.Contains(stagedDiff, "renamed.txt") && detErr == nil && detached.Head == initial && detached.Branch == "", "porcelain v2")

	// Context cancellation stops hung git.
	cws, cmsg := commitRepository(t)
	commitFile(t, cws, "app.txt", "implementation\n")
	realGit, err := exec.LookPath("git")
	testutil.Must(t, err)
	installGitShim(t, realGit, os.Getenv("PATH"), "status", "exec sleep 30")
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err = PrepareCommit(ctx, cws, cmsg)
	testutil.Check(t, err != nil && time.Since(started) <= 5*time.Second, "hung git")
}

func TestPrepareCommitPushRecoveryAndIntegration(t *testing.T) {
	t.Run("rejects-false-identity", func(t *testing.T) {
		for _, v := range []string{"prefix", "body", "parent", "title", "missing-id"} {
			ws, msg := commitRepository(t)
			if v == "parent" {
				commitChange(t, ws, "intervening.txt", "another commit\n", "Intervening manual commit")
			}
			body := msg.CommitMessage + "\n\nKabiro-Operation: " + msg.OperationID
			switch v {
			case "prefix":
				body += "-different"
			case "body":
				body = msg.CommitMessage + "\n\nQuoted Kabiro-Operation: " + msg.OperationID
			case "title":
				body = "Another implementation\n\nKabiro-Operation: " + msg.OperationID
			}
			head := commitChange(t, ws, "app.txt", "implementation\n", body)
			if v == "missing-id" {
				msg.OperationID = ""
			}
			commitFile(t, ws, "manual.txt", "preserve me\n")
			_, err := PrepareCommit(context.Background(), ws, msg)
			testutil.Check(t, err != nil && commitGit(t, ws, "rev-parse", "HEAD") == head && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", v)
		}
	})

	t.Run("push-recovery-and-happy-path", func(t *testing.T) {
		ws, msg := commitRepository(t)
		remote := ownedTempDir(t, "kabiro-commit-remote-")
		commitGit(t, remote, "init", "--bare")
		commitGit(t, ws, "remote", "add", "origin", remote)
		commitGit(t, ws, "push", "origin", "HEAD:refs/heads/"+msg.Branch)
		commitGit(t, ws, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "expired-source"))
		chownRootTree(t, remote)
		msg.RepositoryURL = "file://" + remote
		commitFile(t, ws, "app.txt", "implementation\n")
		sha, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Must(t, err)
		msg.CommitSHA = sha
		realGit, err := exec.LookPath("git")
		testutil.Must(t, err)
		origPath := os.Getenv("PATH")
		installGitShim(t, realGit, origPath, "ls-remote", "exit 99")
		first, err := PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && first == sha && commitGit(t, ws, "remote", "get-url", "origin") != remote && remoteGit(t, remote, "rev-parse", "refs/heads/"+msg.Branch) == sha, "happy push: %q %v", first, err)

		commitFile(t, ws, "manual.txt", "preserve after push\n")
		installGitShim(t, realGit, origPath, "push", "exit 73")
		second, err := PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && second == sha && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "push recovery: %q %v", second, err)
		remoteGit(t, remote, "update-ref", "refs/heads/"+msg.Branch, msg.ExpectedSHA)
		msg.ExpectedSHA = strings.Repeat("1", 40)
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Check(t, err != nil, "changed remote head")
		msg.ExpectedSHA, msg.RepositoryURL = commitGit(t, ws, "rev-parse", "HEAD^"), "file://"+filepath.Join(t.TempDir(), "unavailable-forge")
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && err.Error() == "remote branch could not be observed", "wrong error: %v", err)
		msg.RepositoryURL = "file://" + remote
		commitGit(t, ws, "add", "-A")
		commitGit(t, ws, "commit", "-m", "Later manual work")
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Check(t, err != nil, "changed local head")
	})

	t.Run("integration-conflicts-and-lease", func(t *testing.T) {
		ws, msg := integrationFixture(t, false)
		sha, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Must(t, err)
		testutil.Check(t, commitGit(t, ws, "show", "-s", "--format=%P", sha) == msg.ExpectedSHA+" "+msg.MergeParentSHA, "ancestry")
		commitFile(t, ws, "manual.txt", "retained later work\n")
		rec, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && rec == sha && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "recover merge: %s %v", rec, err)
		msg.MergeParentSHA = strings.Repeat("a", 40)
		_, err = PrepareCommit(context.Background(), ws, msg)
		testutil.Check(t, err != nil, "wrong parent accepted")

		cws, cmsg := integrationFixture(t, true)
		_, err = PrepareCommit(context.Background(), cws, cmsg)
		testutil.Checkf(t, err != nil && err.Error() == "integration has conflicts" && commitGit(t, cws, "rev-parse", "HEAD") == cmsg.ExpectedSHA && commitGit(t, cws, "rev-parse", "MERGE_HEAD") == cmsg.MergeParentSHA, "conflict: %v", err)
		badOrd := cmsg
		badOrd.Action, badOrd.MergeParentSHA = "git-prepare-commit", ""
		_, err = PrepareCommit(context.Background(), cws, badOrd)
		testutil.Checkf(t, err != nil && err.Error() == "an ordinary commit cannot accept an unadmitted merge", "unadmitted merge: %v", err)
		commitFile(t, cws, "app.txt", "both intentions resolved\n")
		cmsg.Action = "git-prepare-commit"
		_, err = PrepareCommit(context.Background(), cws, cmsg)
		testutil.Must(t, err)

		dws, dmsg := integrationFixture(t, false)
		commitFile(t, dws, "manual.txt", "do not include\n")
		_, err = PrepareCommit(context.Background(), dws, dmsg)
		testutil.Checkf(t, err != nil && err.Error() == "integration requires a clean checkout", "dirty integration: %v", err)

		// Direct push + credential isolation + lease check.
		pws, pmsg := commitRepository(t)
		baseHead := pmsg.ExpectedSHA
		remote := ownedTempDir(t, "kabiro-direct-remote-")
		commitGit(t, remote, "init", "--bare")
		commitGit(t, pws, "push", remote, "HEAD:refs/heads/"+pmsg.Branch)
		commitGit(t, pws, "push", remote, "HEAD:refs/heads/main")
		other := ownedTempDir(t, "kabiro-direct-other-")
		for _, args := range [][]string{{"clone", remote, "."}, {"config", "user.name", "Other"}, {"config", "user.email", "other@kabiro.local"}, {"config", "commit.gpgsign", "false"}, {"checkout", "main"}} {
			commitGit(t, other, args...)
		}
		mergeParent := commitChange(t, other, "upstream.txt", "upstream change\n", "Upstream change")
		commitGit(t, other, "push", "origin", "main")
		chownRootTree(t, remote)
		pmsg.RepositoryURL, pmsg.ExpectedSHA, pmsg.Username, pmsg.Password = "file://"+remote, baseHead, "forge-user", "super-secret-password"
		commitFile(t, pws, "edit1.txt", "first edit\n")
		sha1, err := PrepareCommit(context.Background(), pws, pmsg)
		testutil.Must(t, err)
		pmsg.CommitSHA = sha1
		pushed1, err := PushCommit(context.Background(), pws, pmsg)
		cfgBytes, _ := os.ReadFile(filepath.Join(pws, ".git", "config"))
		cfgText := string(cfgBytes)
		testutil.Check(t, err == nil && pushed1 == sha1 && !strings.Contains(cfgText, "super-secret-password") && !strings.Contains(cfgText, "forge-user") && !strings.Contains(cfgText, remote), "direct push/creds")
		intMsg := pmsg
		intMsg.Action, intMsg.OperationID, intMsg.ExpectedSHA, intMsg.MergeParentSHA = "git-prepare-integration", "owned-operation-2", sha1, mergeParent
		mergeSHA, err := PrepareCommit(context.Background(), pws, intMsg)
		testutil.Must(t, err)
		stale := pmsg
		stale.ExpectedSHA, stale.CommitSHA = baseHead, mergeSHA
		_, err = PushCommit(context.Background(), pws, stale)
		testutil.Check(t, err != nil, "stale lease accepted")
		pushMerge := pmsg
		pushMerge.ExpectedSHA, pushMerge.CommitSHA = sha1, mergeSHA
		pushed2, err := PushCommit(context.Background(), pws, pushMerge)
		testutil.Check(t, err == nil && pushed2 == mergeSHA && remoteGit(t, remote, "rev-parse", "refs/heads/"+pmsg.Branch) == mergeSHA, "merge push")
	})
}
