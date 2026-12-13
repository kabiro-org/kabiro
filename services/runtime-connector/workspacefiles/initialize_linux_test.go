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
		testutil.Must(t, os.WriteFile(filepath.Join(repo, name), []byte(content), 0644))
	}
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", message}} {
		_, err := initGit(ctx, repo, args...)
		testutil.Must(t, err)
	}
	rev, err := initGit(ctx, repo, "rev-parse", "HEAD")
	testutil.Must(t, err)
	return rev
}

func initTestRepoAt(t *testing.T, repo string, files map[string]string) string {
	t.Helper()
	ctx := context.Background()
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "Fixture"}, {"config", "user.email", "fixture@kabiro.invalid"}} {
		_, err := initGit(ctx, repo, args...)
		testutil.Must(t, err)
	}
	return commitTestFiles(t, repo, files, "Source fixture")
}

func initTestRepo(t *testing.T, filename, content string) (string, string) {
	t.Helper()
	repo := t.TempDir()
	return repo, initTestRepoAt(t, repo, map[string]string{filename: content})
}

func publicTempDir(t *testing.T, prefix string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", prefix)
	testutil.Must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	testutil.Must(t, os.Chmod(dir, 0755))
	return dir
}

func assertNoCloneURLLeak(t *testing.T, canonical, repoURL string) {
	t.Helper()
	testutil.Must(t, filepath.WalkDir(filepath.Join(canonical, ".git"), func(name string, entry os.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		if b, err := os.ReadFile(name); err == nil && strings.Contains(string(b), repoURL) {
			t.Errorf("clone-only URL leaked into Git metadata: %s", name)
		}
		return err
	}))
}

func chownTree(t *testing.T, root string, uid, gid int) {
	t.Helper()
	if os.Geteuid() != 0 {
		return
	}
	testutil.Must(t, filepath.WalkDir(root, func(p string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(p, uid, gid)
	}))
}

func initializerFixture(t *testing.T) (string, Initialization) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("native initializer ownership requires the trusted initializer UID")
	}
	repo, rev := initTestRepo(t, "source.txt", "original")
	return t.TempDir(), Initialization{
		WorkspaceID: "workspace-a", ProjectID: "project-a", Revision: rev,
		RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/project.git",
	}
}

func checkoutTransportGit(t *testing.T, message string, failures int) (string, Initialization, func() int) {
	t.Helper()
	parent, intent := initializerFixture(t)
	git, err := exec.LookPath("git")
	testutil.Must(t, err)
	dir := t.TempDir()
	attempts, arguments := filepath.Join(dir, "attempts"), filepath.Join(dir, "arguments")
	quote := func(v string) string { return "'" + strings.ReplaceAll(v, "'", "'\\''") + "'" }
	script := fmt.Sprintf(`#!/bin/sh
clone=false
for arg do
  if [ "$arg" = clone ]; then clone=true; fi
  target="$arg"
done
if [ "$clone" = true ]; then
  printf 'attempt\n' >> %s
  printf '%%s\000' "$@" >> %s
  count=$(wc -l < %s)
  if [ "$count" -le %d ]; then
    mkdir -p "$target/.git/objects/pack"
    printf 'incomplete private clone\n' > "$target/partial-transport"
    printf 'started\n' > %s
    printf '%%s\n' %s >&2
    exit 128
  fi
fi
exec %s "$@"
`, quote(attempts), quote(arguments), quote(attempts), failures, quote(filepath.Join(parent, "transport-started")), quote(message), quote(git))
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0700))
	t.Setenv("PATH", dir+":/usr/bin:/bin")
	orig := sourceConnectDelays
	sourceConnectDelays = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() { sourceConnectDelays = orig })
	return parent, intent, func() int {
		content, err := os.ReadFile(attempts)
		if os.IsNotExist(err) {
			return 0
		}
		testutil.Must(t, err)
		count := strings.Count(string(content), "attempt\n")
		args, err := os.ReadFile(arguments)
		testutil.Must(t, err)
		observed := strings.Split(strings.TrimSuffix(string(args), "\x00"), "\x00")
		expected := []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false", "-c", "safe.directory=",
			"clone", "--no-checkout", "--no-hardlinks", "--single-branch", "--", intent.RepositoryURL, filepath.Join(parent, ".kabiro-source-init-"+intent.WorkspaceID, "checkout")}
		for range count {
			testutil.Check(t, len(observed) >= len(expected) && reflect.DeepEqual(observed[:len(expected)], expected), "retry changed clone request")
			observed = observed[len(expected):]
		}
		testutil.Check(t, len(observed) == 0, "unexpected clone arguments")
		return count
	}
}

