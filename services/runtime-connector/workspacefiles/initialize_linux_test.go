package workspacefiles

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	must   = testutil.Must
	check  = testutil.Check
	checkf = testutil.Checkf
)

func commitTestFiles(t *testing.T, repo string, files map[string]string, message string) string {
	t.Helper()
	for name, content := range files {
		must(t, os.WriteFile(filepath.Join(repo, name), []byte(content), 0644))
	}
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", message}} {
		_, err := initGit(context.Background(), repo, args...)
		must(t, err)
	}
	rev, err := initGit(context.Background(), repo, "rev-parse", "HEAD")
	must(t, err)
	return rev
}

func initTestRepoAt(t *testing.T, repo string, files map[string]string) string {
	t.Helper()
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "Fixture"}, {"config", "user.email", "fixture@kabiro.invalid"}} {
		_, err := initGit(context.Background(), repo, args...)
		must(t, err)
	}
	return commitTestFiles(t, repo, files, "Source fixture")
}

func publicTempDir(t *testing.T, prefix string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", prefix)
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	must(t, os.Chmod(dir, 0755))
	return dir
}

func assertNoCloneURLLeak(t *testing.T, canonical, repoURL string) {
	t.Helper()
	must(t, filepath.WalkDir(filepath.Join(canonical, ".git"), func(name string, entry os.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() {
			if b, e := os.ReadFile(name); e == nil && strings.Contains(string(b), repoURL) {
				t.Errorf("clone-only URL leaked: %s", name)
			}
		}
		return err
	}))
}

func chownTree(t *testing.T, root string) {
	t.Helper()
	if os.Geteuid() == 0 {
		must(t, filepath.WalkDir(root, func(p string, _ os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			return os.Lchown(p, 1000, 1000)
		}))
	}
}

func initializerFixture(t *testing.T) (string, Initialization) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("native initializer ownership requires root")
	}
	repo := t.TempDir()
	rev := initTestRepoAt(t, repo, map[string]string{"source.txt": "original"})
	return t.TempDir(), Initialization{WorkspaceID: "workspace-a", ProjectID: "project-a", Revision: rev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/project.git"}
}

