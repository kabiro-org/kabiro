package workspacefiles

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type partialCloneUnsupportedError struct{}

func (*partialCloneUnsupportedError) Error() string { return "source checkout preparation failed" }

func initGitAs(ctx context.Context, directory string, uid, gid int, args ...string) (string, error) {
	base := []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false", "-c", "safe.directory=" + directory}
	if directory != "" {
		base = append(base, "-C", directory)
	}
	command := exec.CommandContext(ctx, "git", append(base, args...)...)
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0"}
	// Transport only. Actor checkout needs its normal restricted proxy and CA;
	// never inherit Connector capabilities, Git configuration or Project grants.
	droppingToNonRoot := os.Geteuid() == 0 && uid >= 0 && gid >= 0
	for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH"} {
		if value, ok := os.LookupEnv(name); ok {
			// /var/lib/kabiro/control/trust.pem is 0600 root-only; UID 1000 git
			// processes must read the identical world-readable public trust bundle.
			if droppingToNonRoot && name == "GIT_SSL_CAINFO" && value == "/var/lib/kabiro/control/trust.pem" {
				if _, err := os.Stat("/run/kabiro-public/trust.pem"); err == nil {
					value = "/run/kabiro-public/trust.pem"
				}
			}
			command.Env = append(command.Env, name+"="+value)
		}
	}
	if droppingToNonRoot {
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
			lower := strings.ToLower(message)
			if strings.Contains(lower, "filter") || strings.Contains(lower, "partial") {
				return "", &partialCloneUnsupportedError{}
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
	if err := retryTransientSource(ctx, sourceConnectDelays, func() error {
		_, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin")
		return err
	}); err != nil {
		return err
	}
	if hasCommitAs(ctx, checkout, uid, gid, revision) {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(checkout, ".git", "shallow")); err == nil {
		return retryTransientSource(ctx, sourceConnectDelays, func() error {
			_, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "--unshallow", "origin")
			return err
		})
	}
	return nil
}

func checkoutRevisionAs(ctx context.Context, checkout, branch, revision string, uid, gid int, force bool) error {
	args := []string{"checkout"}
	if force {
		args = append(args, "-f")
	}
	if branch != "" {
		args = append(args, "-B", branch, revision)
	} else {
		args = append(args, "--detach", revision)
	}
	if _, err := initGitAs(ctx, checkout, uid, gid, args...); err != nil {
		return errors.New("source revision checkout failed")
	}
	return nil
}

func verifyHeadAs(ctx context.Context, checkout, expectedSHA string, uid, gid int, errMsg string) error {
	head, err := initGitAs(ctx, checkout, uid, gid, "rev-parse", "HEAD")
	if err != nil || head != expectedSHA {
		return errors.New(errMsg)
	}
	return nil
}

func withTemporaryOrigin(ctx context.Context, checkout, tempURL, restoreURL string, uid, gid int, fn func() error) error {
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
	restored := false
	if tempURL != "" {
		if restoreURL == "" {
			var err error
			if restoreURL, err = initGitAs(ctx, checkout, uid, gid, "remote", "get-url", "origin"); err != nil {
				return errors.New("source origin configuration failed")
			}
		}
		if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", tempURL); err != nil {
			return errors.New("source origin configuration failed")
		}
		defer func() {
			if !restored {
				_, _ = initGitAs(context.Background(), checkout, uid, gid, "remote", "set-url", "origin", restoreURL)
			}
		}()
	}
	if err := fn(); err != nil {
		return err
	}
	if restoreURL != "" && restoreURL != tempURL {
		if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", restoreURL); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	restored = true
	return nil
}

// ReconcileForkedCheckout updates an existing prepared checkout inherited from
// a Substrate SourceTag fork to the new attempt's revision/branch. All Git
// operations run as development UID/GID 1000 so ZERO chown -R is required,
// gitignored caches (node_modules, build caches) are preserved, and untracked
// user files plus source OpenCode session databases are removed.
func ReconcileForkedCheckout(ctx context.Context, checkout string, input Initialization) error {
	if err := validateInitialization(ctx, checkout, input, "invalid source fork reconciliation identity"); err != nil {
		return err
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
	if err := withTemporaryOrigin(ctx, checkout, input.RepositoryURL, input.OriginURL, uid, gid, func() error {
		branchFetched := false
		if input.Branch != "" {
			refspec := "+refs/heads/" + input.Branch + ":refs/remotes/origin/" + input.Branch
			remoteSHA, shaErr := initGitAs(ctx, checkout, uid, gid, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/"+input.Branch)
			if !hasCommitAs(ctx, checkout, uid, gid, input.Revision) || shaErr != nil || remoteSHA != input.Revision {
				if err := retryTransientSource(ctx, sourceConnectDelays, func() error {
					_, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", refspec)
					return err
				}); err == nil {
					branchFetched = true
				}
				if err := ctx.Err(); err != nil {
					return err
				}
			} else {
				branchFetched = true
			}
		}
		if err := ensureRevisionPresentAs(ctx, checkout, input.Branch, input.Revision, uid, gid); err != nil {
			return err
		}
		if err := checkoutRevisionAs(ctx, checkout, input.Branch, input.Revision, uid, gid, true); err != nil {
			return err
		}
		// Remove untracked files/directories without -x so .gitignore'd dependency
		// and build caches (e.g. node_modules) stay warm across forks.
		if _, err := initGitAs(ctx, checkout, uid, gid, "clean", "-fd"); err != nil {
			return errors.New("source fork cleanup failed")
		}
		gitDir, err := initGitAs(ctx, checkout, uid, gid, "rev-parse", "--absolute-git-dir")
		if err != nil || !filepath.IsAbs(gitDir) {
			return errors.New("source git directory resolution failed")
		}
		for _, name := range []string{"kabiro-opencode.db", "kabiro-opencode.db-wal", "kabiro-opencode.db-shm"} {
			if err := os.Remove(filepath.Join(gitDir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return errors.New("source agent session cleanup failed")
			}
		}
		if input.Branch != "" {
			if !branchFetched {
				_, _ = initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", "+refs/heads/"+input.Branch+":refs/remotes/origin/"+input.Branch)
			}
			if _, err := initGitAs(ctx, checkout, uid, gid, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+input.Branch); err == nil {
				_, _ = initGitAs(ctx, checkout, uid, gid, "branch", "--set-upstream-to=origin/"+input.Branch, input.Branch)
			}
		}
		return nil
	}); err != nil {
		return err
	}
	return verifyHeadAs(ctx, checkout, input.Revision, uid, gid, "prepared source revision differs")
}

// UpdateCheckout performs a fast warm in-place detached update of an existing
// checkout as development UID/GID 1000 (ZERO chown), verifies HEAD equals
// expectedSHA, and returns the resulting stack-agnostic lockfile hash.
func UpdateCheckout(ctx context.Context, checkout, expectedSHA, repositoryURL string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !filepath.IsAbs(checkout) || filepath.Clean(checkout) != checkout || !protocol.ValidCommitSHA(expectedSHA) {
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
	if err := withTemporaryOrigin(ctx, checkout, repositoryURL, "", uid, gid, func() error {
		if err := ensureRevisionPresentAs(ctx, checkout, "", expectedSHA, uid, gid); err != nil {
			return err
		}
		return checkoutRevisionAs(ctx, checkout, "", expectedSHA, uid, gid, true)
	}); err != nil {
		return "", err
	}
	if err := verifyHeadAs(ctx, checkout, expectedSHA, uid, gid, "updated source revision differs"); err != nil {
		return "", err
	}
	return ComputeLockfileHash(checkout)
}