func TestSourceInitializationLifecycleAndRecovery(t *testing.T) {
	t.Run("publishes-once-retains-work-and-recovers-host-url", func(t *testing.T) {
		parent, intent := initializerFixture(t)
		ctx := context.Background()
		testutil.Must(t, Initialize(ctx, parent, intent))
		canonical := filepath.Join(parent, "project")
		var info unix.Stat_t
		testutil.Check(t, unix.Stat(canonical, &info) == nil && info.Uid == 1000 && info.Gid == 1000, "wrong owner")
		testutil.Must(t, os.WriteFile(filepath.Join(canonical, "source.txt"), []byte("human edit"), 0644))
		testutil.Must(t, Initialize(ctx, parent, intent))
		c, _ := os.ReadFile(filepath.Join(canonical, "source.txt"))
		origin, err := initGit(ctx, canonical, "remote", "get-url", "origin")
		testutil.Check(t, string(c) == "human edit" && err == nil && origin == intent.OriginURL, "recovery overwrote work or retained clone URL")
		assertNoCloneURLLeak(t, canonical, intent.RepositoryURL)

		intent.RepositoryURL = "http://192.168.139.2:3000/internal/workspace-source/owned-capability"
		intent.OriginURL = "http://192.168.139.2:3001/kabiro/project.git"
		testutil.Must(t, Initialize(ctx, parent, intent))
		c, err = os.ReadFile(filepath.Join(canonical, "source.txt"))
		testutil.Check(t, err == nil && string(c) == "human edit", "host recovery changed retained candidate", err)

		intent.ProjectID = "another-project"
		testutil.Check(t, Initialize(ctx, parent, intent) != nil, "initializer adopted unrelated source")
	})

	t.Run("named-branch-sets-upstream", func(t *testing.T) {
		parent, intent := initializerFixture(t)
		intent.Branch = "main"
		testutil.Must(t, Initialize(context.Background(), parent, intent))
		canonical := filepath.Join(parent, "project")
		branch, e1 := initGit(context.Background(), canonical, "symbolic-ref", "--short", "HEAD")
		upstream, e2 := initGit(context.Background(), canonical, "rev-parse", "--abbrev-ref", "@{upstream}")
		testutil.Check(t, e1 == nil && branch == intent.Branch && e2 == nil && upstream == "origin/main", "wrong branch/upstream", branch, upstream)
	})

	t.Run("recovers-only-private-partial-clone", func(t *testing.T) {
		parent, intent := initializerFixture(t)
		intent.Revision = strings.Repeat("a", 40)
		testutil.Check(t, Initialize(context.Background(), parent, intent) != nil, "missing revision succeeded")
		_, sErr := os.Stat(filepath.Join(parent, "project"))
		testutil.Check(t, os.IsNotExist(sErr) && Initialize(context.Background(), parent, intent) != nil, "partial source became canonical")
		intent.RepositoryURL += "/unused"
		err := Initialize(context.Background(), parent, intent)
		testutil.Check(t, err != nil && !strings.Contains(err.Error(), "staging identity"), "changed capability blocked staging recovery", err)
		intent.ProjectID = "other-project"
		testutil.Check(t, Initialize(context.Background(), parent, intent) != nil, "foreign staging adopted")
	})

	t.Run("lock-symlinks-and-cancellation", func(t *testing.T) {
		parent, intent := initializerFixture(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		err := Initialize(ctx, parent, intent)
		entries, rErr := os.ReadDir(parent)
		testutil.Check(t, err == context.Canceled && rErr == nil && len(entries) == 0, "canceled init created state")

		lockPath := filepath.Join(parent, ".kabiro-source-init-lock")
		testutil.Must(t, os.Symlink(filepath.Join(t.TempDir(), "foreign"), lockPath))
		testutil.Check(t, Initialize(context.Background(), parent, intent) != nil, "followed lock symlink")
		testutil.Must(t, os.Remove(lockPath))
		lock, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
		testutil.Must(t, err)
		defer lock.Close()
		testutil.Must(t, unix.Flock(int(lock.Fd()), unix.LOCK_EX))
		testutil.Check(t, Initialize(ctx, parent, intent) == context.Canceled, "locked initializer ignored cancellation")
	})

	t.Run("rejects-canonical-symlink", func(t *testing.T) {
		parent, intent := initializerFixture(t)
		testutil.Must(t, os.Symlink(t.TempDir(), filepath.Join(parent, "project")))
		testutil.Check(t, Initialize(context.Background(), parent, intent) != nil, "canonical symlink adopted")
	})
}

func TestActorCheckoutRequiresItsNativeControllerIdentity(t *testing.T) {
	testutil.Check(t, ValidateActorSourceIdentity(t.TempDir()) != nil, "ordinary test process acquired controller authority")
	parent := t.TempDir()
	repo, rev := initTestRepo(t, "source", "initial")
	ctx := context.Background()
	intent := Initialization{WorkspaceID: "owned-workspace", ProjectID: "owned-project", Revision: rev, RepositoryURL: "file://" + repo, OriginURL: "https://kabiro.example/owned.git", Branch: "main"}
	testutil.Must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
	source := filepath.Join(parent, "project", "source")
	testutil.Must(t, os.WriteFile(source, []byte("dirty private Source"), 0600))
	testutil.Must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
	c, _ := os.ReadFile(source)
	testutil.Check(t, string(c) == "dirty private Source" && InitializeActor(ctx, parent, intent, nil) != nil, "native recovery overwrote Source or accepted arbitrary parent")
}

func TestSourceInitializationVerifyFailureIsAtomicAndPublishedMarkerRefusesLoss(t *testing.T) {
	parent := t.TempDir()
	repo, rev := initTestRepo(t, "source.txt", "verified-content")
	ctx := context.Background()
	intent := Initialization{
		WorkspaceID: "workspace-atomic", ProjectID: "project-atomic", Revision: rev,
		RepositoryURL: "file://" + repo, OriginURL: "https://kabiro.example/atomic.git",
	}
	staging := filepath.Join(parent, ".kabiro-source-init-"+intent.WorkspaceID)
	testutil.Must(t, os.Mkdir(staging, 0700))
	testutil.Must(t, os.WriteFile(filepath.Join(staging, "identity.json"),
		[]byte(fmt.Sprintf(`{"workspaceId":%q,"projectId":%q,"revision":%q,"originUrl":%q}`, intent.WorkspaceID, intent.ProjectID, intent.Revision, intent.OriginURL)), 0600))

	verifyCalls, verifyErr := 0, errors.New("imported Project ActorTemplate differs from admitted configuration")
	err := initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), func(checkoutDir string) error {
		verifyCalls++
		content, rErr := os.ReadFile(filepath.Join(checkoutDir, "source.txt"))
		testutil.Check(t, rErr == nil && string(content) == "verified-content", "verify did not see staged checkout")
		return verifyErr
	})
	_, canonicalErr := os.Lstat(filepath.Join(parent, "project"))
	_, publishedErr := os.Lstat(filepath.Join(staging, "published"))
	testutil.Check(t, errors.Is(err, verifyErr) && verifyCalls == 1 && os.IsNotExist(canonicalErr) && os.IsNotExist(publishedErr), "failed verify published canonical checkout or marker", err)

	testutil.Must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), func(string) error { verifyCalls++; return nil }))
	_, canonicalErr = os.Lstat(filepath.Join(parent, "project"))
	_, publishedErr = os.Lstat(filepath.Join(staging, "published"))
	testutil.Check(t, verifyCalls == 2 && canonicalErr == nil && publishedErr == nil, "retry skipped verification or missed published marker")

	testutil.Must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), func(string) error { t.Fatal("warm restart re-verified already published checkout"); return nil }))

	testutil.Must(t, os.RemoveAll(filepath.Join(parent, "project")))
	err = initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil)
	testutil.Check(t, err != nil && strings.Contains(err.Error(), "original Actor Source is missing"), "reinitialized over deleted published checkout", err)
}

