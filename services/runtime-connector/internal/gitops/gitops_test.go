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

func commitGit(t *testing.T, ws string, args ...string) string {
	t.Helper()
	out, err := GitOutput(context.Background(), ws, args...)
	testutil.Must(t, err)
	return out
}

func commitFile(t *testing.T, ws, name, text string) {
	t.Helper()
	path := filepath.Join(ws, name)
	testutil.Must(t, os.WriteFile(path, []byte(text), 0600))
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(path, 1000, 1000))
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
	commitGit(t, ws, "init", "--initial-branch=main")
	commitGit(t, ws, "config", "user.name", "Owned Git fixture")
	commitGit(t, ws, "config", "user.email", "owned@kabiro.local")
	commitGit(t, ws, "config", "commit.gpgsign", "false")
	head := commitChange(t, ws, "app.txt", "base\n", "Owned base")
	return ws, protocol.Message{
		OperationID: "owned-operation", ExpectedSHA: head,
		CommitMessage: "Owned implementation", AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost",
		Branch: "kabiro/owned-change",
	}
}

func remoteGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := hardenedGitOutputWithEnv(context.Background(), dir, nil, args...)
	testutil.Must(t, err)
	return out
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
	remote := t.TempDir()
	remoteGit(t, remote, "init", "--bare")
	testutil.Must(t, transferNativeCommit(context.Background(), ws, remote, msg.MergeParentSHA, false))
	remoteGit(t, remote, "update-ref", "refs/heads/main", msg.MergeParentSHA)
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

func TestPersonalGitStatusDiffAndCommitPreserveSource(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "human edit\n")
	commitFile(t, a.WorkspaceFolder, "new.txt", "new human file\n")
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main"})
	testutil.Checkf(t, st.Head == initial && st.Branch == "main" && len(st.Files) == 2, "invalid status: %+v", st)
	for _, p := range []string{"app.txt", "new.txt"} {
		diff, err := callPersonalGit(t, a, personalGitRequest{Action: "diff", Branch: "main", Path: p})
		testutil.Checkf(t, err == nil && strings.Contains(diff, "human"), "diff missing authored content: %s, %v", diff, err)
	}
	testutil.Must(t, os.WriteFile(filepath.Join(a.WorkspaceFolder, ".git", "hooks", "pre-commit"), []byte("#!/bin/sh\nexit 1\n"), 0755))
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Saved personal work", AuthorName: "Personal Developer", AuthorEmail: "developer@kabiro.invalid"})
	testutil.Checkf(t, st.Head != initial && len(st.Files) == 0, "commit did not preserve its resulting identity: %+v", st)
	testutil.Check(t, strings.Contains(commitGit(t, a.WorkspaceFolder, "show", "-s", "--format=%B", "HEAD"), "Kabiro-Operation: 11111111-1111-4111-8111-111111111111") && commitGit(t, a.WorkspaceFolder, "rev-list", "--count", "HEAD") == "2", "commit lost operation identity or count")
}

