package workspacefiles

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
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
	Shallow       bool   `json:"shallow,omitempty"`
}

var sourceRevision = regexp.MustCompile(`^[a-f0-9]{40}([a-f0-9]{24})?$`)

type initializationIdentity struct {
	WorkspaceID string `json:"workspaceId"`
	ProjectID   string `json:"projectId"`
	Revision    string `json:"revision"`
	OriginURL   string `json:"originUrl"`
	Branch      string `json:"branch,omitempty"`
	Shallow     bool   `json:"shallow,omitempty"`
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
	identity := initializationIdentity{input.WorkspaceID, input.ProjectID, input.Revision, input.OriginURL, input.Branch, input.Shallow}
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
	// Run remote clones directly as the target UID/GID (1000:1000) so large repos
	// avoid a post-clone recursive chown walk across thousands of files.
	cloneAsTarget := os.Geteuid() == 0 && uid >= 0 && gid >= 0 && !strings.HasPrefix(input.RepositoryURL, "file://")
	clonedAsTargetOwner := false
	if !preparedCheckout(ctx, checkout, input.ProjectID) {
		cloneUID, cloneGID := -1, -1
		if cloneAsTarget {
			// Allow non-root traversal into staging/checkout while keeping staging non-listable
			// and identity.json 0600 root-only.
			if err := os.Chmod(staging, 0711); err != nil {
				return errors.New("source initialization staging is unavailable")
			}
			cloneUID, cloneGID = uid, gid
		}
		prepareCheckoutDir := func() error {
			if !cloneAsTarget {
				return nil
			}
			if err := os.Mkdir(checkout, 0755); err != nil && !os.IsExist(err) {
				return errors.New("source checkout directory could not be created")
			}
			if err := os.Chown(checkout, uid, gid); err != nil {
				return errors.New("source checkout ownership could not be prepared")
			}
			return nil
		}
		cloneArgs := []string{"clone", "--no-checkout", "--no-hardlinks", "--single-branch"}
		if input.Shallow {
			cloneArgs = append(cloneArgs, "--depth", "1")
		}
		if input.Branch != "" {
			cloneArgs = append(cloneArgs, "--branch", input.Branch)
		}
		cloneArgs = append(cloneArgs, "--", input.RepositoryURL, checkout)
		if err := retryTransientSource(ctx, sourceConnectDelays, func() error {
			if err := prepareCheckoutDir(); err != nil {
				return err
			}
			_, err := initGitAs(ctx, "", cloneUID, cloneGID, cloneArgs...)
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
		if err := ensureRevisionPresentAs(ctx, checkout, input.Branch, input.Revision, cloneUID, cloneGID); err != nil {
			return err
		}
		checkoutArgs := []string{"checkout", "--detach", input.Revision}
		if input.Branch != "" {
			// This is still private initializer staging, never a retained tree.
			checkoutArgs = []string{"checkout", "-B", input.Branch, input.Revision}
		}
		if _, err := initGitAs(ctx, checkout, cloneUID, cloneGID, checkoutArgs...); err != nil {
			return errors.New("source revision checkout failed")
		}
		if input.Branch != "" {
			if _, err := initGitAs(ctx, checkout, cloneUID, cloneGID, "branch", "--set-upstream-to=origin/"+input.Branch, input.Branch); err != nil {
				return errors.New("personal source upstream is unavailable")
			}
		}
		// Mark only a fully initialized checkout as recoverable after lost acknowledgement.
		if _, err := initGitAs(ctx, checkout, cloneUID, cloneGID, "remote", "set-url", "origin", input.OriginURL); err != nil {
			return errors.New("source origin configuration failed")
		}
		if _, err := initGitAs(ctx, checkout, cloneUID, cloneGID, "config", "--local", "kabiro.repositoryIdentity", input.ProjectID); err != nil {
			return errors.New("source identity configuration failed")
		}
		clonedAsTargetOwner = cloneAsTarget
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
	if !clonedAsTargetOwner {
		if err := chownCheckout(ctx, checkout, uid, gid); err != nil {
			return err
		}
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
