package workspacefiles

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func commitTestFiles(t *testing.T, repo string, files map[string]string, message string) string {
	t.Helper()
	ctx := context.Background()
	for name, content := range files {
		must(t, os.WriteFile(filepath.Join(repo, name), []byte(content), 0644))
	}
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", message}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	rev, err := initGit(ctx, repo, "rev-parse", "HEAD")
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
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		if b, e := os.ReadFile(name); e == nil && strings.Contains(string(b), repoURL) {
			t.Errorf("clone-only URL leaked: %s", name)
		}
		return err
	}))
}

func chownTree(t *testing.T, root string) {
	t.Helper()
	if os.Geteuid() != 0 {
		return
	}
	must(t, filepath.WalkDir(root, func(p string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(p, 1000, 1000)
	}))
}

func initializerFixture(t *testing.T) (string, Initialization) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("native initializer ownership requires the trusted initializer UID")
	}
	repo := t.TempDir()
	rev := initTestRepoAt(t, repo, map[string]string{"source.txt": "original"})
	return t.TempDir(), Initialization{WorkspaceID: "workspace-a", ProjectID: "project-a", Revision: rev, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/project.git"}
}

func checkoutTransportGit(t *testing.T, message string, failures int) (string, Initialization, func() int) {
	t.Helper()
	parent, intent := initializerFixture(t)
	git, err := exec.LookPath("git")
	must(t, err)
	dir := t.TempDir()
	attempts, arguments := filepath.Join(dir, "attempts"), filepath.Join(dir, "arguments")
	q := func(v string) string { return "'" + strings.ReplaceAll(v, "'", "'\\''") + "'" }
	script := fmt.Sprintf("#!/bin/sh\nclone=false\nfor a do [ \"$a\" = clone ] && clone=true; target=\"$a\"; done\nif [ \"$clone\" = true ]; then\n  printf 'a\\n' >> %s\n  printf '%%s\\000' \"$@\" >> %s\n  if [ \"$(wc -l < %s)\" -le %d ]; then\n    mkdir -p \"$target/.git/objects/pack\"; printf 'x' > \"$target/partial-transport\"; printf 'x' > %s; printf '%%s\\n' %s >&2; exit 128\n  fi\nfi\nexec %s \"$@\"\n",
		q(attempts), q(arguments), q(attempts), failures, q(filepath.Join(parent, "transport-started")), q(message), q(git))
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0700))
	t.Setenv("PATH", dir+":/usr/bin:/bin")
	orig := sourceConnectDelays
	sourceConnectDelays = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() { sourceConnectDelays = orig })
	return parent, intent, func() int {
		content, err := os.ReadFile(attempts)
		if os.IsNotExist(err) {
			return 0
		}
		must(t, err)
		count := strings.Count(string(content), "a\n")
		args, _ := os.ReadFile(arguments)
		obs := strings.Split(strings.TrimSuffix(string(args), "\x00"), "\x00")
		exp := []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false", "-c", "safe.directory=",
			"clone", "--no-checkout", "--no-hardlinks", "--single-branch", "-c", "kabiro.repositoryIdentity=" + intent.ProjectID, "--", intent.RepositoryURL, filepath.Join(parent, ".kabiro-source-init-"+intent.WorkspaceID, "checkout")}
		for range count {
			check(t, len(obs) >= len(exp) && reflect.DeepEqual(obs[:len(exp)], exp), "clone args")
			obs = obs[len(exp):]
		}
		check(t, len(obs) == 0, "extra args")
		return count
	}
}