func TestSourceRepositoryURLAllowsPrivateLinuxEndpointsOnly(t *testing.T) {
	for _, v := range []string{"http://192.168.139.2:3000/source", "http://10.0.0.2:3000/source", "http://172.20.0.2:3000/source", "http://127.0.0.1:3000/source", "http://[fd00::2]:3000/source"} {
		testutil.Checkf(t, sourceRepositoryURL(v), "local Linux endpoint rejected: %q", v)
	}
	for _, v := range []string{
		"http://8.8.8.8/source", "http://example.com/source", "http://169.254.169.254/source", "http://0.0.0.0/source",
		"http://[::]/source", "http://[ff02::1]/source", "http://secret@192.168.139.2/source", "http://192.168.139.2/\nsource",
		"ext::touch /tmp/bypass", "ssh://forge.kabiro.invalid/project", "https://secret@forge.kabiro.invalid/project", "https://forge.kabiro.invalid/\nproject",
	} {
		testutil.Checkf(t, !sourceRepositoryURL(v), "unsafe endpoint/protocol admitted: %q", v)
	}
}

func TestSourceInitializationGitScrubsAmbientEnvironment(t *testing.T) {
	dir := t.TempDir()
	git := filepath.Join(dir, "git")
	testutil.Must(t, os.WriteFile(git, []byte("#!/bin/sh\n/usr/bin/env -0 > \"$0.environment\"\nprintf '%s\\000' \"$@\" > \"$0.arguments\"\nprintf '%s\\n' \"$GIT_CONFIG_VALUE_0\" >&2\nexit 128\n"), 0700))
	t.Setenv("PATH", dir+":/usr/bin:/bin")
	for name, val := range map[string]string{
		"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "http.extraHeader", "GIT_CONFIG_VALUE_0": "Authorization: Basic AMBIENT",
		"GIT_CONFIG_KEY_1": "core.hooksPath", "GIT_CONFIG_VALUE_1": "/untrusted/hooks",
		"GIT_CONFIG_PARAMETERS": "'core.hooksPath=/untrusted/hooks'", "GIT_CONFIG_SYSTEM": "/untrusted/system",
		"GIT_CONFIG_GLOBAL": "/untrusted/global", "GIT_TEMPLATE_DIR": "/untrusted/template",
		"GIT_ASKPASS": "/untrusted/askpass", "GIT_SSL_NO_VERIFY": "true", "KABIRO_CONNECTOR_TOKEN": "private-parent",
		"HTTP_PROXY": "http://127.0.0.1:8000", "HTTPS_PROXY": "http://127.0.0.1:8001", "NO_PROXY": "localhost",
		"http_proxy": "http://127.0.0.1:8002", "https_proxy": "http://127.0.0.1:8003", "no_proxy": "127.0.0.1",
		"GIT_SSL_CAINFO": "/owned/ca.pem", "GIT_SSL_CAPATH": "/owned/certificates",
	} {
		t.Setenv(name, val)
	}
	for _, op := range []struct {
		name string
		args []string
	}{
		{"actor-clone", []string{"clone", "--no-checkout", "--no-hardlinks", "--", "https://forge.kabiro.invalid/owned.git", "/owned/staging"}},
		{"local-config", []string{"config", "--local", "--get", "kabiro.repositoryIdentity"}},
		{"checkout", []string{"checkout", "--detach", strings.Repeat("a", 40)}},
	} {
		t.Run(op.name, func(t *testing.T) {
			_, err := initGit(t.Context(), "", op.args...)
			testutil.Check(t, err != nil && err.Error() == "source checkout preparation failed", "Git failure leaked diagnostics")
			encoded, err := os.ReadFile(git + ".environment")
			testutil.Must(t, err)
			env := make(map[string]string)
			for _, e := range strings.Split(string(encoded), "\x00") {
				if k, v, ok := strings.Cut(e, "="); ok {
					env[k] = v
				}
			}
			for _, name := range []string{"GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_TEMPLATE_DIR", "GIT_ASKPASS", "GIT_SSL_NO_VERIFY", "KABIRO_CONNECTOR_TOKEN"} {
				_, ok := env[name]
				testutil.Checkf(t, !ok, "Git inherited %s", name)
			}
			for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH"} {
				testutil.Checkf(t, env[name] == os.Getenv(name), "Git lost %s", name)
			}
			testutil.Check(t, env["GIT_CONFIG_NOSYSTEM"] == "1" && env["GIT_CONFIG_GLOBAL"] == "/dev/null" && env["GIT_TERMINAL_PROMPT"] == "0", "Git lost safety env")
		})
	}
}

