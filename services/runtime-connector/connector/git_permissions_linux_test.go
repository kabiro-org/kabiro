package connector

import (
	"context"
	"encoding/pem"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func chownTree1000(t *testing.T, root string) {
	t.Helper()
	must(t, filepath.WalkDir(root, func(p string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(p, 1000, 1000)
	}))
}

func assertTreeOwnedBy1000(t *testing.T, root string) {
	t.Helper()
	must(t, filepath.WalkDir(root, func(name string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := os.Lstat(name)
		if err != nil {
			return err
		}
		st := info.Sys().(*syscall.Stat_t)
		if st.Uid != 1000 || st.Gid != 1000 || st.Mode&07000 != 0 {
			t.Errorf("owned native Source metadata changed: %s uid=%d gid=%d mode=%#o", name, st.Uid, st.Gid, st.Mode)
		}
		return nil
	}))
}

func assertBundleExportable(t *testing.T, workspace, tempDir string) {
	t.Helper()
	source, err := workspacefiles.Open(workspace)
	must(t, err)
	defer source.Close()
	archive, err := os.CreateTemp(tempDir, "source-")
	must(t, err)
	defer archive.Close()
	if _, err := source.ExportBundle(archive); err != nil {
		t.Fatalf("normal native checkout prevented a complete Source checkpoint: %v", err)
	}
}

func newPublicRoot(t *testing.T, prefix string) (string, string) {
	t.Helper()
	root, err := os.MkdirTemp("", prefix)
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(root) })
	must(t, os.Chmod(root, 0755))
	ws := filepath.Join(root, "project")
	must(t, os.Mkdir(ws, 0755))
	return root, ws
}

func TestOwnedNativeGitRetainsProcessGroupAndDevelopmentUser(t *testing.T) {
	cmd := workspaceGitCommand(gitops.WithNativeCommitGit(t.Context(), true), "/workspace/project", "status")
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.Setpgid || cmd.Cancel == nil || cmd.WaitDelay == 0 {
		t.Fatal("native Source Git lost assigned-process cancellation or bounded pipe ownership")
	}
	if os.Geteuid() == 0 {
		if u := cmd.SysProcAttr.Credential; u == nil || u.Uid != 1000 || u.Gid != 1000 || len(u.Groups) != 0 {
			t.Fatal("native Source Git lost its development UID/GID")
		}
	}
}

func TestNativeCheckoutRefreshKeepsGitMetadataOwnedByDevelopmentUser(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	root, ws := newPublicRoot(t, "kabiro-owned-native-git-")
	git := func(args ...string) {
		t.Helper()
		if out, err := hardenedGitCommand(context.Background(), ws, nil, args...).CombinedOutput(); err != nil {
			t.Fatalf("owned native Git initialization: %v: %s", err, out)
		}
	}
	git("init", "--initial-branch=main")
	git("config", "user.name", "Owned native Source")
	git("config", "user.email", "owned@example.invalid")
	git("config", "kabiro.repositoryIdentity", "owned-native-source")
	git("remote", "add", "origin", "https://example.invalid/old.git")
	commitFile(t, ws, "app.txt", "dirty retained Source\n")
	git("add", "app.txt")
	git("commit", "-m", "Owned native seed")
	chownTree1000(t, ws)
	ca := Assignment{WorkspaceFolder: ws, PreserveWorkspace: true, RepositoryIdentity: "owned-native-source", RepositoryURL: "https://example.invalid/current.git"}
	ca.SetNativeActorUID("owned-native-actor")
	must(t, checkoutProject(context.Background(), ca))
	if info, err := os.Lstat(filepath.Join(ws, ".git", "config")); err != nil || info.Sys().(*syscall.Stat_t).Uid != 1000 || info.Sys().(*syscall.Stat_t).Gid != 1000 {
		t.Fatal("native Parent replaced canonical Git metadata with another owner's file")
	}
	if origin, err := personalGitCommand(context.Background(), ws, "remote", "get-url", "origin"); err != nil || strings.TrimSpace(origin) != "https://example.invalid/current.git" {
		t.Fatal("native origin was not refreshed")
	}
	base, err := personalGitCommand(context.Background(), ws, "rev-parse", "HEAD")
	must(t, err)
	commitFile(t, ws, "app.txt", "owned native implementation\n")
	a := Assignment{WorkspaceFolder: ws}
	a.SetNativeActorUID("owned-native-actor")
	msg := Message{Action: "git-prepare-commit", OperationID: "owned-native-commit", ExpectedSHA: strings.TrimSpace(base), CommitMessage: "Owned native implementation", AuthorName: "Kabiro", AuthorEmail: "owned@example.invalid"}
	res := handleParentOperation(context.Background(), a, msg)
	if res.Error != "" || !validCommitSHA(res.CommitSHA) {
		t.Fatalf("native commit was not confirmed: %s", res.Error)
	}
	msg.Action = "git-observe-commit"
	if rec := handleParentOperation(context.Background(), a, msg); rec.Error != "" || rec.CommitSHA != res.CommitSHA {
		t.Fatal("native commit observation did not retain the same exact operation")
	}
	msg.Action, msg.OperationID, msg.ExpectedSHA = "git-prepare-integration", "owned-incomplete-native-integration", res.CommitSHA
	if ref := handleParentOperation(context.Background(), a, msg); ref.Error != "integration intent is incomplete" {
		t.Fatal("an incomplete native integration changed retained Source")
	}
	assertTreeOwnedBy1000(t, ws)
	if !t.Failed() {
		assertBundleExportable(t, ws, root)
	}
}

