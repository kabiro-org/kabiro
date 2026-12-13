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
)

func initTestRepo(t *testing.T, filename, content string) (string, string) {
	t.Helper()
	repo := t.TempDir()
	ctx := context.Background()
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "Fixture"}, {"config", "user.email", "fixture@kabiro.invalid"}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	must(t, os.WriteFile(filepath.Join(repo, filename), []byte(content), 0644))
	for _, args := range [][]string{{"add", filename}, {"commit", "-m", "Source fixture"}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	rev, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)
	return repo, rev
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
	must(t, err)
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
		count := strings.Count(string(content), "attempt\n")
		args, err := os.ReadFile(arguments)
		must(t, err)
		observed := strings.Split(strings.TrimSuffix(string(args), "\x00"), "\x00")
		expected := []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false", "-c", "safe.directory=",
			"clone", "--no-checkout", "--no-hardlinks", "--single-branch", "--", intent.RepositoryURL, filepath.Join(parent, ".kabiro-source-init-"+intent.WorkspaceID, "checkout")}
		for range count {
			check(t, len(observed) >= len(expected) && reflect.DeepEqual(observed[:len(expected)], expected), "retry changed clone request")
			observed = observed[len(expected):]
		}
		check(t, len(observed) == 0, "unexpected clone arguments")
		return count
	}
}

func TestSourceInitializationPublishesOnceAndRetainsHumanWork(t *testing.T) {
	parent, intent := initializerFixture(t)
	ctx := context.Background()
	must(t, Initialize(ctx, parent, intent))
	canonical := filepath.Join(parent, "project")
	var info unix.Stat_t
	check(t, unix.Stat(canonical, &info) == nil && info.Uid == 1000 && info.Gid == 1000, "wrong owner")
	must(t, os.WriteFile(filepath.Join(canonical, "source.txt"), []byte("human edit"), 0644))
	must(t, Initialize(ctx, parent, intent))
	c, _ := os.ReadFile(filepath.Join(canonical, "source.txt"))
	origin, err := initGit(ctx, canonical, "remote", "get-url", "origin")
	check(t, string(c) == "human edit" && err == nil && origin == intent.OriginURL, "recovery overwrote work or retained clone URL")
	must(t, filepath.WalkDir(filepath.Join(canonical, ".git"), func(name string, entry os.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		if b, err := os.ReadFile(name); err == nil && strings.Contains(string(b), intent.RepositoryURL) {
			t.Errorf("clone-only URL leaked into Git metadata: %s", name)
		}
		return err
	}))
	intent.ProjectID = "another-project"
	check(t, Initialize(ctx, parent, intent) != nil, "initializer adopted unrelated source")
}

func TestActorCheckoutRequiresItsNativeControllerIdentity(t *testing.T) {
	check(t, ValidateActorSourceIdentity(t.TempDir()) != nil, "ordinary test process acquired controller authority")
	parent := t.TempDir()
	repo, rev := initTestRepo(t, "source", "initial")
	ctx := context.Background()
	intent := Initialization{WorkspaceID: "owned-workspace", ProjectID: "owned-project", Revision: rev, RepositoryURL: "file://" + repo, OriginURL: "https://kabiro.example/owned.git", Branch: "main"}
	must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
	source := filepath.Join(parent, "project", "source")
	must(t, os.WriteFile(source, []byte("dirty private Source"), 0600))
	must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
	c, _ := os.ReadFile(source)
	check(t, string(c) == "dirty private Source" && InitializeActor(ctx, parent, intent, nil) != nil, "native recovery overwrote Source or accepted arbitrary parent")
}