func TestSourceConnectionFailureAndRetry(t *testing.T) {
	t.Run("retry-policy", func(t *testing.T) {
		permanent := errors.New("source checkout preparation failed: 403")
		for _, tc := range []struct {
			name      string
			delays    []time.Duration
			cancelCtx bool
			fn        func(int) error
			wantCalls int
			wantErr   error
			anyErr    bool
		}{
			{"recovers-after-races", []time.Duration{time.Millisecond, time.Millisecond}, false, func(c int) error {
				if c < 3 {
					return &transientSourceError{"source checkout preparation failed: Failed to connect"}
				}
				return nil
			}, 3, nil, false},
			{"permanent-stops-immediately", []time.Duration{time.Millisecond}, false, func(int) error { return permanent }, 1, permanent, true},
			{"exhausts-retries", []time.Duration{time.Millisecond}, false, func(int) error { return &transientSourceError{"Failed to connect"} }, 2, nil, true},
			{"canceled-context", []time.Duration{time.Hour}, true, func(int) error { return &transientSourceError{"Failed to connect"} }, 1, nil, true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				ctx := context.Background()
				if tc.cancelCtx {
					var cancel context.CancelFunc
					ctx, cancel = context.WithCancel(ctx)
					cancel()
				}
				calls := 0
				err := retryTransientSource(ctx, tc.delays, func() error { calls++; return tc.fn(calls) })
				testutil.Checkf(t, calls == tc.wantCalls && (err != nil) == tc.anyErr && (tc.wantErr == nil || err == tc.wantErr), "got err=%v calls=%d", err, calls)
			})
		}
	})

	t.Run("transport-classification", func(t *testing.T) {
		const credPrefix = "fatal: unable to access 'https://fixture:DO_NOT_LOG@forge.kabiro.invalid/PRIVATE_DETAIL': "
		for _, tc := range []struct {
			name, message, category string
			failures                int
			transient, wrapCred     bool
		}{
			{"retry-openssl-read-reset", "fatal: unable to access 'https://forge.kabiro.invalid/project.git/': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104", "", 1, true, false},
			{"retry-curl-recv-reset", "error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: expected flush after ref listing", "", 1, true, false},
			{"retry-existing-connect", "fatal: unable to access 'https://forge.kabiro.invalid/project.git/': Failed to connect to forge.kabiro.invalid port 443: Connection refused", "", 1, true, false},
			{"retry-native-proxy-connect", "fatal: unable to access 'https://forge.kabiro.invalid/project.git/': CONNECT tunnel failed, response 500", "", 1, true, false},
			{"exhaust-reset", "OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104", "connection reset", 100, true, true},
			{"exhaust-proxy-connect", "CONNECT tunnel failed, response 500", "proxy connection unavailable", 100, true, true},
			{"generic-ssl", "SSL connection error", "SSL", 100, false, true},
			{"unspecified-syscall", "OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0", "", 100, false, false},
			{"untrusted-certificate", "SSL certificate problem: unable to get local issuer certificate", "TLS verification", 100, false, true},
			{"hostname", "SSL: no alternative certificate subject name matches target hostname", "TLS verification", 100, false, true},
			{"missing-ca", "error setting certificate verify locations: CAfile: /missing/ca.pem", "TLS verification", 100, false, true},
			{"peer-verification", "SSL peer certificate or SSH remote key was not OK", "", 100, false, false},
			{"tls-alert", "OpenSSL SSL_connect: SSL_ERROR_SSL: tlsv1 alert unknown ca", "TLS verification", 100, false, true},
			{"authentication", "fatal: Authentication failed for 'https://forge.kabiro.invalid/project.git/'", "", 100, false, false},
			{"http-401", "fatal: unable to access remote: The requested URL returned error: 401", "", 100, false, false},
			{"http-403", "fatal: unable to access remote: The requested URL returned error: 403", "", 100, false, false},
			{"proxy-auth", "fatal: CONNECT tunnel failed, response 407", "", 100, false, false},
			{"permission", "fatal: Permission denied", "", 100, false, false},
			{"egress-reset", "fatal: egress policy denied: Connection reset by peer", "", 100, false, false},
			{"certificate-reset", "fatal: SSL certificate problem: Connection reset by peer", "", 100, false, false},
			{"auth-reset", "fatal: Authentication failed\nRecv failure: Connection reset by peer", "", 100, false, false},
			{"proxy-denial-reset", "fatal: CONNECT tunnel failed, response 403\nRecv failure: Connection reset by peer", "", 100, false, false},
			{"proxy-connect-policy", "CONNECT tunnel failed, response 500\nPermission denied", "", 100, false, false},
			{"proxy-connect-trust", "CONNECT tunnel failed, response 500\nSSL certificate problem", "", 100, false, false},
			{"protocol-reset", "OpenSSL SSL_read: SSL_ERROR_SSL\nRecv failure: Connection reset by peer", "", 100, false, false},
			{"connect-certificate", "Failed to connect: SSL certificate problem", "", 100, false, false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				msg := tc.message
				if tc.wrapCred {
					msg = credPrefix + msg
				}
				parent, intent, calls := checkoutTransportGit(t, msg, tc.failures)
				canonical := filepath.Join(parent, "project")
				if tc.failures == 1 {
					testutil.Must(t, Initialize(context.Background(), parent, intent))
					c, err := os.ReadFile(filepath.Join(canonical, "source.txt"))
					_, pErr := os.Lstat(filepath.Join(canonical, "partial-transport"))
					testutil.Check(t, calls() == 2 && err == nil && string(c) == "original" && os.IsNotExist(pErr), "retry publication mismatch")
					testutil.Must(t, os.WriteFile(filepath.Join(canonical, "source.txt"), []byte("retained human edit"), 0644))
					testutil.Must(t, Initialize(context.Background(), parent, intent))
					c, err = os.ReadFile(filepath.Join(canonical, "source.txt"))
					testutil.Check(t, calls() == 2 && err == nil && string(c) == "retained human edit", "recovery changed retained source")
					return
				}
				err := Initialize(context.Background(), parent, intent)
				var transient *transientSourceError
				_, sErr := os.Lstat(canonical)
				wantCalls := 1
				if tc.transient {
					wantCalls += len(sourceConnectDelays)
				}
				testutil.Check(t, err != nil && errors.As(err, &transient) == tc.transient && calls() == wantCalls && os.IsNotExist(sErr), "retry/publish mismatch", err)
				testutil.Check(t, !strings.Contains(err.Error(), "https://") && !strings.Contains(err.Error(), "DO_NOT_LOG") && !strings.Contains(err.Error(), "/missing/"), "error leaked diagnostics", err)
				testutil.Check(t, tc.category == "" || err.Error() == "source checkout preparation failed: "+tc.category, "category mismatch", err)
			})
		}
	})

	t.Run("wait-honors-cancellation", func(t *testing.T) {
		parent, intent, calls := checkoutTransportGit(t, "Recv failure: Connection reset by peer", 100)
		sourceConnectDelays = []time.Duration{time.Hour}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		started, done := filepath.Join(parent, "transport-started"), make(chan error, 1)
		go func() { done <- Initialize(ctx, parent, intent) }()
		testutil.WaitUntil(t, 5*time.Second, time.Millisecond, func() bool {
			select {
			case err := <-done:
				t.Fatalf("returned before probe: %v", err)
			default:
			}
			_, err := os.Stat(started)
			return err == nil
		}, "fake Git did not start")
		cancel()
		select {
		case err := <-done:
			_, sErr := os.Lstat(filepath.Join(parent, "project"))
			testutil.Check(t, errors.Is(err, context.Canceled) && calls() == 1 && os.IsNotExist(sErr), "cancellation mismatch", err)
		case <-time.After(5 * time.Second):
			t.Fatal("canceled transport retry did not settle")
		}
	})
}