func TestParentCommitKeepsCanonicalGitReadable(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	if os.Getenv("KABIRO_GIT_PERMISSIONS_FIXTURE") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestParentCommitKeepsCanonicalGitReadable$", "-test.v")
		cmd.Env = append(os.Environ(), "KABIRO_GIT_PERMISSIONS_FIXTURE=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("canonical Git permission fixture failed: %v: %s", err, out)
		}
		return
	}
	syscall.Umask(0022)
	root, ws := newPublicRoot(t, "kabiro-owned-git-permissions-")
	commitGit(t, ws, "init", "--initial-branch=main")
	commitGit(t, ws, "config", "user.name", "Owned source initializer")
	commitGit(t, ws, "config", "user.email", "owned@kabiro.local")
	commitGit(t, ws, "config", "commit.gpgsign", "false")
	commitFile(t, ws, "app.txt", "base\n")
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Owned canonical source")
	base := commitGit(t, ws, "rev-parse", "HEAD")
	commitGit(t, ws, "checkout", "--detach", base)
	chownTree1000(t, ws)
	readAsDev := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "safe.directory=" + ws, "-C", ws}, args...)...)
		cmd.Env = append(os.Environ(), "HOME="+root, "XDG_CONFIG_HOME="+filepath.Join(root, ".config"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null")
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000}}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("canonical Git became unreadable to the actual development UID: %v: %s", err, out)
		}
		return string(out)
	}
	readAsDev("status", "--porcelain")
	syscall.Umask(0077)
	commitFile(t, ws, "app.txt", "implementation\n")
	msg := Message{Action: "git-prepare-commit", OperationID: "owned-canonical-git-permissions", ExpectedSHA: base, CommitMessage: "Owned implementation", AuthorName: "Kabiro", AuthorEmail: "owned@kabiro.local"}
	commit, err := prepareCommit(context.Background(), ws, msg)
	must(t, err)
	readAsDev("rev-parse", "--verify", "HEAD")
	readAsDev("status", "--porcelain")
	if got := readAsDev("show", "HEAD:app.txt"); got != "implementation\n" {
		t.Fatalf("canonical committed source differs: %q", got)
	}
	msg.Action = "git-observe-commit"
	if rec, err := prepareCommit(context.Background(), ws, msg); err != nil || rec != commit {
		t.Fatalf("same native commit recovery changed identity: %s: %v", rec, err)
	}
	priv := filepath.Join(root, "private-runtime-grant")
	must(t, os.WriteFile(priv, []byte("owned-private-fixture"), 0666))
	if info, err := os.Stat(priv); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("the private bootstrap umask changed: %v", err)
	}
}