func TestPersonalGitRejectsStaleDirtyDetachedAndUnsafeRequests(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "retained edit\n")
	for _, in := range []personalGitRequest{
		{Action: "pull", Branch: "main", ExpectedHead: initial},
		{Action: "commit", Branch: "main", ExpectedHead: strings.Repeat("a", 40), Message: "Wrong HEAD"},
		{Action: "diff", Branch: "main", Path: "../outside"},
		{Action: "diff", Branch: "main", Path: ".git/config"},
		{Action: "diff", Branch: "main", Path: "src/../../outside"},
		{Action: "status", Branch: "main; touch /tmp/no"},
		{Action: "push", Branch: "main", ExpectedHead: initial},
	} {
		_, err := callPersonalGit(t, a, in)
		testutil.Checkf(t, err != nil && commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD") == initial, "unsafe operation admitted or changed HEAD: %+v", in)
	}
	commitGit(t, a.WorkspaceFolder, "checkout", "--detach", initial)
	_, err := callPersonalGit(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Detached"})
	testutil.Check(t, err != nil, "detached mutation was admitted")
	_, err = PersonalGit(context.Background(), a, protocol.Message{OperationID: "not-a-uuid", Data: `{"action":"status","branch":"main"}`})
	testutil.Check(t, err != nil, "invalid operation identity was admitted")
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
	testutil.Check(t, mustPersonalStatus(t, a, personalGitRequest{Action: "fetch", Branch: "main", ExpectedHead: initial, Repository: repoURL}).Head == initial, "Fetch changed the personal checkout")
	testutil.Must(t, filepath.WalkDir(filepath.Join(a.WorkspaceFolder, ".git"), func(p string, e os.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		if content, err := os.ReadFile(p); err == nil && strings.Contains(string(content), repoURL) {
			t.Errorf("scoped fetch URL leaked into retained Git metadata: %s", p)
		}
		return err
	}))
	testutil.Check(t, mustPersonalStatus(t, a, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: initial, Repository: repoURL}).Head == remoteHead, "Pull did not fast-forward to fetched main")
	commitFile(t, a.WorkspaceFolder, "app.txt", "personal commit\n")
	mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: remoteHead, Message: "Personal commit", AuthorName: "Developer", AuthorEmail: "developer@kabiro.invalid"})
	localHead := commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD")
	commitChange(t, remote, "remote.txt", "more remote work\n", "More remote work")
	commitGit(t, remote, "push", "origin", "main")
	_, err = callPersonalGit(t, a, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: localHead, Repository: repoURL})
	testutil.Checkf(t, err != nil && strings.Contains(err.Error(), "Cannot fast-forward") && commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD") == localHead, "diverged history pull mismatch: %v", err)
}

func TestPersonalGitStageUnstageDiscardShowBranchesAndStash(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "modified\n")
	commitFile(t, a.WorkspaceFolder, "extra.txt", "untracked\n")
	rawShow, err := callPersonalGit(t, a, personalGitRequest{Action: "show", Branch: "main", Path: "app.txt", Ref: "HEAD"})
	testutil.Checkf(t, err == nil && strings.Contains(rawShow, "base"), "show HEAD failed: %s %v", rawShow, err)
	testutil.Check(t, len(mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"}).Files) == 2, "unexpected staged status")
	mustPersonalStatus(t, a, personalGitRequest{Action: "unstage", Branch: "main", Path: "app.txt"})
	mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"})
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Staged only", AuthorName: "Developer", AuthorEmail: "dev@kabiro.invalid"})
	testutil.Checkf(t, len(st.Files) == 1 && st.Files[0].Path == "extra.txt", "expected extra.txt untracked: %+v", st)
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "discard", Branch: "main", ExpectedHead: st.Head, Path: "extra.txt"})
	testutil.Check(t, len(st.Files) == 0, "discard untracked failed")
	base := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main", BaseSha: initial})
	testutil.Check(t, len(base.BaseFiles) == 1 && base.BaseFiles[0].Path == "app.txt", "baseFiles missing app.txt")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "branch-create", Branch: "main", ExpectedHead: st.Head, TargetBranch: "feat/quick"})
	testutil.Check(t, st.Branch == "feat/quick", "branch-create failed")
	commitFile(t, a.WorkspaceFolder, "app.txt", "wip\n")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "stash-push", Branch: "main", ExpectedHead: st.Head, Message: "Quick WIP"})
	testutil.Check(t, len(st.Files) == 0 && len(st.Stashes) == 1, "stash-push failed")
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "stash-pop", Branch: "main", ExpectedHead: st.Head})
	testutil.Check(t, len(st.Files) == 1 && len(st.Stashes) == 0, "stash-pop failed")
}