func TestSourceInitializationVerifyFailureIsAtomicAndPublishedMarkerRefusesLoss(t *testing.T) {
	parent := t.TempDir()
	repo, rev := initTestRepo(t, "source.txt", "verified-content")
	ctx := context.Background()
	intent := Initialization{
		WorkspaceID: "workspace-atomic", ProjectID: "project-atomic", Revision: rev,
		RepositoryURL: "file://" + repo, OriginURL: "https://kabiro.example/atomic.git",
	}
	// Case 1: identity.json exists with no checkout and no published marker (failed cold clone before checkout creation).
	staging := filepath.Join(parent, ".kabiro-source-init-"+intent.WorkspaceID)
	must(t, os.Mkdir(staging, 0700))
	must(t, os.WriteFile(filepath.Join(staging, "identity.json"),
		[]byte(fmt.Sprintf(`{"workspaceId":%q,"projectId":%q,"revision":%q,"originUrl":%q}`, intent.WorkspaceID, intent.ProjectID, intent.Revision, intent.OriginURL)), 0600))

	// Case 2: pre-publish verify failure must prevent atomic rename so retries still enforce verification.
	verifyCalls := 0
	verifyErr := errors.New("imported Project ActorTemplate differs from admitted configuration")
	err := initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), func(checkoutDir string) error {
		verifyCalls++
		content, rErr := os.ReadFile(filepath.Join(checkoutDir, "source.txt"))
		check(t, rErr == nil && string(content) == "verified-content", "verify did not see staged checkout")
		return verifyErr
	})
	check(t, errors.Is(err, verifyErr) && verifyCalls == 1, "verify failure was not returned", err)
	_, canonicalErr := os.Lstat(filepath.Join(parent, "project"))
	_, publishedErr := os.Lstat(filepath.Join(staging, "published"))
	check(t, os.IsNotExist(canonicalErr) && os.IsNotExist(publishedErr), "failed verify published canonical checkout or marker")

	// Retry still runs verify before publishing; once verify passes, checkout and published marker are created.
	err = initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), func(checkoutDir string) error {
		verifyCalls++
		return nil
	})
	must(t, err)
	check(t, verifyCalls == 2, "retry skipped pre-publish verification")
	_, canonicalErr = os.Lstat(filepath.Join(parent, "project"))
	_, publishedErr = os.Lstat(filepath.Join(staging, "published"))
	check(t, canonicalErr == nil && publishedErr == nil, "successful init missing canonical checkout or published marker")

	// Warm restart skips verify once published.
	must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), func(string) error {
		t.Fatal("warm restart re-verified already published checkout")
		return nil
	}))

	// Case 3: Deleting canonical checkout after published marker exists must refuse reinitialization.
	must(t, os.RemoveAll(filepath.Join(parent, "project")))
	err = initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil)
	check(t, err != nil && strings.Contains(err.Error(), "original Actor Source is missing"), "reinitialized over deleted published checkout", err)
}

func TestPersonalSourceStartsOnANamedBranchWithoutChangingTicketInitialization(t *testing.T) {
	parent, intent := initializerFixture(t)
	intent.Branch = "main"
	must(t, Initialize(context.Background(), parent, intent))
	canonical := filepath.Join(parent, "project")
	branch, e1 := initGit(context.Background(), canonical, "symbolic-ref", "--short", "HEAD")
	upstream, e2 := initGit(context.Background(), canonical, "rev-parse", "--abbrev-ref", "@{upstream}")
	check(t, e1 == nil && branch == intent.Branch && e2 == nil && upstream == "origin/main", "wrong branch/upstream", branch, upstream)
}

func TestSourceInitializationRecoversRetainedCheckoutThroughLinuxHost(t *testing.T) {
	parent, intent := initializerFixture(t)
	ctx := context.Background()
	must(t, Initialize(ctx, parent, intent))
	canonical := filepath.Join(parent, "project")
	must(t, os.WriteFile(filepath.Join(canonical, "source.txt"), []byte("retained candidate"), 0644))
	intent.RepositoryURL = "http://192.168.139.2:3000/internal/workspace-source/owned-capability"
	intent.OriginURL = "http://192.168.139.2:3001/kabiro/project.git"
	must(t, Initialize(ctx, parent, intent))
	c, err := os.ReadFile(filepath.Join(canonical, "source.txt"))
	check(t, err == nil && string(c) == "retained candidate", "recovery changed retained candidate", err)
}

func TestSourceRepositoryURLAllowsPrivateLinuxEndpointsOnly(t *testing.T) {
	for _, v := range []string{"http://192.168.139.2:3000/source", "http://10.0.0.2:3000/source", "http://172.20.0.2:3000/source", "http://127.0.0.1:3000/source", "http://[fd00::2]:3000/source"} {
		checkf(t, sourceRepositoryURL(v), "local Linux endpoint rejected: %q", v)
	}
	for _, v := range []string{"http://8.8.8.8/source", "http://example.com/source", "http://169.254.169.254/source", "http://0.0.0.0/source", "http://[::]/source", "http://[ff02::1]/source", "http://secret@192.168.139.2/source", "http://192.168.139.2/\nsource"} {
		checkf(t, !sourceRepositoryURL(v), "unsafe endpoint admitted: %q", v)
	}
}