func TestSourceInitializationLifecycleIdentityAndEnvScrub(t *testing.T) {
	for _, v := range []string{"http://192.168.139.2:3000/source", "http://10.0.0.2:3000/source", "http://172.20.0.2:3000/source", "http://127.0.0.1:3000/source", "http://[fd00::2]:3000/source"} {
		check(t, sourceRepositoryURL(v), v)
	}
	for _, v := range []string{
		"http://8.8.8.8/source", "http://example.com/source", "http://169.254.169.254/source", "http://0.0.0.0/source",
		"http://[::]/source", "http://[ff02::1]/source", "http://secret@192.168.139.2/source", "http://192.168.139.2/\nsource",
		"ext::touch /tmp/bypass", "ssh://forge.kabiro.invalid/project", "https://secret@forge.kabiro.invalid/project", "https://forge.kabiro.invalid/\nproject",
	} {
		check(t, !sourceRepositoryURL(v), v)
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
		must(t, Initialize(ctx, p, in))
		canon := filepath.Join(p, "project")
		var info unix.Stat_t
		must(t, os.WriteFile(filepath.Join(canon, "source.txt"), []byte("human edit"), 0644))
		must(t, Initialize(ctx, p, in))
		c, _ := os.ReadFile(filepath.Join(canon, "source.txt"))
		origin, oErr := initGit(ctx, canon, "remote", "get-url", "origin")
		check(t, unix.Stat(canon, &info) == nil && info.Uid == 1000 && info.Gid == 1000 && string(c) == "human edit" && oErr == nil && origin == in.OriginURL, "retain")
		assertNoCloneURLLeak(t, canon, in.RepositoryURL)
		in.RepositoryURL, in.OriginURL = "http://192.168.139.2:3000/internal/workspace-source/owned", "http://192.168.139.2:3001/kabiro/project.git"
		must(t, Initialize(ctx, p, in))
		in.ProjectID = "another-project"
		check(t, Initialize(ctx, p, in) != nil, "unrelated")

		p2, in2 := initializerFixture(t)
		in2.Branch = "main"
		must(t, Initialize(ctx, p2, in2))
		br, e1 := initGit(ctx, filepath.Join(p2, "project"), "symbolic-ref", "--short", "HEAD")
		up, e2 := initGit(ctx, filepath.Join(p2, "project"), "rev-parse", "--abbrev-ref", "@{upstream}")
		check(t, e1 == nil && br == "main" && e2 == nil && up == "origin/main", br, up)

		p3, in3 := initializerFixture(t)
		in3.Revision = strings.Repeat("a", 40)
		e3a := Initialize(ctx, p3, in3)
		_, stErr := os.Stat(filepath.Join(p3, "project"))
		in3.RepositoryURL += "/unused"
		e3b := Initialize(ctx, p3, in3)
		in3.ProjectID = "other-project"
		check(t, e3a != nil && os.IsNotExist(stErr) && e3b != nil && !strings.Contains(e3b.Error(), "staging identity") && Initialize(ctx, p3, in3) != nil, e3b)

		p4, in4 := initializerFixture(t)
		cCtx, cancel := context.WithCancel(ctx)
		cancel()
		e4 := Initialize(cCtx, p4, in4)
		entries, _ := os.ReadDir(p4)
		lockPath := filepath.Join(p4, ".kabiro-source-init-lock")
		must(t, os.Symlink(filepath.Join(t.TempDir(), "foreign"), lockPath))
		symLockErr := Initialize(ctx, p4, in4)
		must(t, os.Remove(lockPath))
		lock, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
		must(t, err)
		defer lock.Close()
		must(t, unix.Flock(int(lock.Fd()), unix.LOCK_EX))
		p5, in5 := initializerFixture(t)
		must(t, os.Symlink(t.TempDir(), filepath.Join(p5, "project")))
		check(t, e4 == context.Canceled && len(entries) == 0 && symLockErr != nil && Initialize(cCtx, p4, in4) == context.Canceled && Initialize(ctx, p5, in5) != nil, "lock/symlinks")
	})
}