func TestParentGitEnvironmentIsAnAllowlist(t *testing.T) {
	for k, v := range map[string]string{"KABIRO_CONNECTOR_TOKEN": "must-not-leak", "KABIRO_SECRET_GRANT": "must-not-leak", "GIT_DIR": "/attacker", "GIT_SSH_COMMAND": "touch /tmp/pwned", "LANG": "C"} {
		t.Setenv(k, v)
	}
	joined := strings.Join(HardenedGitEnvironment(), "\n")
	for _, f := range []string{"must-not-leak", "GIT_DIR=", "GIT_SSH_COMMAND"} {
		testutil.Checkf(t, !strings.Contains(joined, f), "Parent Git inherited %q", f)
	}
	for _, req := range []string{"GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ALLOW_PROTOCOL=file:http:https", "LANG=C"} {
		testutil.Checkf(t, strings.Contains(joined, req), "Parent Git environment is missing %q", req)
	}
	cred, cleanup, err := commitGitEnvironment(protocol.Message{Username: "user", Password: "secret"})
	testutil.Must(t, err)
	defer cleanup()
	j := strings.Join(cred, "\n")
	testutil.Checkf(t, !strings.Contains(j, "must-not-leak") && strings.Contains(j, "GIT_ASKPASS=") && strings.Contains(j, "GIT_TERMINAL_PROMPT=0"), "credentialed Git environment is wrong: %v", cred)
}

func TestParentGitIgnoresRepositoryHooksAndFsmonitor(t *testing.T) {
	ws, msg := commitRepository(t)
	marker := filepath.Join(t.TempDir(), "executed")
	script := "#!/bin/sh\necho ran >> " + marker + "\nexit 0\n"
	hooks := filepath.Join(ws, ".git", "hooks")
	for _, name := range []string{"pre-commit", "commit-msg", "post-commit", "reference-transaction"} {
		testutil.Must(t, os.WriteFile(filepath.Join(hooks, name), []byte(script), 0700))
	}
	fsmon := filepath.Join(t.TempDir(), "fsmonitor")
	testutil.Must(t, os.WriteFile(fsmon, []byte(script), 0700))
	for _, args := range [][]string{{"config", "core.fsmonitor", fsmon}, {"config", "core.hooksPath", hooks}} {
		out, err := WorkspaceGitCommand(context.Background(), ws, args...).CombinedOutput()
		testutil.Checkf(t, err == nil, "%v: %s", err, out)
	}
	commitFile(t, ws, "app.txt", "implementation\n")
	_, err := PrepareCommit(context.Background(), ws, msg)
	testutil.Must(t, err)
	_, err = os.Stat(marker)
	testutil.Check(t, os.IsNotExist(err), "repository-controlled program ran as the privileged Parent")
}

func TestParentGitRejectsNonAdmittedRepositoryURLs(t *testing.T) {
	for _, dest := range []string{
		"--upload-pack=touch /tmp/pwned", "ext::sh -c touch% /tmp/pwned",
		"ssh://attacker.example/repository.git", "/local/path/repository",
		"https://user:secret@forge.example/repository.git",
	} {
		ws, msg := integrationFixture(t, false)
		msg.RepositoryURL = dest
		_, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && strings.Contains(err.Error(), "admitted repository URL"), "integration accepted %q: %v", dest, err)
		msg.Action, msg.CommitSHA = "git-push", commitGit(t, ws, "rev-parse", "HEAD")
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && strings.Contains(err.Error(), "admitted repository URL"), "push accepted %q: %v", dest, err)
	}
}

func TestParentGitStopsWhenItsContextEnds(t *testing.T) {
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	realGit, err := exec.LookPath("git")
	testutil.Must(t, err)
	dir := t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = status ]; then exec sleep 30; fi\ndone\nexec "+realGit+" \"$@\"\n"), 0700))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err = PrepareCommit(ctx, ws, msg)
	testutil.Check(t, err != nil && time.Since(started) <= 5*time.Second, "a hung Git process completed or ignored cancellation")
}