func TestSourceInitializationRecoversOnlyItsPrivatePartialClone(t *testing.T) {
	parent, intent := initializerFixture(t)
	intent.Revision = strings.Repeat("a", 40)
	check(t, Initialize(context.Background(), parent, intent) != nil, "missing revision succeeded")
	_, sErr := os.Stat(filepath.Join(parent, "project"))
	check(t, os.IsNotExist(sErr) && Initialize(context.Background(), parent, intent) != nil, "partial source became canonical")
	intent.RepositoryURL += "/unused"
	err := Initialize(context.Background(), parent, intent)
	check(t, err != nil && !strings.Contains(err.Error(), "staging identity"), "changed capability blocked staging recovery", err)
	intent.ProjectID = "other-project"
	check(t, Initialize(context.Background(), parent, intent) != nil, "foreign staging adopted")
}

func TestSourceInitializationLockCannotFollowLinksAndHonorsCancellation(t *testing.T) {
	parent, intent := initializerFixture(t)
	lockPath := filepath.Join(parent, ".kabiro-source-init-lock")
	must(t, os.Symlink(filepath.Join(t.TempDir(), "foreign"), lockPath))
	check(t, Initialize(context.Background(), parent, intent) != nil, "followed lock symlink")
	must(t, os.Remove(lockPath))
	lock, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	must(t, err)
	defer lock.Close()
	must(t, unix.Flock(int(lock.Fd()), unix.LOCK_EX))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	check(t, Initialize(ctx, parent, intent) == context.Canceled, "locked initializer ignored cancellation")
}

func TestCanceledSourceInitializationDoesNotCreateWork(t *testing.T) {
	parent, intent := initializerFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := Initialize(ctx, parent, intent)
	entries, rErr := os.ReadDir(parent)
	check(t, err == context.Canceled && rErr == nil && len(entries) == 0, "canceled init created state")
}

func TestSourceInitializationRejectsLinkAndExecutableCloneProtocols(t *testing.T) {
	parent, intent := initializerFixture(t)
	must(t, os.Symlink(t.TempDir(), filepath.Join(parent, "project")))
	check(t, Initialize(context.Background(), parent, intent) != nil, "canonical symlink adopted")
	for _, v := range []string{"ext::touch /tmp/bypass", "ssh://forge.kabiro.invalid/project", "https://secret@forge.kabiro.invalid/project", "https://forge.kabiro.invalid/\nproject"} {
		checkf(t, !sourceRepositoryURL(v), "unsafe protocol admitted: %q", v)
	}
}

func TestRetryTransientSourceWaitsOutConnectionRaces(t *testing.T) {
	calls := 0
	err := retryTransientSource(context.Background(), []time.Duration{time.Millisecond, time.Millisecond}, func() error {
		calls++
		if calls < 3 {
			return &transientSourceError{"source checkout preparation failed: Failed to connect"}
		}
		return nil
	})
	checkf(t, err == nil && calls == 3, "got %v after %d calls", err, calls)
}

func TestRetryTransientSourceStopsOnPermanentFailureAndExhaustion(t *testing.T) {
	permanent := errors.New("source checkout preparation failed: 403")
	calls := 0
	err := retryTransientSource(context.Background(), []time.Duration{time.Millisecond}, func() error { calls++; return permanent })
	checkf(t, err == permanent && calls == 1, "permanent retried: %v (%d)", err, calls)
	calls = 0
	err = retryTransientSource(context.Background(), []time.Duration{time.Millisecond}, func() error { calls++; return &transientSourceError{"Failed to connect"} })
	checkf(t, err != nil && calls == 2, "exhausted: %v (%d)", err, calls)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls = 0
	err = retryTransientSource(ctx, []time.Duration{time.Hour}, func() error { calls++; return &transientSourceError{"Failed to connect"} })
	checkf(t, err != nil && calls == 1, "canceled waited: %v (%d)", err, calls)
}

