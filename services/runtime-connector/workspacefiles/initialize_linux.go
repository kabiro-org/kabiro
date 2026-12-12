package workspacefiles

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
	"golang.org/x/sys/unix"
)

// Initialization runs with trusted ownership privileges before exposing source.
// It neither evaluates repository hooks nor starts a Dev Container or Project code.
type Initialization struct {
	WorkspaceID   string `json:"workspaceId"`
	ProjectID     string `json:"projectId"`
	Revision      string `json:"revision"`
	RepositoryURL string `json:"repositoryUrl"`
	OriginURL     string `json:"originUrl"`
	Branch        string `json:"branch,omitempty"`
}

var sourceRevision = regexp.MustCompile(`^[a-f0-9]{40}([a-f0-9]{24})?$`)

type initializationIdentity struct {
	WorkspaceID string `json:"workspaceId"`
	ProjectID   string `json:"projectId"`
	Revision    string `json:"revision"`
	OriginURL   string `json:"originUrl"`
	Branch      string `json:"branch,omitempty"`
}

func sourceRepositoryURL(value string) bool {
	return repositoryurl.Valid(value)
}

// transientSourceError marks a connection failure that a short wait can resolve, for example
// while a new Pod's NetworkPolicy rules are still reaching its node.
type transientSourceError struct{ message string }

func (e *transientSourceError) Error() string { return e.message }

// retryTransientSource retries operation while it fails with a transient connection error,
// waiting between attempts, and gives up when the delays are exhausted or ctx ends.
func retryTransientSource(ctx context.Context, delays []time.Duration, operation func() error) error {
	for attempt := 0; ; attempt++ {
		err := operation()
		var transient *transientSourceError
		if err == nil || !errors.As(err, &transient) || attempt >= len(delays) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delays[attempt]):
		}
	}
}

var sourceConnectDelays = []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 10 * time.Second, 10 * time.Second, 10 * time.Second}

func sourceTLSVerificationFailure(message string) bool {
	lower := strings.ToLower(message)
	for _, marker := range []string{"certificate", "cafile", "capath", "hostname", "host name", "subject name", "issuer", "trust", "unknown ca"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func sourceConnectionFailure(message string) string {
	lower := strings.ToLower(message)
	// A reset can accompany a permanent TLS, proxy or authority failure.
	// Those explicit failures always take precedence over transport symptoms.
	if sourceTLSVerificationFailure(message) {
		return ""
	}
	for _, permanent := range []string{
		"alert", "ssl_error_ssl",
		"authentication", "authorization", "username", "password", "denied", "forbidden", "unauthorized",
		"not allowed", "not authorized", "egress", "policy", "401", "403", "407", "503",
	} {
		if strings.Contains(lower, permanent) {
			return ""
		}
	}
	for _, category := range []string{"Could not resolve host", "Failed to connect"} {
		if strings.Contains(message, category) {
			return category
		}
	}
	// The native loopback proxy reports failed DNS/connect with CONNECT 500.
	// Retrying this unchanged clone read cannot bypass its egress/TLS authority.
	if strings.Contains(lower, "connect tunnel failed, response 500") {
		return "proxy connection unavailable"
	}
	// Linux ECONNRESET from libcurl/OpenSSL. Do not retry generic SSL errors,
	// SSL_ERROR_SSL or SSL_ERROR_SYSCALL with an unspecified/zero errno.
	if strings.Contains(lower, "connection reset by peer") ||
		strings.Contains(lower, "ssl_read: ssl_error_syscall, errno 104") {
		return "connection reset"
	}
	return ""
}

func initGit(ctx context.Context, directory string, args ...string) (string, error) {
	return initGitAs(ctx, directory, -1, -1, args...)
}

func initGitAs(ctx context.Context, directory string, uid, gid int, args ...string) (string, error) {
	base := []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false", "-c", "safe.directory=" + directory}
	if directory != "" {
		base = append(base, "-C", directory)
	}
	command := exec.CommandContext(ctx, "git", append(base, args...)...)
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0"}
	// Transport only. Actor checkout needs its normal restricted proxy and CA;
	// never inherit Connector capabilities, Git configuration or Project grants.
	for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH"} {
		if value, ok := os.LookupEnv(name); ok {
			command.Env = append(command.Env, name+"="+value)
		}
	}
	if os.Geteuid() == 0 && uid >= 0 && gid >= 0 {
		command.SysProcAttr = &syscall.SysProcAttr{
			Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{}},
		}
	}
	output, err := command.Output()
	if err != nil {
		if canceled := ctx.Err(); canceled != nil {
			return "", canceled
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			message := string(exit.Stderr)
			if sourceTLSVerificationFailure(message) {
				return "", errors.New("source checkout preparation failed: TLS verification")
			}
			if category := sourceConnectionFailure(message); category != "" {
				return "", &transientSourceError{"source checkout preparation failed: " + category}
			}
			for _, category := range []string{"Could not resolve host", "Failed to connect", "403", "503", "Permission denied", "dubious ownership", "RPC failed", "SSL", "not a git command", "not found"} {
				if strings.Contains(message, category) {
					failure := "source checkout preparation failed: " + category
					return "", errors.New(failure)
				}
			}
		}
		return "", errors.New("source checkout preparation failed")
	}
	return strings.TrimSpace(string(output)), nil
}