func TestPrepareCommitAndPushRecovery(t *testing.T) {
	t.Run("rejects-false-identity", func(t *testing.T) {
		for _, v := range []string{"prefix", "body", "parent", "title", "missing-id"} {
			t.Run(v, func(t *testing.T) {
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
				testutil.Check(t, err != nil && commitGit(t, ws, "rev-parse", "HEAD") == head && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "false identity accepted or mutated repo")
			})
		}
	})

	t.Run("push-recovery-observes-exact-remote", func(t *testing.T) {
		ws, msg := commitRepository(t)
		remote := ownedTempDir(t, "kabiro-commit-remote-")
		commitGit(t, remote, "init", "--bare")
		commitGit(t, ws, "remote", "add", "origin", remote)
		commitGit(t, ws, "push", "origin", "HEAD:refs/heads/"+msg.Branch)
		commitGit(t, ws, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "expired-source"))
		if os.Geteuid() == 0 {
			testutil.Must(t, filepath.WalkDir(remote, func(p string, _ os.DirEntry, walkErr error) error {
				if walkErr != nil {
					return walkErr
				}
				return os.Lchown(p, 0, 0)
			}))
		}
		msg.RepositoryURL = "file://" + remote
		commitFile(t, ws, "app.txt", "implementation\n")
		sha, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Must(t, err)
		msg.CommitSHA = sha
		first, err := PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && first == sha && commitGit(t, ws, "remote", "get-url", "origin") != remote, "push failed or replaced origin: %q %v", first, err)
		commitFile(t, ws, "manual.txt", "preserve after push\n")
		realGit, err := exec.LookPath("git")
		testutil.Must(t, err)
		shimDir := ownedTempDir(t, "kabiro-git-shim-")
		testutil.Must(t, os.Chmod(shimDir, 0755))
		testutil.Must(t, os.WriteFile(filepath.Join(shimDir, "git"), []byte(fmt.Sprintf("#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = push ]; then exit 73; fi\ndone\nexec %s \"$@\"\n", realGit)), 0755))
		t.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))
		second, err := PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && second == sha && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "push recovery failed: %q %v", second, err)
		remoteGit(t, remote, "update-ref", "refs/heads/"+msg.Branch, msg.ExpectedSHA)
		msg.ExpectedSHA = strings.Repeat("1", 40)
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Check(t, err != nil, "accepted changed remote head")
		msg.ExpectedSHA, msg.RepositoryURL = commitGit(t, ws, "rev-parse", "HEAD^"), "file://"+filepath.Join(t.TempDir(), "unavailable-forge")
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && err.Error() == "remote branch could not be observed", "wrong remote read error: %v", err)
		msg.RepositoryURL = "file://" + remote
		commitGit(t, ws, "add", "-A")
		commitGit(t, ws, "commit", "-m", "Later manual work")
		_, err = PushCommit(context.Background(), ws, msg)
		testutil.Check(t, err != nil, "accepted changed local head")
	})

	t.Run("happy-path-push-skips-ls-remote", func(t *testing.T) {
		ws, msg := commitRepository(t)
		remote := ownedTempDir(t, "kabiro-commit-remote-fast-")
		commitGit(t, remote, "init", "--bare")
		commitGit(t, ws, "push", remote, "HEAD:refs/heads/"+msg.Branch)
		if os.Geteuid() == 0 {
			testutil.Must(t, filepath.WalkDir(remote, func(p string, _ os.DirEntry, walkErr error) error {
				if walkErr != nil {
					return walkErr
				}
				return os.Lchown(p, 0, 0)
			}))
		}
		msg.RepositoryURL = "file://" + remote
		commitFile(t, ws, "app.txt", "fast push\n")
		sha, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Must(t, err)
		msg.CommitSHA = sha

		realGit, err := exec.LookPath("git")
		testutil.Must(t, err)
		shimDir := ownedTempDir(t, "kabiro-git-no-ls-remote-")
		testutil.Must(t, os.Chmod(shimDir, 0755))
		testutil.Must(t, os.WriteFile(filepath.Join(shimDir, "git"), []byte(fmt.Sprintf("#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = ls-remote ]; then exit 99; fi\ndone\nexec %s \"$@\"\n", realGit)), 0755))
		t.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))

		pushed, err := PushCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && pushed == sha, "happy-path push invoked ls-remote or failed: %q %v", pushed, err)
		testutil.Check(t, remoteGit(t, remote, "rev-parse", "refs/heads/"+msg.Branch) == sha, "remote branch was not updated")
	})
}