func TestSourceInitializationGitScrubsAmbientEnvironment(t *testing.T) {
	dir := t.TempDir()
	git := filepath.Join(dir, "git")
	must(t, os.WriteFile(git, []byte("#!/bin/sh\n/usr/bin/env -0 > \"$0.environment\"\nprintf '%s\\000' \"$@\" > \"$0.arguments\"\nprintf '%s\\n' \"$GIT_CONFIG_VALUE_0\" >&2\nexit 128\n"), 0700))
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
	const repoURL = "https://forge.kabiro.invalid/owned.git"
	for _, op := range []struct {
		name string
		args []string
	}{
		{"actor-clone", []string{"clone", "--no-checkout", "--no-hardlinks", "--", repoURL, "/owned/staging"}},
		{"local-config", []string{"config", "--local", "--get", "kabiro.repositoryIdentity"}},
		{"checkout", []string{"checkout", "--detach", strings.Repeat("a", 40)}},
	} {
		t.Run(op.name, func(t *testing.T) {
			_, err := initGit(t.Context(), "", op.args...)
			check(t, err != nil && err.Error() == "source checkout preparation failed", "Git failure leaked diagnostics")
			encoded, err := os.ReadFile(git + ".environment")
			must(t, err)
			env := make(map[string]string)
			for _, e := range strings.Split(string(encoded), "\x00") {
				if k, v, ok := strings.Cut(e, "="); ok {
					env[k] = v
				}
			}
			for _, name := range []string{"GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_TEMPLATE_DIR", "GIT_ASKPASS", "GIT_SSL_NO_VERIFY", "KABIRO_CONNECTOR_TOKEN"} {
				_, ok := env[name]
				checkf(t, !ok, "Git inherited %s", name)
			}
			for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH"} {
				checkf(t, env[name] == os.Getenv(name), "Git lost %s", name)
			}
			check(t, env["GIT_CONFIG_NOSYSTEM"] == "1" && env["GIT_CONFIG_GLOBAL"] == "/dev/null" && env["GIT_TERMINAL_PROMPT"] == "0", "Git lost safety env")
		})
	}
}

func TestSourceInitializationRetriesResetTransport(t *testing.T) {
	for _, f := range []struct{ name, message string }{
		{"openssl-read-reset", "fatal: unable to access 'https://forge.kabiro.invalid/project.git/': OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104"},
		{"curl-recv-reset", "error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: expected flush after ref listing"},
		{"existing-connect-retry", "fatal: unable to access 'https://forge.kabiro.invalid/project.git/': Failed to connect to forge.kabiro.invalid port 443: Connection refused"},
		{"native-proxy-connect", "fatal: unable to access 'https://forge.kabiro.invalid/project.git/': CONNECT tunnel failed, response 500"},
	} {
		t.Run(f.name, func(t *testing.T) {
			parent, intent, calls := checkoutTransportGit(t, f.message, 1)
			must(t, Initialize(context.Background(), parent, intent))
			canonical := filepath.Join(parent, "project")
			c, err := os.ReadFile(filepath.Join(canonical, "source.txt"))
			_, pErr := os.Lstat(filepath.Join(canonical, "partial-transport"))
			check(t, calls() == 2 && err == nil && string(c) == "original" && os.IsNotExist(pErr), "retry publication mismatch")
			must(t, os.WriteFile(filepath.Join(canonical, "source.txt"), []byte("retained human edit"), 0644))
			must(t, Initialize(context.Background(), parent, intent))
			c, err = os.ReadFile(filepath.Join(canonical, "source.txt"))
			check(t, calls() == 2 && err == nil && string(c) == "retained human edit", "recovery changed retained source")
		})
	}
}

