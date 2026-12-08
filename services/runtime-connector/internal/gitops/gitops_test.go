package gitops

import (
	"context"
	"encoding/json"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func commitGit(t *testing.T, ws string, args ...string) string {
	t.Helper()
	out, err := GitOutput(context.Background(), ws, args...)
	must(t, err)
	return out
}

func commitFile(t *testing.T, ws, name, text string) {
	t.Helper()
	must(t, os.WriteFile(filepath.Join(ws, name), []byte(text), 0600))
}

func commitRepository(t *testing.T) (string, protocol.Message) {
	t.Helper()
	ws := t.TempDir()
	commitGit(t, ws, "init", "--initial-branch=main")
	commitGit(t, ws, "config", "user.name", "Owned Git fixture")
	commitGit(t, ws, "config", "user.email", "owned@kabiro.local")
	commitGit(t, ws, "config", "commit.gpgsign", "false")
	commitFile(t, ws, "app.txt", "base\n")
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Owned base")
	return ws, protocol.Message{
		OperationID: "owned-operation", ExpectedSHA: commitGit(t, ws, "rev-parse", "HEAD"),
		CommitMessage: "Owned implementation", AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost",
		Branch: "kabiro/owned-change",
	}
}

func integrationFixture(t *testing.T, conflict bool) (string, protocol.Message) {
	t.Helper()
	ws, msg := commitRepository(t)
	commitGit(t, ws, "checkout", "-b", msg.Branch)
	commitFile(t, ws, "app.txt", "ticket B\n")
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Ticket B")
	msg.ExpectedSHA = commitGit(t, ws, "rev-parse", "HEAD")
	commitGit(t, ws, "checkout", "main")
	name := "other.txt"
	if conflict {
		name = "app.txt"
	}
	commitFile(t, ws, name, "ticket A\n")
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Ticket A")
	msg.MergeParentSHA = commitGit(t, ws, "rev-parse", "HEAD")
	msg.RepositoryURL, msg.Action = "file://"+ws, "git-prepare-integration"
	commitGit(t, ws, "checkout", msg.Branch)
	return ws, msg
}

func personalRepository(t *testing.T) (protocol.Assignment, string) {
	t.Helper()
	root, err := os.MkdirTemp("", "kabiro-personal-git-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	commitGit(t, root, "init", "--initial-branch=main")
	commitGit(t, root, "config", "user.name", "Personal fixture")
	commitGit(t, root, "config", "user.email", "personal@kabiro.invalid")
	commitFile(t, root, "app.txt", "initial\n")
	commitGit(t, root, "add", "-A")
	commitGit(t, root, "-c", "commit.gpgsign=false", "commit", "-m", "Initial")
	if os.Geteuid() == 0 {
		must(t, filepath.WalkDir(root, func(p string, _ os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			return os.Lchown(p, 1000, 1000)
		}))
	}
	return protocol.Assignment{WorkspaceFolder: root, PreserveWorkspace: true}, commitGit(t, root, "rev-parse", "HEAD")
}

func callPersonalGit(t *testing.T, a protocol.Assignment, in personalGitRequest) (string, error) {
	t.Helper()
	data, err := json.Marshal(in)
	must(t, err)
	return PersonalGit(context.Background(), a, protocol.Message{OperationID: "11111111-1111-4111-8111-111111111111", Data: string(data)})
}

func mustPersonalStatus(t *testing.T, a protocol.Assignment, in personalGitRequest) personalGitStatus {
	t.Helper()
	raw, err := callPersonalGit(t, a, in)
	must(t, err)
	var st personalGitStatus
	must(t, json.Unmarshal([]byte(raw), &st))
	return st
}

func TestPersonalGitStatusDiffAndCommitPreserveSource(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "human edit\n")
	commitFile(t, a.WorkspaceFolder, "new.txt", "new human file\n")
	if os.Geteuid() == 0 {
		_ = os.Chown(filepath.Join(a.WorkspaceFolder, "new.txt"), 1000, 1000)
	}
	if st := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main"}); st.Head != initial || st.Branch != "main" || len(st.Files) != 2 {
		t.Fatalf("invalid status: %+v", st)
	}
	for _, p := range []string{"app.txt", "new.txt"} {
		if diff, err := callPersonalGit(t, a, personalGitRequest{Action: "diff", Branch: "main", Path: p}); err != nil || !strings.Contains(diff, "human") {
			t.Fatalf("diff missing authored content: %s, %v", diff, err)
		}
	}
	must(t, os.WriteFile(filepath.Join(a.WorkspaceFolder, ".git", "hooks", "pre-commit"), []byte("#!/bin/sh\nexit 1\n"), 0755))
	if st := mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Saved personal work", AuthorName: "Personal Developer", AuthorEmail: "developer@kabiro.invalid"}); st.Head == initial || len(st.Files) != 0 {
		t.Fatalf("commit did not preserve its resulting identity: %+v", st)
	}
	if !strings.Contains(commitGit(t, a.WorkspaceFolder, "show", "-s", "--format=%B", "HEAD"), "Kabiro-Operation: 11111111-1111-4111-8111-111111111111") || commitGit(t, a.WorkspaceFolder, "rev-list", "--count", "HEAD") != "2" {
		t.Fatal("commit lost operation identity or count")
	}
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
		if _, err := callPersonalGit(t, a, in); err == nil {
			t.Fatalf("unsafe operation admitted: %+v", in)
		}
		if commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD") != initial {
			t.Fatal("rejected command changed HEAD")
		}
	}
	commitGit(t, a.WorkspaceFolder, "checkout", "--detach", initial)
	if _, err := callPersonalGit(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Detached"}); err == nil {
		t.Fatal("detached mutation was admitted")
	}
	a.PreserveWorkspace = false
	if _, err := callPersonalGit(t, a, personalGitRequest{Action: "status", Branch: "main"}); err == nil {
		t.Fatal("isolated execution was admitted")
	}
}