func TestParentIntegrationKeepsTrackedSourceOwnedByDeveloper(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	if os.Getenv("KABIRO_INTEGRATION_PERMISSIONS_FIXTURE") != "1" {
		child := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$", "-test.v")
		child.Env = append(os.Environ(), "KABIRO_INTEGRATION_PERMISSIONS_FIXTURE=1")
		if out, err := child.CombinedOutput(); err != nil {
			t.Fatalf("integration ownership fixture failed: %v\n%s", err, out)
		}
		return
	}
	syscall.Umask(0022)
	ws, msg := integrationFixture(t, false)
	must(t, os.Chmod(filepath.Dir(ws), 0755))
	commitGit(t, ws, "checkout", "main")
	must(t, os.Mkdir(filepath.Join(ws, "new-source"), 0755))
	commitFile(t, ws, "new-source/app.txt", "integrated source\n")
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "New source directory")
	msg.MergeParentSHA = commitGit(t, ws, "rev-parse", "HEAD")
	commitGit(t, ws, "checkout", msg.Branch)
	commitGit(t, ws, "config", "kabiro.repositoryIdentity", "owned-integration")
	commitGit(t, ws, "remote", "add", "origin", msg.RepositoryURL)
	chownTree1000(t, ws)
	priv := filepath.Join(ws, ".git", "kabiro-opencode.db")
	must(t, os.WriteFile(priv, []byte("private native session"), 0600))
	syscall.Umask(0077)
	sha, err := prepareCommit(context.Background(), ws, msg)
	must(t, err)
	dev := func(script string, args ...string) {
		t.Helper()
		child := exec.Command("sh", append([]string{"-ec", script, "owned-source"}, args...)...)
		child.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000}}
		if out, err := child.CombinedOutput(); err != nil {
			t.Fatalf("integrated source is unusable by the actual developer: %v\n%s", err, out)
		}
	}
	dev(`test "$(cat "$1")" = "integrated source"; printf "later manual edit\n" > "$1"; printf "new file\n" > "$2"`,
		filepath.Join(ws, "new-source", "app.txt"), filepath.Join(ws, "new-source", "manual.txt"))
	for _, name := range []string{"new-source", "new-source/app.txt", "other.txt"} {
		if info, err := os.Stat(filepath.Join(ws, name)); err != nil || info.Sys().(*syscall.Stat_t).Uid != 1000 {
			t.Fatalf("Kabiro left tracked source owned by another user: %s: %v, %v", name, info, err)
		}
	}
	name := filepath.Join(ws, "new-source", "app.txt")
	repl := filepath.Join(ws, "new-source", "owned-root-replacement")
	must(t, os.WriteFile(repl, []byte("retained manual bytes\n"), 0600))
	must(t, os.Rename(repl, name))
	privDir := filepath.Join(ws, "private-untracked")
	must(t, os.Mkdir(privDir, 0700))
	must(t, os.WriteFile(filepath.Join(privDir, "credential"), []byte("private"), 0600))
	msg.Action = "git-observe-commit"
	if rec, err := prepareCommit(context.Background(), ws, msg); err != nil || rec != sha {
		t.Fatalf("exact commit observation failed: %s, %v", rec, err)
	}
	if info, err := os.Stat(name); err != nil || info.Sys().(*syscall.Stat_t).Uid != 0 {
		t.Fatal("commit observation changed later file ownership")
	}
	orig, err := os.Stat(ws)
	must(t, err)
	must(t, checkoutProject(context.Background(), Assignment{WorkspaceFolder: ws, PreserveWorkspace: true, RepositoryIdentity: "owned-integration", RepositoryURL: msg.RepositoryURL, Revision: sha}))
	dev(`test "$(cat "$1")" = "retained manual bytes"; printf "readable and writable\n" > "$1"`, name)
	if commitGit(t, ws, "rev-parse", "HEAD") != sha {
		t.Fatal("ownership preparation changed the exact submitted commit")
	}
	if cur, err := os.Stat(ws); err != nil || !os.SameFile(orig, cur) {
		t.Fatal("ownership preparation replaced canonical Source")
	}
	if info, err := os.Stat(priv); err != nil || info.Mode().Perm() != 0600 || info.Sys().(*syscall.Stat_t).Uid != 0 {
		t.Fatal("ownership preparation changed private native Session data")
	}
	if info, err := os.Stat(privDir); err != nil || info.Mode().Perm() != 0700 || info.Sys().(*syscall.Stat_t).Uid != 0 {
		t.Fatal("ownership preparation changed untracked private data")
	}
	grant := filepath.Join(filepath.Dir(ws), "private-runtime-grant")
	must(t, os.WriteFile(grant, []byte("private"), 0666))
	if info, err := os.Stat(grant); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("integration changed the process-wide private umask")
	}
}