func TestSourceInitializationDoesNotRetryPermanentSSLOrDenial(t *testing.T) {
	for _, f := range []struct{ name, message string }{
		{"generic-ssl", "SSL connection error"},
		{"unspecified-syscall", "OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0"},
		{"untrusted-certificate", "SSL certificate problem: unable to get local issuer certificate"},
		{"hostname", "SSL: no alternative certificate subject name matches target hostname"},
		{"missing-ca", "error setting certificate verify locations: CAfile: /missing/ca.pem"},
		{"peer-verification", "SSL peer certificate or SSH remote key was not OK"},
		{"tls-alert", "OpenSSL SSL_connect: SSL_ERROR_SSL: tlsv1 alert unknown ca"},
		{"authentication", "fatal: Authentication failed for 'https://forge.kabiro.invalid/project.git/'"},
		{"http-401", "fatal: unable to access remote: The requested URL returned error: 401"},
		{"http-403", "fatal: unable to access remote: The requested URL returned error: 403"},
		{"proxy-auth", "fatal: CONNECT tunnel failed, response 407"},
		{"permission", "fatal: Permission denied"},
		{"egress-reset", "fatal: egress policy denied: Connection reset by peer"},
		{"certificate-reset", "fatal: SSL certificate problem: Connection reset by peer"},
		{"auth-reset", "fatal: Authentication failed\nRecv failure: Connection reset by peer"},
		{"proxy-denial-reset", "fatal: CONNECT tunnel failed, response 403\nRecv failure: Connection reset by peer"},
		{"proxy-connect-policy", "CONNECT tunnel failed, response 500\nPermission denied"},
		{"proxy-connect-trust", "CONNECT tunnel failed, response 500\nSSL certificate problem"},
		{"protocol-reset", "OpenSSL SSL_read: SSL_ERROR_SSL\nRecv failure: Connection reset by peer"},
		{"connect-certificate", "Failed to connect: SSL certificate problem"},
	} {
		t.Run(f.name, func(t *testing.T) {
			parent, intent, calls := checkoutTransportGit(t, f.message, 100)
			err := Initialize(context.Background(), parent, intent)
			var transient *transientSourceError
			_, sErr := os.Lstat(filepath.Join(parent, "project"))
			check(t, err != nil && !errors.As(err, &transient) && calls() == 1 && !strings.Contains(err.Error(), "https://") && !strings.Contains(err.Error(), "/missing/") && os.IsNotExist(sErr), "permanent refusal retried/leaked", err)
		})
	}
}

func TestSourceInitializationResetExhaustionDoesNotPublish(t *testing.T) {
	parent, intent, calls := checkoutTransportGit(t, "OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104", 100)
	err := Initialize(context.Background(), parent, intent)
	var transient *transientSourceError
	_, sErr := os.Lstat(filepath.Join(parent, "project"))
	check(t, errors.As(err, &transient) && calls() == len(sourceConnectDelays)+1 && os.IsNotExist(sErr), "exhaustion mismatch", err)
}

func TestSourceInitializationReportsCredentialFreeTransportCategories(t *testing.T) {
	for _, f := range []struct {
		name, message, category string
		transient               bool
	}{
		{"certificate", "SSL certificate problem: unable to get local issuer certificate", "TLS verification", false},
		{"hostname", "SSL: no alternative certificate subject name matches target hostname", "TLS verification", false},
		{"trust", "OpenSSL SSL_connect: tlsv1 alert unknown ca", "TLS verification", false},
		{"ca-file", "error setting certificate verify locations: CAfile: /private/ca.pem", "TLS verification", false},
		{"reset", "OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 104", "connection reset", true},
		{"proxy-connect", "CONNECT tunnel failed, response 500", "proxy connection unavailable", true},
		{"unknown-ssl", "SSL connection error", "SSL", false},
	} {
		t.Run(f.name, func(t *testing.T) {
			parent, intent, calls := checkoutTransportGit(t, "fatal: unable to access 'https://fixture:DO_NOT_LOG@forge.kabiro.invalid/PRIVATE_DETAIL': "+f.message, 100)
			err := Initialize(context.Background(), parent, intent)
			var transient *transientSourceError
			want := 1
			if f.transient {
				want += len(sourceConnectDelays)
			}
			check(t, err != nil && err.Error() == "source checkout preparation failed: "+f.category && errors.As(err, &transient) == f.transient && calls() == want, "category/retry mismatch", err)
		})
	}
}

func TestSourceInitializationResetWaitHonorsCancellation(t *testing.T) {
	parent, intent, calls := checkoutTransportGit(t, "Recv failure: Connection reset by peer", 100)
	sourceConnectDelays = []time.Duration{time.Hour}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started, done := filepath.Join(parent, "transport-started"), make(chan error, 1)
	go func() { done <- Initialize(ctx, parent, intent) }()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err := os.Stat(started); err == nil {
			break
		}
		select {
		case err := <-done:
			t.Fatal("returned before probe", err)
		case <-deadline.C:
			t.Fatal("fake Git did not start")
		case <-ticker.C:
		}
	}
	cancel()
	select {
	case err := <-done:
		_, sErr := os.Lstat(filepath.Join(parent, "project"))
		check(t, errors.Is(err, context.Canceled) && calls() == 1 && os.IsNotExist(sErr), "cancellation mismatch", err)
	case <-time.After(5 * time.Second):
		t.Fatal("canceled transport retry did not settle")
	}
}