func TestPersonalGitFetchAndPullUseScopedHTTPWithoutOverwritingLocalCommits(t *testing.T) {
	a, initial := personalRepository(t)
	serverRoot := t.TempDir()
	bare, remote := filepath.Join(serverRoot, "repository.git"), filepath.Join(serverRoot, "writer")
	commitGit(t, a.WorkspaceFolder, "init", "--bare", bare)
	commitGit(t, bare, "symbolic-ref", "HEAD", "refs/heads/main")
	commitGit(t, a.WorkspaceFolder, "push", bare, "HEAD:refs/heads/main")
	commitGit(t, a.WorkspaceFolder, "clone", "--", bare, remote)
	commitGit(t, remote, "config", "user.name", "Remote fixture")
	commitGit(t, remote, "config", "user.email", "remote@kabiro.invalid")
	commitFile(t, remote, "remote.txt", "remote work\n")
	commitGit(t, remote, "add", "-A")
	commitGit(t, remote, "-c", "commit.gpgsign=false", "commit", "-m", "Remote work")
	commitGit(t, remote, "push", "origin", "main")
	remoteHead := commitGit(t, remote, "rev-parse", "HEAD")
	gitBin, err := exec.LookPath("git")
	must(t, err)
	srv := httptest.NewServer(&cgi.Handler{Path: gitBin, Args: []string{"http-backend"}, Env: []string{"GIT_PROJECT_ROOT=" + serverRoot, "GIT_HTTP_EXPORT_ALL=1"}})
	defer srv.Close()
	repoURL := srv.URL + "/repository.git"
	if st := mustPersonalStatus(t, a, personalGitRequest{Action: "fetch", Branch: "main", ExpectedHead: initial, Repository: repoURL}); st.Head != initial {
		t.Fatal("Fetch changed the personal checkout")
	}
	must(t, filepath.WalkDir(filepath.Join(a.WorkspaceFolder, ".git"), func(p string, e os.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		if content, err := os.ReadFile(p); err == nil && strings.Contains(string(content), repoURL) {
			t.Errorf("scoped fetch URL leaked into retained Git metadata: %s", p)
		}
		return err
	}))
	if st := mustPersonalStatus(t, a, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: initial, Repository: repoURL}); st.Head != remoteHead {
		t.Fatalf("Pull did not fast-forward to fetched main: %+v", st)
	}
	commitFile(t, a.WorkspaceFolder, "app.txt", "personal commit\n")
	mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: remoteHead, Message: "Personal commit", AuthorName: "Developer", AuthorEmail: "developer@kabiro.invalid"})
	localHead := commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD")
	commitFile(t, remote, "remote.txt", "more remote work\n")
	commitGit(t, remote, "add", "-A")
	commitGit(t, remote, "-c", "commit.gpgsign=false", "commit", "-m", "More remote work")
	commitGit(t, remote, "push", "origin", "main")
	if _, err := callPersonalGit(t, a, personalGitRequest{Action: "pull", Branch: "main", ExpectedHead: localHead, Repository: repoURL}); err == nil || !strings.Contains(err.Error(), "Cannot fast-forward") {
		t.Fatalf("diverged history was not rejected: %v", err)
	}
	if commitGit(t, a.WorkspaceFolder, "rev-parse", "HEAD") != localHead {
		t.Fatal("Pull changed local commits")
	}
}