func TestSourceInitializationCloneDepthAndFallbackCheckout(t *testing.T) {
	ctx := context.Background()
	repo, firstRev := initTestRepo(t, "source.txt", "commit-0")
	var tipRev string
	for i := 1; i <= 55; i++ {
		tipRev = commitTestFiles(t, repo, map[string]string{"source.txt": fmt.Sprintf("commit-%d", i)}, fmt.Sprintf("Commit %d", i))
	}
	_, err := initGit(ctx, repo, "checkout", "-b", "feature/side")
	testutil.Must(t, err)
	sideRev := commitTestFiles(t, repo, map[string]string{"source.txt": "side-branch"}, "Side branch commit")
	_, err = initGit(ctx, repo, "checkout", "main")
	testutil.Must(t, err)

	for _, tc := range []struct {
		name, revision, branch, wantContent string
		shallow, wantShallowMarker          bool
	}{
		{"tip-full-detached", tipRev, "", "commit-55", false, false},
		{"tip-full-branch", tipRev, "main", "commit-55", false, false},
		{"deep-history-present", firstRev, "", "commit-0", false, false},
		{"non-default-branch-detached-fallback", sideRev, "", "side-branch", false, false},
		{"shallow-tip-depth-1", tipRev, "", "commit-55", true, true},
		{"shallow-non-tip-fallback", firstRev, "", "commit-0", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent := t.TempDir()
			intent := Initialization{
				WorkspaceID: "ws-" + tc.name, ProjectID: "project-history", Revision: tc.revision,
				RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/history.git",
				Branch: tc.branch, Shallow: tc.shallow,
			}
			testutil.Must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
			canonical := filepath.Join(parent, "project")
			content, rErr := os.ReadFile(filepath.Join(canonical, "source.txt"))
			head, hErr := initGit(ctx, canonical, "rev-parse", "HEAD")
			testutil.Check(t, rErr == nil && string(content) == tc.wantContent && hErr == nil && head == tc.revision, "checkout mismatch", string(content), head)
			_, shallowErr := os.Lstat(filepath.Join(canonical, ".git", "shallow"))
			if tc.wantShallowMarker {
				count, cErr := initGit(ctx, canonical, "rev-list", "--count", "HEAD")
				testutil.Check(t, shallowErr == nil && cErr == nil && count == "1", "shallow clone depth mismatch", count, shallowErr)
			} else if !tc.shallow {
				testutil.Check(t, os.IsNotExist(shallowErr), "unexpected shallow clone marker", shallowErr)
			}
			assertNoCloneURLLeak(t, canonical, intent.RepositoryURL)
		})
	}
}