func TestSourceInitializationFullCloneAndFallbackCheckout(t *testing.T) {
	ctx := context.Background()
	repo, firstRev := initTestRepo(t, "source.txt", "commit-0")
	// Add 55 commits so history exceeds old shallow boundaries and push/merge ancestry is preserved.
	for i := 1; i <= 55; i++ {
		must(t, os.WriteFile(filepath.Join(repo, "source.txt"), fmt.Appendf(nil, "commit-%d", i), 0644))
		_, err := initGit(ctx, repo, "add", "source.txt")
		must(t, err)
		_, err = initGit(ctx, repo, "commit", "-m", fmt.Sprintf("Commit %d", i))
		must(t, err)
	}
	tipRev, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)

	// Add a non-default branch with its own commit to verify detached fallback.
	_, err = initGit(ctx, repo, "checkout", "-b", "feature/side")
	must(t, err)
	must(t, os.WriteFile(filepath.Join(repo, "source.txt"), []byte("side-branch"), 0644))
	_, err = initGit(ctx, repo, "add", "source.txt")
	must(t, err)
	_, err = initGit(ctx, repo, "commit", "-m", "Side branch commit")
	must(t, err)
	sideRev, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)
	_, err = initGit(ctx, repo, "checkout", "main")
	must(t, err)

	for _, tc := range []struct {
		name            string
		revision        string
		branch          string
		expectedContent string
	}{
		{"tip-full-detached", tipRev, "", "commit-55"},
		{"tip-full-branch", tipRev, "main", "commit-55"},
		{"deep-history-present", firstRev, "", "commit-0"},
		{"non-default-branch-detached-fallback", sideRev, "", "side-branch"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent := t.TempDir()
			intent := Initialization{
				WorkspaceID:   "ws-" + tc.name,
				ProjectID:     "project-full-history",
				Revision:      tc.revision,
				RepositoryURL: "file://" + repo,
				OriginURL:     "https://forge.kabiro.invalid/full-history.git",
				Branch:        tc.branch,
			}
			must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
			canonical := filepath.Join(parent, "project")
			content, rErr := os.ReadFile(filepath.Join(canonical, "source.txt"))
			check(t, rErr == nil && string(content) == tc.expectedContent, "unexpected checkout content", string(content))
			head, hErr := initGit(ctx, canonical, "rev-parse", "HEAD")
			check(t, hErr == nil && head == tc.revision, "unexpected HEAD", head)
			_, shallowErr := os.Lstat(filepath.Join(canonical, ".git", "shallow"))
			check(t, os.IsNotExist(shallowErr), "unexpected shallow clone marker", shallowErr)
			// Verify clone-only URL never leaks into .git metadata (including after fallback fetches).
			must(t, filepath.WalkDir(filepath.Join(canonical, ".git"), func(name string, entry os.DirEntry, err error) error {
				if err != nil || !entry.Type().IsRegular() {
					return err
				}
				if b, err := os.ReadFile(name); err == nil && strings.Contains(string(b), intent.RepositoryURL) {
					t.Errorf("clone-only URL leaked into Git metadata: %s", name)
				}
				return err
			}))
		})
	}
}