func TestIntegrationCommitsConflictsAndRejections(t *testing.T) {
	t.Run("commits-exact-parents-and-recovers", func(t *testing.T) {
		ws, msg := integrationFixture(t, false)
		sha, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Must(t, err)
		testutil.Check(t, commitGit(t, ws, "show", "-s", "--format=%P", sha) == msg.ExpectedSHA+" "+msg.MergeParentSHA, "wrong integrated ancestry")
		commitFile(t, ws, "manual.txt", "retained later work\n")
		rec, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err == nil && rec == sha && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "did not recover exact merge cleanly: %s, %v", rec, err)
		msg.MergeParentSHA = strings.Repeat("a", 40)
		_, err = PrepareCommit(context.Background(), ws, msg)
		testutil.Check(t, err != nil, "accepted a different integration parent")
	})

	t.Run("conflicts-remain-for-implementer", func(t *testing.T) {
		ws, msg := integrationFixture(t, true)
		_, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && err.Error() == "integration has conflicts", "expected a retained conflict: %v", err)
		testutil.Check(t, commitGit(t, ws, "rev-parse", "HEAD") == msg.ExpectedSHA && commitGit(t, ws, "rev-parse", "MERGE_HEAD") == msg.MergeParentSHA, "conflict changed HEAD or lost MERGE_HEAD")
		commitFile(t, ws, "app.txt", "both intentions resolved\n")
		msg.Action = "git-prepare-commit"
		_, err = PrepareCommit(context.Background(), ws, msg)
		testutil.Must(t, err)
	})

	t.Run("rejects-dirty-source-and-unadmitted-merge", func(t *testing.T) {
		ws, msg := integrationFixture(t, false)
		commitFile(t, ws, "manual.txt", "do not include\n")
		_, err := PrepareCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && err.Error() == "integration requires a clean checkout", "accepted dirty integration: %v", err)
		ws, msg = integrationFixture(t, true)
		_, _ = PrepareCommit(context.Background(), ws, msg)
		msg.Action, msg.MergeParentSHA = "git-prepare-commit", ""
		_, err = PrepareCommit(context.Background(), ws, msg)
		testutil.Checkf(t, err != nil && err.Error() == "an ordinary commit cannot accept an unadmitted merge", "accepted unadmitted merge: %v", err)
	})
}

func TestNativeGitEphemeralRemoteRepoAndShallowTransfer(t *testing.T) {
	dir, cleanup, err := nativeRemoteRepository(context.Background())
	testutil.Must(t, err)
	_, headErr := os.Stat(filepath.Join(dir, "HEAD"))
	testutil.Check(t, headErr == nil, "ephemeral bare repo was not initialized")
	cleanup()
	_, statErr := os.Stat(dir)
	testutil.Check(t, os.IsNotExist(statErr), "ephemeral bare repo was not cleaned up")

	origin, _ := commitRepository(t)
	baseHead := commitChange(t, origin, "app.txt", "second\n", "Second commit")
	shallow := filepath.Join(ownedTempDir(t, "kabiro-shallow-git-"), "shallow")
	commitGit(t, origin, "clone", "--depth=1", "file://"+origin, shallow)

	rootSHA := commitGit(t, origin, "rev-parse", "HEAD~1")
	commitGit(t, origin, "checkout", "-b", "side", rootSHA)
	sideSHA := commitChange(t, origin, "side.txt", "from-root\n", "Side commit from root")

	privateRepo := t.TempDir()
	remoteGit(t, privateRepo, "init", "--bare")
	testutil.Must(t, transferNativeCommit(context.Background(), origin, privateRepo, sideSHA, false))
	testutil.Must(t, transferNativeCommit(context.Background(), shallow, privateRepo, sideSHA, true))
	testutil.Check(t, hasNativeCommit(context.Background(), shallow, true, sideSHA), "shallow dst missing transferred commit")
	testutil.Check(t, hasNativeCommit(context.Background(), shallow, true, rootSHA), "shallow dst missing ancestor commit")
	testutil.Check(t, commitGit(t, shallow, "rev-parse", "HEAD") == baseHead, "transfer mutated shallow HEAD")
}