func TestReconcileForkedCheckoutAndUpdateCheckout(t *testing.T) {
	ctx := context.Background()
	repo := filepath.Join(publicTempDir(t, "kabiro-fork-repo-"), "origin")
	testutil.Must(t, os.Mkdir(repo, 0755))
	rev1 := initTestRepoAt(t, repo, map[string]string{".gitignore": "node_modules/\n", "app.txt": "v1", "package-lock.json": `{"v":1}`})
	rev2 := commitTestFiles(t, repo, map[string]string{"app.txt": "v2"}, "v2")
	_, err := initGit(ctx, repo, "checkout", "-b", "feature/fork")
	testutil.Must(t, err)
	rev3 := commitTestFiles(t, repo, map[string]string{"app.txt": "v3-fork", "package-lock.json": `{"v":3}`}, "v3")
	_, err = initGit(ctx, repo, "checkout", "main")
	testutil.Must(t, err)

	parent := publicTempDir(t, "kabiro-fork-parent-")
	uid, gid := os.Geteuid(), os.Getegid()
	if uid == 0 {
		uid, gid = 1000, 1000
	}
	initIntent := Initialization{WorkspaceID: "ws-base", ProjectID: "proj-fork", Revision: rev1, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/proj-fork.git"}
	testutil.Must(t, initialize(ctx, parent, initIntent, uid, gid, nil))
	checkout := filepath.Join(parent, "project")
	chownTree(t, repo, 1000, 1000)

	cacheDir := filepath.Join(checkout, "node_modules")
	cacheFile := filepath.Join(cacheDir, "cached.txt")
	testutil.Must(t, os.Mkdir(cacheDir, 0755))
	testutil.Must(t, os.WriteFile(cacheFile, []byte("keep-me"), 0644))
	chownTree(t, cacheDir, 1000, 1000)

	hash1, err := ComputeLockfileHash(checkout)
	testutil.Must(t, err)

	hash2, err := UpdateCheckout(ctx, checkout, rev2, "file://"+repo)
	testutil.Must(t, err)
	content, err := os.ReadFile(filepath.Join(checkout, "app.txt"))
	cached, cErr := os.ReadFile(cacheFile)
	origin, oErr := initGit(ctx, checkout, "remote", "get-url", "origin")
	testutil.Check(t, hash2 == hash1 && err == nil && string(content) == "v2" && cErr == nil && string(cached) == "keep-me" && oErr == nil && origin == initIntent.OriginURL, "source-update mismatch")

	untrackedFile, untrackedDir := filepath.Join(checkout, "untracked-user-file.txt"), filepath.Join(checkout, "untracked-dir")
	testutil.Must(t, os.WriteFile(untrackedFile, []byte("source-untracked"), 0644))
	testutil.Must(t, os.Mkdir(untrackedDir, 0755))
	testutil.Must(t, os.WriteFile(filepath.Join(untrackedDir, "nested.txt"), []byte("nested"), 0644))
	dbFiles := []string{filepath.Join(checkout, ".git", "kabiro-opencode.db"), filepath.Join(checkout, ".git", "kabiro-opencode.db-wal"), filepath.Join(checkout, ".git", "kabiro-opencode.db-shm")}
	for _, dbFile := range dbFiles {
		testutil.Must(t, os.WriteFile(dbFile, []byte("source-session-db"), 0600))
	}
	chownTree(t, checkout, 1000, 1000)

	verifyCalled := false
	forkIntent := Initialization{WorkspaceID: "ws-forked", ProjectID: "proj-fork", Revision: rev3, RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/proj-fork.git", Branch: "feature/fork"}
	testutil.Must(t, ReconcileForkedCheckout(ctx, checkout, forkIntent, func(dir string) error {
		verifyCalled = true
		testutil.Check(t, dir == checkout, "verify received wrong checkout dir", dir)
		return nil
	}))
	branch, bErr := initGit(ctx, checkout, "symbolic-ref", "--short", "HEAD")
	head, hErr := initGit(ctx, checkout, "rev-parse", "HEAD")
	origin, oErr = initGit(ctx, checkout, "remote", "get-url", "origin")
	cached, cErr = os.ReadFile(cacheFile)
	testutil.Check(t, verifyCalled && bErr == nil && branch == "feature/fork" && hErr == nil && head == rev3 && oErr == nil && origin == forkIntent.OriginURL && cErr == nil && string(cached) == "keep-me", "fork reconcile mismatch")
	for _, removed := range append([]string{untrackedFile, untrackedDir}, dbFiles...) {
		_, err = os.Stat(removed)
		testutil.Check(t, os.IsNotExist(err), "fork reconcile left file behind", removed)
	}
	hash3, err := ComputeLockfileHash(checkout)
	testutil.Must(t, err)
	testutil.Check(t, hash3 != hash1, "mutated lockfile produced identical hash")

	badProject := forkIntent
	badProject.ProjectID = "other-project"
	testutil.Check(t, ReconcileForkedCheckout(ctx, checkout, badProject, nil) != nil, "fork reconcile adopted wrong project")
}