func hasCommitAs(ctx context.Context, checkout string, uid, gid int, revision string) bool {
	_, err := initGitAs(ctx, checkout, uid, gid, "cat-file", "-e", revision+"^{commit}")
	return err == nil
}

func ensureRevisionPresent(ctx context.Context, checkout, branch, revision string) error {
	return ensureRevisionPresentAs(ctx, checkout, branch, revision, -1, -1)
}

func ensureRevisionPresentAs(ctx context.Context, checkout, branch, revision string, uid, gid int) error {
	if hasCommitAs(ctx, checkout, uid, gid, revision) {
		return nil
	}
	// Ensure FETCH_HEAD never retains the clone-only capability URL.
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))

	// Fast path: fetch the target commit with full ancestry when the server
	// supports SHA-in-want (never --depth=1, which grafts a rootless commit and
	// breaks `git merge` against the base branch with unrelated histories).
	_ = retryTransientSource(ctx, sourceConnectDelays, func() error {
		_, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", revision)
		return err
	})
	if err := ctx.Err(); err != nil {
		return err
	}
	if hasCommitAs(ctx, checkout, uid, gid, revision) {
		return nil
	}

	// Fallback: widen fetch refspec on detached clones (commit may live on a
	// non-default branch) so non-default branch checkouts never fail.
	if branch == "" {
		if _, err := initGitAs(ctx, checkout, uid, gid, "config", "--local", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	return retryTransientSource(ctx, sourceConnectDelays, func() error {
		_, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin")
		return err
	})
}

func chownCheckout(ctx context.Context, checkout string, uid, gid int) error {
	if uid >= 0 && gid >= 0 && os.Geteuid() == uid && os.Getegid() == gid {
		var st unix.Stat_t
		if err := unix.Lstat(checkout, &st); err == nil && st.Uid == uint32(uid) && st.Gid == uint32(gid) {
			return nil
		}
	}
	walkCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	paths := make(chan string, 128)
	errCh := make(chan error, 1)
	recordErr := func(err error) {
		select {
		case errCh <- err:
			cancel()
		default:
		}
	}

	const workers = 8
	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for name := range paths {
				if walkCtx.Err() != nil {
					return
				}
				if err := os.Lchown(name, uid, gid); err != nil {
					recordErr(err)
					return
				}
			}
		}()
	}

	walkErr := filepath.WalkDir(checkout, func(name string, _ os.DirEntry, err error) error {
		if canceled := walkCtx.Err(); canceled != nil {
			return canceled
		}
		if err != nil {
			return err
		}
		select {
		case paths <- name:
			return nil
		case <-walkCtx.Done():
			return walkCtx.Err()
		}
	})
	close(paths)
	wg.Wait()

	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case err := <-errCh:
		if err != nil {
			return errors.New("source checkout ownership could not be prepared")
		}
	default:
	}
	if walkErr != nil {
		return errors.New("source checkout ownership could not be prepared")
	}
	return nil
}

func preparedCheckout(ctx context.Context, directory, projectID string) bool {
	info, err := os.Lstat(filepath.Join(directory, ".git"))
	if err != nil || !info.IsDir() {
		return false
	}
	identity, err := initGit(ctx, directory, "config", "--local", "--get", "kabiro.repositoryIdentity")
	return err == nil && identity == projectID
}

func Initialize(ctx context.Context, parent string, input Initialization) error {
	return initialize(ctx, parent, input, 1000, 1000, nil)
}