func TestPersonalGitStageUnstageDiscardShowBranchesAndStash(t *testing.T) {
	a, initial := personalRepository(t)
	commitFile(t, a.WorkspaceFolder, "app.txt", "modified\n")
	commitFile(t, a.WorkspaceFolder, "extra.txt", "untracked\n")
	if rawShow, err := callPersonalGit(t, a, personalGitRequest{Action: "show", Branch: "main", Path: "app.txt", Ref: "HEAD"}); err != nil || !strings.Contains(rawShow, "initial") {
		t.Fatalf("show HEAD failed: %s %v", rawShow, err)
	}
	if st := mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"}); len(st.Files) != 2 {
		t.Fatalf("unexpected staged status: %+v", st)
	}
	mustPersonalStatus(t, a, personalGitRequest{Action: "unstage", Branch: "main", Path: "app.txt"})
	mustPersonalStatus(t, a, personalGitRequest{Action: "stage", Branch: "main", Path: "app.txt"})
	st := mustPersonalStatus(t, a, personalGitRequest{Action: "commit", Branch: "main", ExpectedHead: initial, Message: "Staged only", AuthorName: "Developer", AuthorEmail: "dev@kabiro.invalid"})
	if len(st.Files) != 1 || st.Files[0].Path != "extra.txt" {
		t.Fatalf("expected extra.txt to remain untracked: %+v", st)
	}
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "discard", Branch: "main", ExpectedHead: st.Head, Path: "extra.txt"})
	if len(st.Files) != 0 {
		t.Fatalf("discard untracked failed: %+v", st)
	}
	if base := mustPersonalStatus(t, a, personalGitRequest{Action: "status", Branch: "main", BaseSha: initial}); len(base.BaseFiles) != 1 || base.BaseFiles[0].Path != "app.txt" {
		t.Fatalf("baseFiles missing app.txt: %+v", base)
	}
	st = mustPersonalStatus(t, a, personalGitRequest{Action: "branch-create", Branch: "main", ExpectedHead: st.Head, TargetBranch: "feat/quick"})
	if st.Branch != "feat/quick" {
		t.Fatalf("branch-create failed: %+v", st)
	}
	commitFile(t, a.WorkspaceFolder, "app.txt", "wip\n")
	if st = mustPersonalStatus(t, a, personalGitRequest{Action: "stash-push", Branch: "main", ExpectedHead: st.Head, Message: "Quick WIP"}); len(st.Files) != 0 || len(st.Stashes) != 1 {
		t.Fatalf("stash-push failed: %+v", st)
	}
	if st = mustPersonalStatus(t, a, personalGitRequest{Action: "stash-pop", Branch: "main", ExpectedHead: st.Head}); len(st.Files) != 1 || len(st.Stashes) != 0 {
		t.Fatalf("stash-pop failed: %+v", st)
	}
}