func TestTrackedSourceOwnershipDoesNotFollowPrivateLinkTargets(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	for _, kind := range []string{"symlink", "parent-symlink", "hardlink"} {
		t.Run(kind, func(t *testing.T) {
			ws, _ := commitRepository(t)
			priv := filepath.Join(t.TempDir(), "private")
			must(t, os.WriteFile(priv, []byte("private source fixture"), 0600))
			target := filepath.Join(ws, "app.txt")
			if kind == "parent-symlink" {
				must(t, os.Mkdir(filepath.Join(ws, "nested"), 0755))
				target = filepath.Join(ws, "nested", "private")
				commitFile(t, ws, "nested/private", "tracked\n")
				commitGit(t, ws, "add", "-A")
				must(t, os.RemoveAll(filepath.Dir(target)))
				must(t, os.Symlink(filepath.Dir(priv), filepath.Dir(target)))
			} else {
				must(t, os.Remove(target))
				link := os.Symlink
				if kind == "hardlink" {
					link = os.Link
				}
				must(t, link(priv, target))
			}
			must(t, os.Chown(ws, 1000, 1000))
			if err := ensureTrackedWorkspaceOwnership(context.Background(), ws); (kind == "hardlink") != (err != nil) {
				t.Fatalf("unexpected protected tracked-source result: %v", err)
			}
			if info, err := os.Stat(priv); err != nil || info.Mode().Perm() != 0600 || info.Sys().(*syscall.Stat_t).Uid != 0 {
				t.Fatal("tracked Source ownership widened a private link target")
			}
		})
	}
}

func TestCanonicalGitPreparationRestoresReadabilityWithoutReset(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	root, ws := newPublicRoot(t, "kabiro-owned-existing-git-")
	commitGit(t, ws, "init", "--initial-branch=main")
	commitGit(t, ws, "config", "user.name", "Owned canonical source")
	commitGit(t, ws, "config", "user.email", "owned@kabiro.local")
	commitGit(t, ws, "config", "commit.gpgsign", "false")
	commitGit(t, ws, "config", "kabiro.repositoryIdentity", "owned-project")
	commitGit(t, ws, "remote", "add", "origin", "https://example.invalid/owned.git")
	commitFile(t, ws, "app.txt", "retained source\n")
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Owned source")
	head := commitGit(t, ws, "rev-parse", "HEAD")
	commitGit(t, ws, "checkout", "--detach", head)
	chownTree1000(t, ws)
	meta := filepath.Join(ws, ".git")
	headPath := filepath.Join(meta, "HEAD")
	content, err := os.ReadFile(headPath)
	must(t, err)
	repl := filepath.Join(meta, "owned-private-HEAD")
	must(t, os.WriteFile(repl, content, 0600))
	must(t, os.Rename(repl, headPath))
	objDir := filepath.Join(meta, "objects", head[:2])
	obj := filepath.Join(objDir, head[2:])
	must(t, os.Chown(objDir, 0, 0))
	must(t, os.Chmod(objDir, 0700))
	must(t, os.Chown(obj, 0, 0))
	must(t, os.Chmod(obj, 0400))
	priv := filepath.Join(meta, "kabiro-opencode.db")
	must(t, os.WriteFile(priv, []byte("owned-private-session-fixture"), 0600))
	commitFile(t, ws, "app.txt", "retained uncommitted edit\n")
	orig, err := os.Stat(ws)
	must(t, err)
	read := func() ([]byte, error) {
		cmd := exec.Command("git", "-c", "safe.directory="+ws, "-C", ws, "status", "--porcelain")
		cmd.Env = append(os.Environ(), "HOME="+root, "XDG_CONFIG_HOME="+filepath.Join(root, ".config"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null")
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000}}
		return cmd.CombinedOutput()
	}
	if _, err := read(); err == nil {
		t.Fatal("the historical root-private HEAD must reproduce the real development failure")
	}
	must(t, checkoutProject(context.Background(), Assignment{WorkspaceFolder: ws, PreserveWorkspace: true, RepositoryIdentity: "owned-project", RepositoryURL: "https://example.invalid/owned.git", Revision: head}))
	if out, err := read(); err != nil || string(out) != " M app.txt\n" {
		t.Fatalf("canonical startup did not restore Git reads while preserving manual work: %v: %s", err, out)
	}
	if commitGit(t, ws, "rev-parse", "HEAD") != head {
		t.Fatal("canonical preparation changed the exact retained HEAD")
	}
	if after, err := os.Stat(ws); err != nil || !os.SameFile(orig, after) {
		t.Fatal("canonical Source directory identity changed")
	}
	if info, err := os.Stat(priv); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("private OpenCode history permissions changed")
	}
}