// InitializeActor validates the private native namespace before publishing the
// canonical checkout with development UID 1000. It never transfers Source ownership.
// An optional verify callback runs on the staged checkout before atomic publication.
func InitializeActor(ctx context.Context, parent string, input Initialization, verify func(checkoutDir string) error) error {
	if err := ValidateActorSourceIdentity(parent); err != nil {
		return err
	}
	return initialize(ctx, parent, input, 1000, 1000, verify)
}

func ValidateActorSourceIdentity(parent string) error {
	identity, err := os.ReadFile("/run/ate/identity/uid")
	if os.Getpid() != 1 || os.Geteuid() != 0 || os.Getegid() != 0 ||
		parent != "/var/lib/kabiro/source" || err != nil ||
		!regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(strings.TrimSpace(string(identity))) {
		return errors.New("Actor Source requires the trusted native controller PID1 and its durable parent")
	}
	return nil
}

func initialize(ctx context.Context, parent string, input Initialization, uid, gid int, verify func(checkoutDir string) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(parent) || filepath.Clean(parent) != parent || !sourceIdentity.MatchString(input.WorkspaceID) ||
		!sourceIdentity.MatchString(input.ProjectID) || !sourceRevision.MatchString(input.Revision) ||
		!sourceRepositoryURL(input.RepositoryURL) || !sourceRepositoryURL(input.OriginURL) {
		return errors.New("invalid source initialization identity")
	}
	if input.Branch != "" {
		if _, err := initGit(ctx, "", "check-ref-format", "refs/heads/"+input.Branch); err != nil {
			return errors.New("invalid personal source branch")
		}
	}
	if err := os.Mkdir(parent, 0755); err != nil && !os.IsExist(err) {
		return errors.New("source parent could not be created")
	}
	parentInfo, err := os.Lstat(parent)
	if err != nil || !parentInfo.IsDir() {
		return errors.New("source parent is unavailable")
	}
	unlock, err := acquireSourceInitLock(ctx, parent)
	if err != nil {
		return err
	}
	defer unlock()
	canonical := filepath.Join(parent, "project")
	if info, err := os.Lstat(canonical); err == nil {
		if !info.IsDir() || !preparedCheckout(ctx, canonical, input.ProjectID) {
			return errors.New("existing source does not match the Project")
		}
		return nil // Never reset, clean or re-checkout human/Agent work during recovery.
	} else if !os.IsNotExist(err) {
		return errors.New("source checkout is unavailable")
	}
	staging := filepath.Join(parent, ".kabiro-source-init-"+input.WorkspaceID)
	publishedMarker := filepath.Join(staging, "published")
	// Refuse reinitialization only when a prior publish succeeded and canonical
	// Source later disappeared. Interrupted pre-publish clones remain retryable.
	if _, err := os.Lstat(publishedMarker); err == nil {
		return errors.New("original Actor Source is missing; reinitialization is refused")
	} else if !os.IsNotExist(err) {
		return errors.New("source initialization staging is unavailable")
	}
	identity := initializationIdentity{input.WorkspaceID, input.ProjectID, input.Revision, input.OriginURL, input.Branch}
	if err := os.Mkdir(staging, 0700); err == nil {
		encoded, _ := json.Marshal(identity)
		if err := os.WriteFile(filepath.Join(staging, "identity.json"), encoded, 0600); err != nil {
			return err
		}
	} else if !os.IsExist(err) {
		return errors.New("source initialization staging is unavailable")
	}
	info, err := os.Lstat(staging)
	if err != nil || !info.IsDir() {
		return errors.New("source initialization staging is unsafe")
	}
	encoded, err := os.ReadFile(filepath.Join(staging, "identity.json"))
	var observed initializationIdentity
	if err != nil || json.Unmarshal(encoded, &observed) != nil || observed != identity {
		return errors.New("source initialization staging identity differs")
	}
	checkout := filepath.Join(staging, "checkout")
	if _, err := os.Lstat(checkout); err == nil {
		if !preparedCheckout(ctx, checkout, input.ProjectID) {
			// This path is private initializer staging, not the canonical checkout.
			// Its owner was verified before removing an interrupted clone.
			if err := os.RemoveAll(checkout); err != nil {
				return errors.New("partial source initialization could not be removed")
			}
		}
	} else if !os.IsNotExist(err) {
		return errors.New("source initialization checkout is unavailable")
	}
	if !preparedCheckout(ctx, checkout, input.ProjectID) {
		cloneArgs := []string{"clone", "--no-checkout", "--no-hardlinks", "--single-branch"}
		if input.Branch != "" {
			cloneArgs = append(cloneArgs, "--branch", input.Branch)
		}
		cloneArgs = append(cloneArgs, "--", input.RepositoryURL, checkout)
		if err := retryTransientSource(ctx, sourceConnectDelays, func() error {
			_, err := initGit(ctx, "", cloneArgs...)
			var transient *transientSourceError
			if errors.As(err, &transient) {
				// Git can leave a nonempty destination on transport failure.
				// Remove only this failed attempt's identity-verified private
				// staging, never the canonical checkout or another Source.
				if cleanup := os.RemoveAll(checkout); cleanup != nil {
					return errors.New("partial source initialization could not be removed")
				}
			}
			return err
		}); err != nil {
			return err
		}
		if err := ensureRevisionPresent(ctx, checkout, input.Branch, input.Revision); err != nil {
			return err
		}
		checkoutArgs := []string{"checkout", "--detach", input.Revision}
		if input.Branch != "" {
			// This is still private initializer staging, never a retained tree.
			checkoutArgs = []string{"checkout", "-B", input.Branch, input.Revision}
		}
		if _, err := initGit(ctx, checkout, checkoutArgs...); err != nil {
			return errors.New("source revision checkout failed")
		}
		if input.Branch != "" {
			if _, err := initGit(ctx, checkout, "branch", "--set-upstream-to=origin/"+input.Branch, input.Branch); err != nil {
				return errors.New("personal source upstream is unavailable")
			}
		}
		// Mark only a fully initialized checkout as recoverable after lost acknowledgement.
		if _, err := initGit(ctx, checkout, "remote", "set-url", "origin", input.OriginURL); err != nil {
			return errors.New("source origin configuration failed")
		}
		if _, err := initGit(ctx, checkout, "config", "--local", "kabiro.repositoryIdentity", input.ProjectID); err != nil {
			return errors.New("source identity configuration failed")
		}
	}
	head, err := initGit(ctx, checkout, "rev-parse", "HEAD")
	if err != nil || head != input.Revision {
		return errors.New("prepared source revision differs")
	}
	if verify != nil {
		if err := verify(checkout); err != nil {
			return err
		}
	}
	if err := chownCheckout(ctx, checkout, uid, gid); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(checkout, canonical); err != nil {
		return errors.New("source checkout could not be published")
	}
	if err := os.WriteFile(publishedMarker, []byte("published\n"), 0600); err != nil {
		return errors.New("source publication marker could not be recorded")
	}
	if stagingFD, err := os.Open(staging); err == nil {
		_ = stagingFD.Sync()
		_ = stagingFD.Close()
	}
	parentFD, err := os.Open(parent)
	if err != nil {
		return err
	}
	defer parentFD.Close()
	return parentFD.Sync()
}