func TestReconcileForkedCheckoutAndUpdateCheckout(t *testing.T) {
	ctx := context.Background()
	// Make test repo readable by UID 1000 when running as root in Linux CI.
	repoBase, err := os.MkdirTemp("", "kabiro-fork-repo-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(repoBase) })
	must(t, os.Chmod(repoBase, 0755))
	repo := filepath.Join(repoBase, "origin")
	must(t, os.Mkdir(repo, 0755))
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "Fixture"}, {"config", "user.email", "fixture@kabiro.invalid"}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	must(t, os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("node_modules/\n"), 0644))
	must(t, os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v1"), 0644))
	must(t, os.WriteFile(filepath.Join(repo, "package-lock.json"), []byte(`{"v":1}`), 0644))
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", "v1"}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	rev1, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)

	// Commit v2 on main (same lockfile) and v3 on feature/fork (mutated lockfile).
	must(t, os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v2"), 0644))
	for _, args := range [][]string{{"add", "app.txt"}, {"commit", "-m", "v2"}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	rev2, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)

	_, err = initGit(ctx, repo, "checkout", "-b", "feature/fork")
	must(t, err)
	must(t, os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v3-fork"), 0644))
	must(t, os.WriteFile(filepath.Join(repo, "package-lock.json"), []byte(`{"v":3}`), 0644))
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", "v3"}} {
		_, err := initGit(ctx, repo, args...)
		must(t, err)
	}
	rev3, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)
	_, err = initGit(ctx, repo, "checkout", "main")
	must(t, err)

	parent, err := os.MkdirTemp("", "kabiro-fork-parent-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(parent) })
	must(t, os.Chmod(parent, 0755))

	uid, gid := os.Geteuid(), os.Getegid()
	if uid == 0 {
		uid, gid = 1000, 1000
	}
	initIntent := Initialization{
		WorkspaceID: "ws-base", ProjectID: "proj-fork", Revision: rev1,
		RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/proj-fork.git",
	}
	must(t, initialize(ctx, parent, initIntent, uid, gid, nil))
	checkout := filepath.Join(parent, "project")
	if os.Geteuid() == 0 {
		must(t, filepath.WalkDir(repo, func(p string, _ os.DirEntry, wErr error) error {
			if wErr != nil {
				return wErr
			}
			return os.Lchown(p, 1000, 1000)
		}))
	}

	// Seed an untracked cache file (like node_modules) that must survive both fork reconcile and source-update.
	cacheDir := filepath.Join(checkout, "node_modules")
	must(t, os.Mkdir(cacheDir, 0755))
	cacheFile := filepath.Join(cacheDir, "cached.txt")
	must(t, os.WriteFile(cacheFile, []byte("keep-me"), 0644))
	if os.Geteuid() == 0 {
		must(t, os.Chown(cacheDir, 1000, 1000))
		must(t, os.Chown(cacheFile, 1000, 1000))
	}

	hash1, err := ComputeLockfileHash(checkout)
	must(t, err)

	// 1. UpdateCheckout (source-update): v1 -> v2 (detached, same lockfile, preserves caches).
	hash2, err := UpdateCheckout(ctx, checkout, rev2, "file://"+repo)
	must(t, err)
	check(t, hash2 == hash1, "unchanged lockfile produced different hash", hash1, hash2)
	content, err := os.ReadFile(filepath.Join(checkout, "app.txt"))
	check(t, err == nil && string(content) == "v2", "source-update did not update worktree", string(content))
	cached, err := os.ReadFile(cacheFile)
	check(t, err == nil && string(cached) == "keep-me", "source-update removed cached dependencies")
	origin, err := initGit(ctx, checkout, "remote", "get-url", "origin")
	check(t, err == nil && origin == initIntent.OriginURL, "source-update leaked repository URL", origin)

	// 2. ReconcileForkedCheckout: v2 -> v3 on named branch feature/fork (mutated lockfile, verifies callback,
	// removes untracked files and source OpenCode SQLite DB files while preserving .gitignore'd node_modules/).
	untrackedFile := filepath.Join(checkout, "untracked-user-file.txt")
	untrackedDir := filepath.Join(checkout, "untracked-dir")
	must(t, os.WriteFile(untrackedFile, []byte("source-untracked"), 0644))
	must(t, os.Mkdir(untrackedDir, 0755))
	must(t, os.WriteFile(filepath.Join(untrackedDir, "nested.txt"), []byte("nested"), 0644))
	dbFiles := []string{
		filepath.Join(checkout, ".git", "kabiro-opencode.db"),
		filepath.Join(checkout, ".git", "kabiro-opencode.db-wal"),
		filepath.Join(checkout, ".git", "kabiro-opencode.db-shm"),
	}
	for _, dbFile := range dbFiles {
		must(t, os.WriteFile(dbFile, []byte("source-session-db"), 0600))
	}
	if os.Geteuid() == 0 {
		for _, p := range append([]string{untrackedFile, untrackedDir, filepath.Join(untrackedDir, "nested.txt")}, dbFiles...) {
			must(t, os.Chown(p, 1000, 1000))
		}
	}
	verifyCalled := false
	forkIntent := Initialization{
		WorkspaceID: "ws-forked", ProjectID: "proj-fork", Revision: rev3,
		RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/proj-fork.git",
		Branch: "feature/fork",
	}
	must(t, ReconcileForkedCheckout(ctx, checkout, forkIntent, func(dir string) error {
		verifyCalled = true
		check(t, dir == checkout, "verify received wrong checkout dir", dir)
		return nil
	}))
	check(t, verifyCalled, "ReconcileForkedCheckout skipped verify callback")
	branch, err := initGit(ctx, checkout, "symbolic-ref", "--short", "HEAD")
	check(t, err == nil && branch == "feature/fork", "fork reconcile did not switch to branch", branch)
	head, err := initGit(ctx, checkout, "rev-parse", "HEAD")
	check(t, err == nil && head == rev3, "fork reconcile HEAD mismatch", head)
	origin, err = initGit(ctx, checkout, "remote", "get-url", "origin")
	check(t, err == nil && origin == forkIntent.OriginURL, "fork reconcile leaked clone URL", origin)
	cached, err = os.ReadFile(cacheFile)
	check(t, err == nil && string(cached) == "keep-me", "fork reconcile removed gitignored node_modules cache")
	_, err = os.Stat(untrackedFile)
	check(t, os.IsNotExist(err), "fork reconcile left untracked file behind")
	_, err = os.Stat(untrackedDir)
	check(t, os.IsNotExist(err), "fork reconcile left untracked directory behind")
	for _, dbFile := range dbFiles {
		_, err = os.Stat(dbFile)
		check(t, os.IsNotExist(err), "fork reconcile left source OpenCode DB file behind", dbFile)
	}
	hash3, err := ComputeLockfileHash(checkout)
	must(t, err)
	check(t, hash3 != hash1, "mutated lockfile produced identical hash")

	// 3. ReconcileForkedCheckout rejects mismatched project identity.
	badProject := forkIntent
	badProject.ProjectID = "other-project"
	check(t, ReconcileForkedCheckout(ctx, checkout, badProject, nil) != nil, "fork reconcile adopted wrong project")
}

func TestSourceInitializationShallowCloneAndNonTipFallback(t *testing.T) {
	ctx := context.Background()
	repo, firstRev := initTestRepo(t, "source.txt", "commit-0")
	for i := 1; i <= 5; i++ {
		must(t, os.WriteFile(filepath.Join(repo, "source.txt"), fmt.Appendf(nil, "commit-%d", i), 0644))
		_, err := initGit(ctx, repo, "add", "source.txt")
		must(t, err)
		_, err = initGit(ctx, repo, "commit", "-m", fmt.Sprintf("Commit %d", i))
		must(t, err)
	}
	tipRev, err := initGit(ctx, repo, "rev-parse", "HEAD")
	must(t, err)

	t.Run("tip-stays-shallow-depth-1", func(t *testing.T) {
		parent := t.TempDir()
		intent := Initialization{
			WorkspaceID: "ws-shallow-tip", ProjectID: "proj-shallow", Revision: tipRev,
			RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/shallow.git",
			Shallow: true,
		}
		must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
		canonical := filepath.Join(parent, "project")
		_, shallowErr := os.Lstat(filepath.Join(canonical, ".git", "shallow"))
		check(t, shallowErr == nil, "shallow clone missing .git/shallow marker", shallowErr)
		count, cErr := initGit(ctx, canonical, "rev-list", "--count", "HEAD")
		check(t, cErr == nil && count == "1", "shallow clone commit count mismatch", count, cErr)
		content, rErr := os.ReadFile(filepath.Join(canonical, "source.txt"))
		check(t, rErr == nil && string(content) == "commit-5", "shallow checkout content mismatch", string(content))
	})

	t.Run("non-tip-falls-back-cleanly", func(t *testing.T) {
		parent := t.TempDir()
		intent := Initialization{
			WorkspaceID: "ws-shallow-old", ProjectID: "proj-shallow", Revision: firstRev,
			RepositoryURL: "file://" + repo, OriginURL: "https://forge.kabiro.invalid/shallow.git",
			Shallow: true,
		}
		must(t, initialize(ctx, parent, intent, os.Geteuid(), os.Getegid(), nil))
		canonical := filepath.Join(parent, "project")
		head, hErr := initGit(ctx, canonical, "rev-parse", "HEAD")
		check(t, hErr == nil && head == firstRev, "shallow non-tip HEAD mismatch", head, hErr)
		content, rErr := os.ReadFile(filepath.Join(canonical, "source.txt"))
		check(t, rErr == nil && string(content) == "commit-0", "shallow non-tip content mismatch", string(content))
	})
}