func TestPersonalGitPorcelainV2EdgeCasesAndBranchValidation(t *testing.T) {
	for _, b := range []string{"main", "feat/quick-fix_1.0"} {
		testutil.Checkf(t, ValidGitBranchName(b), "valid branch rejected: %q", b)
	}
	for _, b := range []string{"", "-flag", "@{-1}", "@", "a..b", "a//b", "/leading", "trailing/", "trailing.", "dir/.hidden", "dir/ref.lock", "bad space", "bad~1", "bad^1", "bad:ref", "bad?ref", "bad*ref", "bad[ref", "bad\\ref"} {
		testutil.Checkf(t, !ValidGitBranchName(b), "invalid branch accepted: %q", b)
	}

	unborn := ownedTempDir(t, "kabiro-unborn-git-")
	commitGit(t, unborn, "init", "--initial-branch=main")
	_, err := readPersonalGitStatus(context.Background(), unborn)
	testutil.Check(t, err != nil, "unborn HEAD was accepted as valid status")

	a, initial := personalRepository(t)
	commitGit(t, a.WorkspaceFolder, "mv", "app.txt", "renamed.txt")
	commitFile(t, a.WorkspaceFolder, "untracked file.txt", "spaces in path\n")
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main"})
	testutil.Checkf(t, st.Head == initial && st.Branch == "main" && len(st.Files) == 2, "porcelain v2 rename/untracked mismatch: %+v", st)
	var sawRename, sawUntracked bool
	for _, f := range st.Files {
		sawRename = sawRename || (f.Path == "renamed.txt" && f.Status == "R ")
		sawUntracked = sawUntracked || (f.Path == "untracked file.txt" && f.Status == "??")
	}
	testutil.Checkf(t, sawRename && sawUntracked, "missing rename or spaced untracked entry: %+v", st.Files)
	stagedDiff, err := callPersonalGit(t, a, personalGitRequest{Action: "diff", Branch: "main", Scope: "staged", Path: "renamed.txt"})
	testutil.Checkf(t, err == nil && strings.Contains(stagedDiff, "renamed.txt"), "staged diff failed: %s %v", stagedDiff, err)

	commitGit(t, a.WorkspaceFolder, "checkout", "--detach", initial)
	detached, err := readPersonalGitStatus(context.Background(), a.WorkspaceFolder)
	testutil.Must(t, err)
	testutil.Checkf(t, detached.Head == initial && detached.Branch == "", "detached HEAD mismatch: %+v", detached)
}

func TestPersonalGitBatchedPathsAndSkipEnrich(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "modified\n")
	commitFile(t, a.WorkspaceFolder, "untracked1.txt", "one\n")
	commitFile(t, a.WorkspaceFolder, "untracked2.txt", "two\n")

	// Batched stage with SkipEnrich omits branches/commits/stashes.
	st := mustPersonalStatus(t, a, personalGitRequest{
		Action:     "stage",
		Branch:     "main",
		Paths:      []string{"app.txt", "untracked1.txt"},
		SkipEnrich: true,
	})
	testutil.Checkf(t, st.Head == initial && len(st.Branches) == 0 && len(st.Commits) == 0 && len(st.Stashes) == 0, "skipEnrich still enriched: %+v", st)
	stagedCount := 0
	for _, f := range st.Files {
		if f.Status[0] != ' ' && f.Status[0] != '?' {
			stagedCount++
		}
	}
	testutil.Checkf(t, stagedCount == 2, "expected 2 staged files, got %d (%+v)", stagedCount, st.Files)

	// Invalid path in Paths batch is rejected without mutating the repo.
	_, err := callPersonalGit(t, a, personalGitRequest{
		Action:       "discard",
		Branch:       "main",
		ExpectedHead: initial,
		Paths:        []string{"app.txt", "../escape"},
	})
	testutil.Check(t, err != nil, "batch with invalid path was admitted")

	// Batched unstage + batched discard across tracked and untracked files.
	st = mustPersonalStatus(t, a, personalGitRequest{
		Action:     "unstage",
		Branch:     "main",
		Paths:      []string{"app.txt", "untracked1.txt"},
		SkipEnrich: true,
	})
	testutil.Check(t, !hasStagedChanges(st.Files), "batched unstage left staged files")

	st = mustPersonalStatus(t, a, personalGitRequest{
		Action:       "discard",
		Branch:       "main",
		ExpectedHead: initial,
		Paths:        []string{"app.txt", "untracked1.txt", "untracked2.txt"},
		SkipEnrich:   true,
	})
	testutil.Checkf(t, len(st.Files) == 0 && len(st.Branches) == 0 && len(st.Commits) == 0, "batched discard failed: %+v", st)
}