func TestParentGitEnvironmentIsAnAllowlist(t *testing.T) {
	for k, v := range map[string]string{"KABIRO_CONNECTOR_TOKEN": "must-not-leak", "KABIRO_SECRET_GRANT": "must-not-leak", "GIT_DIR": "/attacker", "GIT_SSH_COMMAND": "touch /tmp/pwned", "LANG": "C"} {
		t.Setenv(k, v)
	}
	joined := strings.Join(HardenedGitEnvironment(), "\n")
	for _, f := range []string{"must-not-leak", "GIT_DIR=", "GIT_SSH_COMMAND"} {
		if strings.Contains(joined, f) {
			t.Fatalf("Parent Git inherited %q", f)
		}
	}
	for _, req := range []string{"GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ALLOW_PROTOCOL=file:http:https", "LANG=C"} {
		if !strings.Contains(joined, req) {
			t.Fatalf("Parent Git environment is missing %q", req)
		}
	}
	cred, cleanup, err := commitGitEnvironment(protocol.Message{Username: "user", Password: "secret"})
	must(t, err)
	defer cleanup()
	if j := strings.Join(cred, "\n"); strings.Contains(j, "must-not-leak") || !strings.Contains(j, "GIT_ASKPASS=") || !strings.Contains(j, "GIT_TERMINAL_PROMPT=0") {
		t.Fatalf("credentialed Git environment is wrong: %v", cred)
	}
}

func TestParentGitIgnoresRepositoryHooksAndFsmonitor(t *testing.T) {
	ws, msg := commitRepository(t)
	marker := filepath.Join(t.TempDir(), "executed")
	script := "#!/bin/sh\necho ran >> " + marker + "\nexit 0\n"
	hooks := filepath.Join(ws, ".git", "hooks")
	for _, name := range []string{"pre-commit", "commit-msg", "post-commit", "reference-transaction"} {
		must(t, os.WriteFile(filepath.Join(hooks, name), []byte(script), 0700))
	}
	fsmon := filepath.Join(t.TempDir(), "fsmonitor")
	must(t, os.WriteFile(fsmon, []byte(script), 0700))
	for _, args := range [][]string{{"config", "core.fsmonitor", fsmon}, {"config", "core.hooksPath", hooks}} {
		if out, err := WorkspaceGitCommand(context.Background(), ws, args...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}
	commitFile(t, ws, "app.txt", "implementation\n")
	_, err := PrepareCommit(context.Background(), ws, msg)
	must(t, err)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("repository-controlled program ran as the privileged Parent")
	}
}

func TestParentGitRejectsNonAdmittedRepositoryURLs(t *testing.T) {
	for _, dest := range []string{
		"--upload-pack=touch /tmp/pwned", "ext::sh -c touch% /tmp/pwned",
		"ssh://attacker.example/repository.git", "/local/path/repository",
		"https://user:secret@forge.example/repository.git",
	} {
		ws, msg := integrationFixture(t, false)
		msg.RepositoryURL = dest
		if _, err := PrepareCommit(context.Background(), ws, msg); err == nil || !strings.Contains(err.Error(), "admitted repository URL") {
			t.Fatalf("integration accepted %q: %v", dest, err)
		}
		msg.Action, msg.CommitSHA = "git-push", commitGit(t, ws, "rev-parse", "HEAD")
		if _, err := PushCommit(context.Background(), ws, msg); err == nil || !strings.Contains(err.Error(), "admitted repository URL") {
			t.Fatalf("push accepted %q: %v", dest, err)
		}
	}
}