func acquireSourceInitLock(ctx context.Context, parent string) (func(), error) {
	lockFD, err := unix.Open(filepath.Join(parent, ".kabiro-source-init-lock"), unix.O_CREAT|unix.O_RDWR|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, errors.New("source initialization lock is unavailable")
	}
	lock := os.NewFile(uintptr(lockFD), "source-initialization-lock")
	for {
		err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			break
		}
		if !errors.Is(err, unix.EWOULDBLOCK) {
			_ = lock.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = lock.Close()
			return nil, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
	return func() {
		_ = unix.Flock(int(lock.Fd()), unix.LOCK_UN)
		_ = lock.Close()
	}, nil
}

// ReconcileForkedCheckout updates an existing prepared checkout inherited from
// a Substrate SourceTag fork to the new attempt's revision/branch. All Git
// operations run as development UID/GID 1000 so ZERO chown -R is required and
// untracked caches (node_modules, build caches) are preserved.
func ReconcileForkedCheckout(ctx context.Context, checkout string, input Initialization, verify func(checkoutDir string) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(checkout) || filepath.Clean(checkout) != checkout || !sourceIdentity.MatchString(input.WorkspaceID) ||
		!sourceIdentity.MatchString(input.ProjectID) || !sourceRevision.MatchString(input.Revision) ||
		!sourceRepositoryURL(input.RepositoryURL) || !sourceRepositoryURL(input.OriginURL) {
		return errors.New("invalid source fork reconciliation identity")
	}
	if input.Branch != "" {
		if _, err := initGit(ctx, "", "check-ref-format", "refs/heads/"+input.Branch); err != nil {
			return errors.New("invalid personal source branch")
		}
	}
	unlock, err := acquireSourceInitLock(ctx, filepath.Dir(checkout))
	if err != nil {
		return err
	}
	defer unlock()
	info, err := os.Lstat(checkout)
	if err != nil || !info.IsDir() || !preparedCheckout(ctx, checkout, input.ProjectID) {
		return errors.New("existing source does not match the Project")
	}
	const uid, gid = 1000, 1000
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
	defer func() {
		_, _ = initGitAs(context.Background(), checkout, uid, gid, "remote", "set-url", "origin", input.OriginURL)
	}()
	if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", input.RepositoryURL); err != nil {
		return errors.New("source origin configuration failed")
	}
	if err := ensureRevisionPresentAs(ctx, checkout, input.Branch, input.Revision, uid, gid); err != nil {
		return err
	}
	checkoutArgs := []string{"checkout", "-f", "--detach", input.Revision}
	if input.Branch != "" {
		checkoutArgs = []string{"checkout", "-f", "-B", input.Branch, input.Revision}
	}
	if _, err := initGitAs(ctx, checkout, uid, gid, checkoutArgs...); err != nil {
		return errors.New("source revision checkout failed")
	}
	if input.Branch != "" {
		// Best-effort update remote tracking ref for the branch so upstream tracking
		// matches cold-boot behavior without failing on brand-new local branches.
		_, _ = initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", "refs/heads/"+input.Branch+":refs/remotes/origin/"+input.Branch)
		if _, err := initGitAs(ctx, checkout, uid, gid, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+input.Branch); err == nil {
			_, _ = initGitAs(ctx, checkout, uid, gid, "branch", "--set-upstream-to=origin/"+input.Branch, input.Branch)
		}
	}
	if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", input.OriginURL); err != nil {
		return errors.New("source origin configuration failed")
	}
	head, err := initGitAs(ctx, checkout, uid, gid, "rev-parse", "HEAD")
	if err != nil || head != input.Revision {
		return errors.New("prepared source revision differs")
	}
	if verify != nil {
		if err := verify(checkout); err != nil {
			return err
		}
	}
	return nil
}