func packSizes(t *testing.T, packDir string) map[string]int64 {
	t.Helper()
	sizes := map[string]int64{}
	entries, err := os.ReadDir(packDir)
	if os.IsNotExist(err) {
		return sizes
	}
	testutil.Must(t, err)
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".pack") {
			continue
		}
		info, statErr := entry.Info()
		testutil.Must(t, statErr)
		sizes[entry.Name()] = info.Size()
	}
	return sizes
}

func TestNativeGitPrivateCacheReusesDeltaPacksAndPreservesSecurity(t *testing.T) {
	ws, msg := commitRepository(t)
	cacheDir := nativeRemoteCacheDir(ws)
	t.Cleanup(func() { _ = os.RemoveAll(cacheDir) })

	// Create a 128 KiB incompressible blob so full-history packs are unmistakably large.
	large := make([]byte, 128<<10)
	var state uint64 = 0x9e3779b97f4a7c15
	for i := range large {
		state ^= state << 13
		state ^= state >> 7
		state ^= state << 17
		large[i] = byte(state)
	}
	largePath := filepath.Join(ws, "large.bin")
	testutil.Must(t, os.WriteFile(largePath, large, 0600))
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(largePath, 1000, 1000))
	}
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "-c", "commit.gpgsign=false", "commit", "-m", "Add large fixture")
	baseHead := commitGit(t, ws, "rev-parse", "HEAD")

	remote := ownedTempDir(t, "kabiro-delta-remote-")
	commitGit(t, remote, "init", "--bare")
	commitGit(t, ws, "push", remote, "HEAD:refs/heads/"+msg.Branch)
	commitGit(t, ws, "push", remote, "HEAD:refs/heads/main")

	// Prepare an upstream commit on main before chowning the bare remote to root (Linux UID 0).
	other := ownedTempDir(t, "kabiro-delta-other-")
	commitGit(t, other, "clone", remote, ".")
	commitGit(t, other, "config", "user.name", "Other")
	commitGit(t, other, "config", "user.email", "other@kabiro.local")
	commitGit(t, other, "config", "commit.gpgsign", "false")
	commitGit(t, other, "checkout", "main")
	mergeParent := commitChange(t, other, "upstream.txt", "tiny upstream change\n", "Upstream change")
	commitGit(t, other, "push", "origin", "main")
	if os.Geteuid() == 0 {
		testutil.Must(t, filepath.WalkDir(remote, func(p string, _ os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			return os.Lchown(p, 0, 0)
		}))
	}

	msg.RepositoryURL = "file://" + remote
	msg.ExpectedSHA = baseHead
	msg.Username = "forge-user"
	msg.Password = "super-secret-password"

	// Push #1 populates the per-workspace Parent-private bare cache.
	commitFile(t, ws, "delta1.txt", "first small edit\n")
	sha1, err := PrepareCommit(context.Background(), ws, msg)
	testutil.Must(t, err)
	msg.CommitSHA = sha1
	pushed1, err := PushCommit(context.Background(), ws, msg)
	testutil.Checkf(t, err == nil && pushed1 == sha1, "push #1 failed: %q %v", pushed1, err)

	info1, err := os.Stat(cacheDir)
	testutil.Must(t, err)
	beforePacks := packSizes(t, filepath.Join(cacheDir, "objects", "pack"))
	var firstPackTotal int64
	for _, sz := range beforePacks {
		firstPackTotal += sz
	}
	testutil.Checkf(t, firstPackTotal > 64<<10, "expected initial cache pack to contain large blob, got %d bytes", firstPackTotal)

	// Push #2 must reuse the same cache directory and transfer only a tiny delta pack.
	msg.OperationID = "owned-operation-2"
	msg.ExpectedSHA = sha1
	commitFile(t, ws, "delta2.txt", "second tiny edit\n")
	sha2, err := PrepareCommit(context.Background(), ws, msg)
	testutil.Must(t, err)
	msg.CommitSHA = sha2
	pushed2, err := PushCommit(context.Background(), ws, msg)
	testutil.Checkf(t, err == nil && pushed2 == sha2, "push #2 failed: %q %v", pushed2, err)

	info2, err := os.Stat(cacheDir)
	testutil.Must(t, err)
	testutil.Check(t, os.SameFile(info1, info2), "private bare cache was recreated instead of reused")

	afterPacks := packSizes(t, filepath.Join(cacheDir, "objects", "pack"))
	var newPackBytes int64
	newPackCount := 0
	for name, sz := range afterPacks {
		if _, existed := beforePacks[name]; !existed {
			newPackCount++
			newPackBytes += sz
		}
	}
	testutil.Checkf(t, newPackCount > 0 && newPackBytes < 8<<10, "expected small delta pack on push #2, got %d packs totaling %d bytes", newPackCount, newPackBytes)

	// Verify bare cache config contains only minimal hardcoded config and zero credentials/URLs.
	cfgBytes, err := os.ReadFile(filepath.Join(cacheDir, "config"))
	testutil.Must(t, err)
	cfgText := string(cfgBytes)
	testutil.Checkf(t, strings.Contains(strings.ToLower(cfgText), "followredirects = false") &&
		!strings.Contains(cfgText, "super-secret-password") &&
		!strings.Contains(cfgText, "forge-user") &&
		!strings.Contains(cfgText, remote) &&
		!strings.Contains(strings.ToLower(cfgText), "[remote "),
		"private bare cache config leaked credentials or remote config:\n%s", cfgText)

	// Fetch integration into workspace via the reused cache must also transfer only a tiny delta pack.
	wsPacksBefore := packSizes(t, filepath.Join(ws, ".git", "objects", "pack"))
	intMsg := msg
	intMsg.Action = "git-prepare-integration"
	intMsg.OperationID = "owned-operation-3"
	intMsg.ExpectedSHA = sha2
	intMsg.MergeParentSHA = mergeParent
	mergeSHA, err := PrepareCommit(context.Background(), ws, intMsg)
	testutil.Must(t, err)
	wsPacksAfter := packSizes(t, filepath.Join(ws, ".git", "objects", "pack"))
	var wsDeltaBytes int64
	for name, sz := range wsPacksAfter {
		if _, existed := wsPacksBefore[name]; !existed {
			wsDeltaBytes += sz
		}
	}
	testutil.Checkf(t, wsDeltaBytes > 0 && wsDeltaBytes < 8<<10, "expected small delta pack on integration fetch, got %d bytes", wsDeltaBytes)

	// Verify --force-with-lease and ancestry checks are still enforced against a stale lease.
	staleMsg := msg
	staleMsg.ExpectedSHA = baseHead // remote is at sha2, not baseHead
	staleMsg.CommitSHA = mergeSHA
	_, err = PushCommit(context.Background(), ws, staleMsg)
	testutil.Check(t, err != nil, "stale --force-with-lease push was admitted")

	// Verify corrupted cache is cleanly recreated and push succeeds.
	testutil.Must(t, os.WriteFile(filepath.Join(cacheDir, "config"), []byte("[remote \"evil\"]\nurl = https://bad\n"), 0600))
	pushMerge := msg
	pushMerge.ExpectedSHA = sha2
	pushMerge.CommitSHA = mergeSHA
	pushed3, err := PushCommit(context.Background(), ws, pushMerge)
	testutil.Checkf(t, err == nil && pushed3 == mergeSHA, "push failed to recover from corrupted cache: %q %v", pushed3, err)
}