func TestParentGitStopsWhenItsContextEnds(t *testing.T) {
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	realGit, err := exec.LookPath("git")
	must(t, err)
	dir := t.TempDir()
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = status ]; then exec sleep 30; fi\ndone\nexec "+realGit+" \"$@\"\n"), 0700))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	started := time.Now()
	if _, err := PrepareCommit(ctx, ws, msg); err == nil || time.Since(started) > 5*time.Second {
		t.Fatal("a hung Git process completed or ignored cancellation")
	}
}

func TestIntegrationCommitsExactParentsAndRecoversWithoutTouchingFiles(t *testing.T) {
	ws, msg := integrationFixture(t, false)
	sha, err := PrepareCommit(context.Background(), ws, msg)
	must(t, err)
	if commitGit(t, ws, "show", "-s", "--format=%P", sha) != msg.ExpectedSHA+" "+msg.MergeParentSHA {
		t.Fatal("wrong integrated ancestry")
	}
	commitFile(t, ws, "manual.txt", "retained later work\n")
	msg.Action = "git-observe-commit"
	if rec, err := PrepareCommit(context.Background(), ws, msg); err != nil || rec != sha || commitGit(t, ws, "status", "--porcelain") != "?? manual.txt" {
		t.Fatalf("did not recover exact merge cleanly: %s, %v", rec, err)
	}
	msg.MergeParentSHA = strings.Repeat("a", 40)
	if _, err := PrepareCommit(context.Background(), ws, msg); err == nil {
		t.Fatal("accepted a different integration parent")
	}
}

func TestIntegrationConflictsRemainForExistingImplementer(t *testing.T) {
	ws, msg := integrationFixture(t, true)
	if _, err := PrepareCommit(context.Background(), ws, msg); err == nil || err.Error() != "integration has conflicts" {
		t.Fatalf("expected a retained conflict: %v", err)
	}
	if commitGit(t, ws, "rev-parse", "HEAD") != msg.ExpectedSHA || commitGit(t, ws, "rev-parse", "MERGE_HEAD") != msg.MergeParentSHA {
		t.Fatal("conflict changed HEAD or lost MERGE_HEAD")
	}
	msg.Action = "git-observe-commit"
	if _, err := PrepareCommit(context.Background(), ws, msg); err == nil {
		t.Fatal("observation repeated an unfinished merge")
	}
	commitFile(t, ws, "app.txt", "both intentions resolved\n")
	msg.Action = "git-prepare-commit"
	_, err := PrepareCommit(context.Background(), ws, msg)
	must(t, err)
}

func TestIntegrationRejectsDirtySourceAndUnadmittedMerge(t *testing.T) {
	ws, msg := integrationFixture(t, false)
	commitFile(t, ws, "manual.txt", "do not include\n")
	if _, err := PrepareCommit(context.Background(), ws, msg); err == nil || err.Error() != "integration requires a clean checkout" {
		t.Fatalf("accepted dirty integration: %v", err)
	}
	ws, msg = integrationFixture(t, true)
	_, _ = PrepareCommit(context.Background(), ws, msg)
	msg.Action, msg.MergeParentSHA = "git-prepare-commit", ""
	if _, err := PrepareCommit(context.Background(), ws, msg); err == nil || err.Error() != "an ordinary commit cannot accept an unadmitted merge" {
		t.Fatalf("accepted unadmitted merge: %v", err)
	}
}

func TestDevelopmentComputeCannotInitializeMissingCanonicalSource(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	err := CheckoutProject(context.Background(), protocol.Assignment{WorkspaceFolder: filepath.Join(t.TempDir(), "project"), PreserveWorkspace: true, RepositoryURL: "https://example.invalid/owned.git"})
	if err == nil || err.Error() != "canonical Workspace source is not initialized" {
		t.Fatalf("missing source must fail before any clone: %v", err)
	}
}