// UpdateCheckout performs a fast warm in-place detached update of an existing
// checkout as development UID/GID 1000 (ZERO chown), verifies HEAD equals
// expectedSHA, and returns the resulting stack-agnostic lockfile hash.
func UpdateCheckout(ctx context.Context, checkout, expectedSHA, repositoryURL string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !filepath.IsAbs(checkout) || filepath.Clean(checkout) != checkout || !sourceRevision.MatchString(expectedSHA) {
		return "", errors.New("invalid source update request")
	}
	if repositoryURL != "" && !sourceRepositoryURL(repositoryURL) {
		return "", errors.New("invalid source update repository URL")
	}
	unlock, err := acquireSourceInitLock(ctx, filepath.Dir(checkout))
	if err != nil {
		return "", err
	}
	defer unlock()
	info, err := os.Lstat(filepath.Join(checkout, ".git"))
	if err != nil || !info.IsDir() {
		return "", errors.New("existing source checkout is unavailable")
	}
	const uid, gid = 1000, 1000
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
	var previousOrigin string
	if repositoryURL != "" {
		previousOrigin, err = initGitAs(ctx, checkout, uid, gid, "remote", "get-url", "origin")
		if err != nil {
			return "", errors.New("source origin configuration failed")
		}
		defer func() {
			if previousOrigin != "" {
				_, _ = initGitAs(context.Background(), checkout, uid, gid, "remote", "set-url", "origin", previousOrigin)
			}
		}()
		if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", repositoryURL); err != nil {
			return "", errors.New("source origin configuration failed")
		}
	}
	if err := ensureRevisionPresentAs(ctx, checkout, "", expectedSHA, uid, gid); err != nil {
		return "", err
	}
	if _, err := initGitAs(ctx, checkout, uid, gid, "checkout", "-f", "--detach", expectedSHA); err != nil {
		return "", errors.New("source revision checkout failed")
	}
	if previousOrigin != "" {
		if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", previousOrigin); err != nil {
			return "", errors.New("source origin configuration failed")
		}
	}
	head, err := initGitAs(ctx, checkout, uid, gid, "rev-parse", "HEAD")
	if err != nil || head != expectedSHA {
		return "", errors.New("updated source revision differs")
	}
	return ComputeLockfileHash(checkout)
}