func TestSourceInitializationLifecycleIdentityAndEnvScrub(t *testing.T) {
	for i, v := range []string{
		"http://192.168.139.2:3000/source", "http://10.0.0.2:3000/source", "http://172.20.0.2:3000/source", "http://127.0.0.1:3000/source", "http://[fd00::2]:3000/source",
		"http://8.8.8.8/source", "http://example.com/source", "http://169.254.169.254/source", "http://0.0.0.0/source", "http://[::]/source", "http://[ff02::1]/source",
		"http://secret@192.168.139.2/source", "http://192.168.139.2/\nsource", "ext::touch /tmp/bypass", "ssh://forge.kabiro.invalid/project", "https://secret@forge.kabiro.invalid/project", "https://forge.kabiro.invalid/\nproject",
	} {
		check(t, repositoryurl.Valid(v) == (i < 5), v)
	}

	parent, ctx, repo := t.TempDir(), context.Background(), t.TempDir()
	rev := initTestRepoAt(t, repo, map[string]string{"source.txt": "verified-content"})
	intent := Initialization{WorkspaceID: "ws-atomic", ProjectID: "proj-atomic", Revision: rev, RepositoryURL: "file://" + repo, OriginURL: "https://kabiro.example/atomic.git", Branch: "main"}
	must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid()))
	srcFile := filepath.Join(parent, "project", "source.txt")
	must(t, os.WriteFile(srcFile, []byte("dirty private Source"), 0600))
	must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid()))
	c, _ := os.ReadFile(srcFile)
	_, pubErr := os.Lstat(filepath.Join(parent, ".kabiro-source-init-"+intent.WorkspaceID, "published"))
	must(t, os.RemoveAll(filepath.Join(parent, "project")))
	missErr := initialize(ctx, parent, intent, os.Geteuid(), os.Getegid())
	check(t, ValidateActorSourceIdentity(t.TempDir()) != nil && string(c) == "dirty private Source" && pubErr == nil && InitializeActor(ctx, parent, intent) != nil && missErr != nil && strings.Contains(missErr.Error(), "original Actor Source is missing"), missErr)

	t.Run("git-env-scrub", func(t *testing.T) {
		dir := t.TempDir()
		git := filepath.Join(dir, "git")
		must(t, os.WriteFile(git, []byte("#!/bin/sh\n/usr/bin/env -0 > \"$0.env\"\nprintf '%s\\n' \"$GIT_CONFIG_VALUE_0\" >&2\nexit 128\n"), 0700))
		t.Setenv("PATH", dir+":/usr/bin:/bin")
		scrubbed := []string{"GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM", "GIT_TEMPLATE_DIR", "GIT_ASKPASS", "GIT_SSL_NO_VERIFY", "KABIRO_CONNECTOR_TOKEN"}
		kept := []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH"}
		for _, k := range scrubbed {
			t.Setenv(k, "untrusted-"+k)
		}
		for _, k := range kept {
			t.Setenv(k, "kept-"+k)
		}
		t.Setenv("GIT_CONFIG_GLOBAL", "/untrusted/global")
		for _, args := range [][]string{{"clone", "--no-checkout", "--", "https://forge.kabiro.invalid/owned.git", "/owned/staging"}, {"config", "--local", "--get", "kabiro.repositoryIdentity"}, {"checkout", "--detach", strings.Repeat("a", 40)}} {
			_, err := initGit(t.Context(), "", args...)
			raw, _ := os.ReadFile(git + ".env")
			env := map[string]string{}
			for _, e := range strings.Split(string(raw), "\x00") {
				if k, v, ok := strings.Cut(e, "="); ok {
					env[k] = v
				}
			}
			check(t, err != nil && err.Error() == "source checkout preparation failed" && env["GIT_CONFIG_NOSYSTEM"] == "1" && env["GIT_CONFIG_GLOBAL"] == "/dev/null" && env["GIT_TERMINAL_PROMPT"] == "0", err)
			for _, k := range scrubbed {
				_, ok := env[k]
				check(t, !ok, k)
			}
			for _, k := range kept {
				check(t, env[k] == "kept-"+k, k)
			}
		}
	})

	t.Run("root-initializer-guards", func(t *testing.T) {
		p, in := initializerFixture(t)
		must(t, initialize(ctx, p, in, 1000, 1000))
		canon := filepath.Join(p, "project")
		var info unix.Stat_t
		must(t, os.WriteFile(filepath.Join(canon, "source.txt"), []byte("human edit"), 0644))
		must(t, initialize(ctx, p, in, 1000, 1000))
		c, _ := os.ReadFile(filepath.Join(canon, "source.txt"))
		origin, oErr := initGit(ctx, canon, "remote", "get-url", "origin")
		check(t, unix.Stat(canon, &info) == nil && info.Uid == 1000 && info.Gid == 1000 && string(c) == "human edit" && oErr == nil && origin == in.OriginURL, "retain")
		assertNoCloneURLLeak(t, canon, in.RepositoryURL)
		in.RepositoryURL, in.OriginURL = "http://192.168.139.2:3000/internal/workspace-source/owned", "http://192.168.139.2:3001/kabiro/project.git"
		must(t, initialize(ctx, p, in, 1000, 1000))
		in.ProjectID = "another-project"
		check(t, initialize(ctx, p, in, 1000, 1000) != nil, "unrelated")

		p2, in2 := initializerFixture(t)
		in2.Branch = "main"
		must(t, initialize(ctx, p2, in2, 1000, 1000))
		br, e1 := initGit(ctx, filepath.Join(p2, "project"), "symbolic-ref", "--short", "HEAD")
		up, e2 := initGit(ctx, filepath.Join(p2, "project"), "rev-parse", "--abbrev-ref", "@{upstream}")
		check(t, e1 == nil && br == "main" && e2 == nil && up == "origin/main", br, up)

		p3, in3 := initializerFixture(t)
		in3.Revision = strings.Repeat("a", 40)
		e3a := initialize(ctx, p3, in3, 1000, 1000)
		_, stErr := os.Stat(filepath.Join(p3, "project"))
		in3.RepositoryURL += "/unused"
		e3b := initialize(ctx, p3, in3, 1000, 1000)
		in3.ProjectID = "other-project"
		check(t, e3a != nil && os.IsNotExist(stErr) && e3b != nil && !strings.Contains(e3b.Error(), "staging identity") && initialize(ctx, p3, in3, 1000, 1000) != nil, e3b)

		p4, in4 := initializerFixture(t)
		cCtx, cancel := context.WithCancel(ctx)
		cancel()
		e4 := initialize(cCtx, p4, in4, 1000, 1000)
		entries, _ := os.ReadDir(p4)
		p5, in5 := initializerFixture(t)
		must(t, os.Symlink(t.TempDir(), filepath.Join(p5, "project")))
		check(t, e4 == context.Canceled && len(entries) == 0 && initialize(ctx, p5, in5, 1000, 1000) != nil, "cancel/symlinks")
	})
}