func TestCanonicalGitReadabilityRejectsPrivateLinkTargets(t *testing.T) {
	for _, kind := range []string{"symlink", "hardlink"} {
		t.Run(kind, func(t *testing.T) {
			ws, _ := commitRepository(t)
			commitGit(t, ws, "config", "kabiro.repositoryIdentity", "owned-project")
			commitGit(t, ws, "remote", "add", "origin", "https://example.invalid/owned.git")
			priv := filepath.Join(t.TempDir(), "private-runtime-grant")
			must(t, os.WriteFile(priv, []byte("owned-private-fixture"), 0600))
			dir := filepath.Join(ws, ".git", "objects", "ff")
			must(t, os.MkdirAll(dir, 0755))
			link := os.Link
			if kind == "symlink" {
				link = os.Symlink
			}
			must(t, link(priv, filepath.Join(dir, "owned-private-link")))
			if checkoutProject(context.Background(), Assignment{WorkspaceFolder: ws, PreserveWorkspace: true, RepositoryIdentity: "owned-project", RepositoryURL: "https://example.invalid/owned.git"}) == nil {
				t.Fatal("canonical preparation admitted a link to private data")
			}
			if info, err := os.Stat(priv); err != nil || info.Mode().Perm() != 0600 {
				t.Fatal("canonical preparation widened private link target permissions")
			}
		})
	}
}