func TestSourceConnectionFailureAndRetry(t *testing.T) {
	permanent := errors.New("source checkout preparation failed: 403")
	trErr := func(int) error { return &transientSourceError{"Failed to connect"} }
	for _, tc := range []struct {
		delays    []time.Duration
		cancelCtx bool
		fn        func(int) error
		wantCalls int
		wantErr   error
		anyErr    bool
	}{
		{[]time.Duration{time.Millisecond, time.Millisecond}, false, func(c int) error {
			if c < 3 {
				return &transientSourceError{"Failed to connect"}
			}
			return nil
		}, 3, nil, false},
		{[]time.Duration{time.Millisecond}, false, func(int) error { return permanent }, 1, permanent, true},
		{[]time.Duration{time.Millisecond}, false, trErr, 2, nil, true},
		{[]time.Duration{time.Hour}, true, trErr, 1, nil, true},
	} {
		ctx := context.Background()
		if tc.cancelCtx {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			cancel()
		}
		calls := 0
		err := retryTransientSource(ctx, tc.delays, func() error { calls++; return tc.fn(calls) })
		check(t, calls == tc.wantCalls && (err != nil) == tc.anyErr && (tc.wantErr == nil || err == tc.wantErr), calls, err)
	}

	t.Run("transport-classification", func(t *testing.T) {
		const cred = "fatal: unable to access 'https://fixture:DO_NOT_LOG@forge.kabiro.invalid/PRIVATE_DETAIL': "
		type trCase struct {
			msg, cat            string
			failures            int
			transient, wrapCred bool
		}
		cases := []trCase{
			{"OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104", "", 1, true, false},
			{"error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: expected flush", "", 1, true, false},
			{"Failed to connect to forge.kabiro.invalid port 443: Connection refused", "", 1, true, false},
			{"CONNECT tunnel failed, response 500", "", 1, true, false},
			{"OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104", "connection reset", 100, true, true},
			{"CONNECT tunnel failed, response 500", "proxy connection unavailable", 100, true, true},
			{"SSL connection error", "SSL", 100, false, true},
			{"SSL certificate problem: unable to get local issuer certificate", "TLS verification", 100, false, true},
			{"SSL: no alternative certificate subject name matches target hostname", "TLS verification", 100, false, true},
			{"error setting certificate verify locations: CAfile: /missing/ca.pem", "TLS verification", 100, false, true},
			{"OpenSSL SSL_connect: SSL_ERROR_SSL: tlsv1 alert unknown ca", "TLS verification", 100, false, true},
		}
		for _, perm := range []string{
			"OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0", "SSL peer certificate or SSH remote key was not OK",
			"fatal: Authentication failed for 'https://forge.kabiro.invalid/project.git/'", "The requested URL returned error: 401",
			"The requested URL returned error: 403", "fatal: CONNECT tunnel failed, response 407", "fatal: Permission denied",
			"fatal: egress policy denied: Connection reset by peer", "fatal: SSL certificate problem: Connection reset by peer",
			"fatal: Authentication failed\nRecv failure: Connection reset by peer", "fatal: CONNECT tunnel failed, response 403\nRecv failure: Connection reset by peer",
			"CONNECT tunnel failed, response 500\nPermission denied", "CONNECT tunnel failed, response 500\nSSL certificate problem",
			"OpenSSL SSL_read: SSL_ERROR_SSL\nRecv failure: Connection reset by peer", "Failed to connect: SSL certificate problem",
		} {
			cases = append(cases, trCase{msg: perm, failures: 100})
		}
		for _, tc := range cases {
			msg := tc.msg
			if tc.wrapCred {
				msg = cred + msg
			}
			parent, intent, calls := checkoutTransportGit(t, msg, tc.failures)
			canon := filepath.Join(parent, "project")
			if tc.failures == 1 {
				must(t, Initialize(context.Background(), parent, intent))
				c, e := os.ReadFile(filepath.Join(canon, "source.txt"))
				_, pErr := os.Lstat(filepath.Join(canon, "partial-transport"))
				must(t, os.WriteFile(filepath.Join(canon, "source.txt"), []byte("retained"), 0644))
				must(t, Initialize(context.Background(), parent, intent))
				c2, _ := os.ReadFile(filepath.Join(canon, "source.txt"))
				check(t, calls() == 2 && e == nil && string(c) == "original" && os.IsNotExist(pErr) && string(c2) == "retained", tc.msg)
				continue
			}
			err := Initialize(context.Background(), parent, intent)
			var tr *transientSourceError
			_, sErr := os.Lstat(canon)
			wantCalls := 1
			if tc.transient {
				wantCalls += len(sourceConnectDelays)
			}
			check(t, err != nil && errors.As(err, &tr) == tc.transient && calls() == wantCalls && os.IsNotExist(sErr) && !strings.Contains(err.Error(), "https://") && !strings.Contains(err.Error(), "DO_NOT_LOG") && !strings.Contains(err.Error(), "/missing/") && (tc.cat == "" || err.Error() == "source checkout preparation failed: "+tc.cat), tc.msg, err)
		}
	})

	t.Run("wait-honors-cancellation", func(t *testing.T) {
		parent, intent, calls := checkoutTransportGit(t, "Recv failure: Connection reset by peer", 100)
		sourceConnectDelays = []time.Duration{time.Hour}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		started, done := filepath.Join(parent, "transport-started"), make(chan error, 1)
		go func() { done <- Initialize(ctx, parent, intent) }()
		testutil.WaitUntil(t, 5*time.Second, time.Millisecond, func() bool { _, e := os.Stat(started); return e == nil }, "git start")
		cancel()
		var err error
		select {
		case err = <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("cancel settle")
		}
		_, sErr := os.Lstat(filepath.Join(parent, "project"))
		check(t, errors.Is(err, context.Canceled) && calls() == 1 && os.IsNotExist(sErr), err)
	})
}

func TestSourceInitializationCloneDepthAndReconcile(t *testing.T) {
	ctx := context.Background()
	repo := filepath.Join(publicTempDir(t, "kabiro-hist-repo-"), "origin")
	must(t, os.Mkdir(repo, 0755))
	firstRev := initTestRepoAt(t, repo, map[string]string{".gitignore": "node_modules/\n", "source.txt": "v0", "package-lock.json": `{"v":1}`})
	rev2 := commitTestFiles(t, repo, map[string]string{"source.txt": "v2"}, "v2")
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

	parent := publicTempDir(t, "kabiro-fork-parent-")
	uid, gid := os.Geteuid(), os.Getegid()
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

	hash1, _ := ComputeLockfileHash(checkout)
	hash2, eUp := UpdateCheckout(ctx, checkout, rev2, "file://"+repo)
	c, _ := os.ReadFile(filepath.Join(checkout, "source.txt"))
	cached, _ := os.ReadFile(cacheFile)
	origin, _ := initGit(ctx, checkout, "remote", "get-url", "origin")
	check(t, eUp == nil && hash2 == hash1 && string(c) == "v2" && string(cached) == "keep-me" && origin == baseIn.OriginURL, "UpdateCheckout")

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
	origin, _ = initGit(ctx, checkout, "remote", "get-url", "origin")
	cached, _ = os.ReadFile(cacheFile)
	hash3, _ := ComputeLockfileHash(checkout)
	logged, _ := os.ReadFile(fetchLog)
	badProj := forkIn
	badProj.ProjectID = "other-project"
	check(t, br == "feature/side" && head == sideRev && origin == forkIn.OriginURL && string(cached) == "keep-me" && hash3 != hash1 && strings.Count(string(logged), "x\n") == 1 && ReconcileForkedCheckout(ctx, checkout, badProj) != nil, "reconcile")
	for _, p := range untracked {
		_, e := os.Stat(p)
		check(t, os.IsNotExist(e), p)
	}
}