func TestSourceInitializationCloneDepthAndReconcile(t *testing.T) {
	ctx, repo := context.Background(), filepath.Join(publicTempDir(t, "kabiro-hist-repo-"), "origin")
	must(t, os.Mkdir(repo, 0755))
	firstRev := initTestRepoAt(t, repo, map[string]string{".gitignore": "node_modules/\n", "source.txt": "v0", "package-lock.json": `{"v":1}`})
	_ = commitTestFiles(t, repo, map[string]string{"source.txt": "v2"}, "v2")
	tipRev := commitTestFiles(t, repo, map[string]string{"source.txt": "v3"}, "v3")
	_, err := initGit(ctx, repo, "checkout", "-b", "feature/side")
	must(t, err)
	sideRev := commitTestFiles(t, repo, map[string]string{"source.txt": "side", "package-lock.json": `{"v":3}`}, "side")
	_, err = initGit(ctx, repo, "checkout", "main")
	must(t, err)

	for _, tc := range []struct {
		name, rev, branch, want  string
		shallow, wantShallowFile bool
	}{
		{"tip-detached", tipRev, "", "v3", false, false}, {"tip-branch", tipRev, "main", "v3", false, false},
		{"deep-history", firstRev, "", "v0", false, false}, {"side-branch-fallback", sideRev, "", "side", false, false},
		{"shallow-tip", tipRev, "", "v3", true, true}, {"shallow-fallback", firstRev, "", "v0", true, false},
	} {
		parent := t.TempDir()
		in := Initialization{WorkspaceID: "ws-" + tc.name, ProjectID: "proj-hist", Revision: tc.rev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/h.git", Branch: tc.branch, Shallow: tc.shallow}
		must(t, initialize(ctx, parent, in, os.Geteuid(), os.Getegid()))
		canon := filepath.Join(parent, "project")
		c, e1 := os.ReadFile(filepath.Join(canon, "source.txt"))
		head, e2 := initGit(ctx, canon, "rev-parse", "HEAD")
		_, shErr := os.Lstat(filepath.Join(canon, ".git", "shallow"))
		check(t, e1 == nil && string(c) == tc.want && e2 == nil && head == tc.rev, tc.name)
		if tc.wantShallowFile {
			n, _ := initGit(ctx, canon, "rev-list", "--count", "HEAD")
			check(t, shErr == nil && n == "1", tc.name)
		} else if !tc.shallow {
			check(t, os.IsNotExist(shErr), tc.name)
		}
		assertNoCloneURLLeak(t, canon, in.RepositoryURL)
	}

	parent, uid, gid := publicTempDir(t, "kabiro-fork-parent-"), os.Geteuid(), os.Getegid()
	if uid == 0 {
		uid, gid = 1000, 1000
	}
	baseIn := Initialization{WorkspaceID: "ws-base", ProjectID: "proj-fork", Revision: firstRev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/proj-fork.git"}
	must(t, initialize(ctx, parent, baseIn, uid, gid))
	checkout := filepath.Join(parent, "project")
	chownTree(t, repo)
	cacheDir, cacheFile := filepath.Join(checkout, "node_modules"), filepath.Join(checkout, "node_modules", "cached.txt")
	must(t, os.Mkdir(cacheDir, 0755))
	must(t, os.WriteFile(cacheFile, []byte("keep-me"), 0644))
	chownTree(t, cacheDir)

	untracked := []string{filepath.Join(checkout, "untracked.txt"), filepath.Join(checkout, "untracked-dir"), filepath.Join(checkout, ".git", "kabiro-opencode.db"), filepath.Join(checkout, ".git", "kabiro-opencode.db-wal"), filepath.Join(checkout, ".git", "kabiro-opencode.db-shm")}
	must(t, os.Mkdir(untracked[1], 0755))
	for _, f := range []string{untracked[0], filepath.Join(untracked[1], "nested.txt"), untracked[2], untracked[3], untracked[4]} {
		must(t, os.WriteFile(f, []byte("old"), 0600))
	}
	chownTree(t, checkout)

	realGit, err := exec.LookPath("git")
	must(t, err)
	wrapDir := publicTempDir(t, "kabiro-git-wrap-")
	fetchLog := filepath.Join(wrapDir, "fetches")
	must(t, os.WriteFile(filepath.Join(wrapDir, "git"), []byte(fmt.Sprintf("#!/bin/sh\nfor a do [ \"$a\" = fetch ] && printf 'x\\n' >> '%s'; done\nexec '%s' \"$@\"\n", fetchLog, realGit)), 0755))
	chownTree(t, wrapDir)
	t.Setenv("PATH", wrapDir+":/usr/local/bin:/usr/bin:/bin")

	forkIn := Initialization{WorkspaceID: "ws-forked", ProjectID: "proj-fork", Revision: sideRev, RepositoryURL: "file://" + repo, OriginURL: baseIn.OriginURL, Branch: "feature/side"}
	must(t, ReconcileForkedCheckout(ctx, checkout, forkIn))
	br, _ := initGit(ctx, checkout, "symbolic-ref", "--short", "HEAD")
	head, _ := initGit(ctx, checkout, "rev-parse", "HEAD")
	origin, _ := initGit(ctx, checkout, "remote", "get-url", "origin")
	cached, _ := os.ReadFile(cacheFile)
	logged, _ := os.ReadFile(fetchLog)
	badProj := forkIn
	badProj.ProjectID = "other-project"
	check(t, br == "feature/side" && head == sideRev && origin == forkIn.OriginURL && string(cached) == "keep-me" && strings.Count(string(logged), "x\n") == 1 && ReconcileForkedCheckout(ctx, checkout, badProj) != nil, "reconcile")
	for _, p := range untracked {
		_, e := os.Stat(p)
		check(t, os.IsNotExist(e), p)
	}
}