func TestNativeIntegrationAndPushKeepCredentialsOutsideSource(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	root, ws := newPublicRoot(t, "kabiro-native-remote-proof-")
	privScratch := filepath.Join(root, "parent-private")
	must(t, os.Mkdir(privScratch, 0700))
	t.Setenv("TMPDIR", privScratch)
	t.Setenv("NO_PROXY", "127.0.0.1,localhost")
	t.Setenv("no_proxy", "127.0.0.1,localhost")
	devOwned := false
	git := func(dir string, args ...string) string {
		t.Helper()
		cmd := hardenedGitCommand(context.Background(), dir, nil, args...)
		if dir == ws && devOwned {
			cmd = workspaceGitCommand(gitops.WithNativeCommitGit(context.Background(), true), dir, args...)
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("owned Git: %v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git(ws, "init", "--initial-branch=main")
	git(ws, "config", "user.name", "Owned")
	git(ws, "config", "user.email", "owned@example.invalid")
	commitFile(t, ws, "app.txt", "seed\n")
	git(ws, "add", "-A")
	git(ws, "commit", "-m", "seed")
	git(ws, "checkout", "-b", "ticket")
	commitFile(t, ws, "app.txt", "ticket implementation\n")
	git(ws, "add", "-A")
	git(ws, "commit", "-m", "ticket")
	expected := git(ws, "rev-parse", "HEAD")
	git(ws, "checkout", "main")
	commitFile(t, ws, "other.txt", "integrated source\n")
	commitFile(t, ws, ".gitattributes", "other.txt filter=owned\n")
	git(ws, "add", "-A")
	git(ws, "commit", "-m", "upstream")
	parent := git(ws, "rev-parse", "HEAD")
	git(ws, "checkout", "ticket")
	remote := filepath.Join(root, "remote.git")
	git("", "clone", "--bare", "--no-hardlinks", "--", ws, remote)
	git(remote, "config", "http.receivepack", "true")
	backend := &cgi.Handler{Path: filepath.Join(git("", "--exec-path"), "git-http-backend"), Env: []string{"GIT_PROJECT_ROOT=" + root, "GIT_HTTP_EXPORT_ALL=1", "REMOTE_USER=owned"}}
	var authenticated, pushes atomic.Int64
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != "owned" || p != "owned-private-native-password" {
			w.Header().Set("WWW-Authenticate", `Basic realm="owned"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		authenticated.Add(1)
		if strings.HasPrefix(r.URL.Path, "/redirect.git/") {
			http.Redirect(w, r, "/remote.git/"+strings.TrimPrefix(r.URL.Path, "/redirect.git/")+"?"+r.URL.RawQuery, http.StatusFound)
			return
		}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/git-receive-pack") {
			pushes.Add(1)
		}
		backend.ServeHTTP(w, r)
	}))
	defer srv.Close()
	ca := filepath.Join(root, "ca.pem")
	must(t, os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0600))
	t.Setenv("GIT_SSL_CAINFO", ca)
	t.Setenv("KABIRO_CONNECTOR_TOKEN", "owned-private-parent-capability")
	proof, filter := filepath.Join(ws, ".git", "filter-proof"), filepath.Join(root, "filter")
	must(t, os.WriteFile(filter, []byte("#!/bin/sh\nprintf '%s:%s:%s\\n' \"$(id -u)\" \"${KABIRO_GIT_PASSWORD-unset}\" \"${KABIRO_CONNECTOR_TOKEN-unset}\" >> '"+proof+"'\ncat\n"), 0755))
	git(ws, "config", "filter.owned.smudge", filter)
	git(ws, "config", "filter.owned.clean", "cat")
	chownTree1000(t, ws)
	devOwned = true
	a := Assignment{WorkspaceFolder: ws}
	a.SetNativeActorUID("owned-native-actor")
	msg := Message{Action: "git-prepare-integration", OperationID: "owned-native-integration", ExpectedSHA: expected, MergeParentSHA: parent, RepositoryURL: srv.URL + "/remote.git", Branch: "ticket", Username: "owned", Password: "owned-private-native-password", CommitMessage: "Integrate owned upstream", AuthorName: "Kabiro", AuthorEmail: "owned@example.invalid"}
	res := handleParentOperation(context.Background(), a, msg)
	if res.Error != "" || !validCommitSHA(res.CommitSHA) {
		t.Fatalf("native integration: %s", res.Error)
	}
	if git(ws, "show", "-s", "--format=%P", res.CommitSHA) != expected+" "+parent {
		t.Fatal("native integration lost its exact parents")
	}
	if obs, err := os.ReadFile(proof); err != nil || strings.TrimSpace(string(obs)) != "1000:unset:unset" || authenticated.Load() == 0 {
		t.Fatalf("Project filter received privileged identity/credentials or skipped TLS: %q, %v", obs, err)
	}
	for _, failure := range []string{"credentials", "trust", "redirect"} {
		blocked := msg
		blocked.OperationID, blocked.ExpectedSHA = "owned-native-refused-"+failure, res.CommitSHA
		switch failure {
		case "credentials":
			blocked.Password = "owned-wrong-password"
		case "redirect":
			blocked.RepositoryURL = srv.URL + "/redirect.git"
		default:
			t.Setenv("GIT_SSL_CAINFO", filepath.Join(root, "absent-ca.pem"))
		}
		if ref := handleParentOperation(context.Background(), a, blocked); ref.Error != "integration source could not be fetched" {
			t.Fatalf("native integration relaxed %s: %s", failure, ref.Error)
		}
		t.Setenv("GIT_SSL_CAINFO", ca)
		if git(ws, "rev-parse", "HEAD") != res.CommitSHA {
			t.Fatal("refused native fetch changed retained HEAD")
		}
	}
	commitFile(t, ws, "later-private.txt", "retained later work\n")
	must(t, os.Chown(filepath.Join(ws, "later-private.txt"), 1000, 1000))
	msg.Action = "git-observe-commit"
	if rec := handleParentOperation(context.Background(), a, msg); rec.Error != "" || rec.CommitSHA != res.CommitSHA {
		t.Fatal("exact native integration recovery failed")
	}
	msg.Action, msg.CommitSHA = "git-push", res.CommitSHA
	if pushed := handleParentOperation(context.Background(), a, msg); pushed.Error != "" || pushed.RemoteSHA != res.CommitSHA || pushes.Load() != 1 {
		t.Fatalf("native push failed: %s pushes=%d", pushed.Error, pushes.Load())
	}
	if pushed := handleParentOperation(context.Background(), a, msg); pushed.Error != "" || pushed.RemoteSHA != res.CommitSHA || pushes.Load() != 1 {
		t.Fatal("native push observation failed or replayed")
	}
	if git(ws, "status", "--porcelain") != "?? later-private.txt" {
		t.Fatal("native integration/push discarded later work")
	}
	assertTreeOwnedBy1000(t, ws)
	assertBundleExportable(t, ws, root)
	if entries, err := os.ReadDir(privScratch); err != nil || len(entries) != 0 {
		t.Fatalf("Parent-private Git/askpass scratch was retained: %v", err)
	}
}
