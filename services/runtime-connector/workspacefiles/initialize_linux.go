package workspacefiles

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
)

type Initialization struct {
	WorkspaceID   string `json:"workspaceId"`
	ProjectID     string `json:"projectId"`
	Revision      string `json:"revision"`
	RepositoryURL string `json:"repositoryUrl"`
	OriginURL     string `json:"originUrl"`
	Branch        string `json:"branch,omitempty"`
	Shallow       bool   `json:"shallow,omitempty"`
}

type partialCloneUnsupportedError struct{}

func (*partialCloneUnsupportedError) Error() string { return "source checkout preparation failed" }

func initGit(ctx context.Context, dir string, args ...string) (string, error) {
	return initGitAs(ctx, dir, -1, -1, args...)
}

func initGitAs(ctx context.Context, dir string, uid, gid int, args ...string) (string, error) {
	out, err := gitops.Run(ctx, gitops.RunOptions{
		Workspace: dir, Config: []string{"-c", "core.logAllRefUpdates=false"},
		ExtraEnv: []string{"HOME=/tmp"}, UID: uid, GID: gid, SplitStderr: true,
	}, args...)
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			if lower := strings.ToLower(string(exit.Stderr)); strings.Contains(lower, "filter") || strings.Contains(lower, "partial") {
				return "", &partialCloneUnsupportedError{}
			}
		}
		return "", errors.New("source checkout preparation failed")
	}
	return out, nil
}

func hasCommitAs(ctx context.Context, checkout string, uid, gid int, rev string) bool {
	_, err := initGitAs(ctx, checkout, uid, gid, "cat-file", "-e", rev+"^{commit}")
	return err == nil
}

func ensureRevisionPresentAs(ctx context.Context, checkout, branch, rev string, uid, gid int) error {
	if hasCommitAs(ctx, checkout, uid, gid, rev) {
		return nil
	}
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
	_, _ = initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", rev)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if hasCommitAs(ctx, checkout, uid, gid, rev) {
		return nil
	}
	if branch == "" {
		if _, err := initGitAs(ctx, checkout, uid, gid, "config", "--local", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	if _, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin"); err != nil {
		return err
	}
	if hasCommitAs(ctx, checkout, uid, gid, rev) {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(checkout, ".git", "shallow")); err == nil {
		_, err = initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "--unshallow", "origin")
		return err
	}
	return nil
}

func checkoutRevisionAs(ctx context.Context, checkout, branch, rev string, uid, gid int, force bool) error {
	args := []string{"checkout"}
	if force {
		args = append(args, "-f")
	}
	if branch != "" {
		args = append(args, "-B", branch, rev)
	} else {
		args = append(args, "--detach", rev)
	}
	if _, err := initGitAs(ctx, checkout, uid, gid, args...); err != nil {
		return errors.New("source revision checkout failed")
	}
	return nil
}

func verifyHeadAs(ctx context.Context, checkout, expectedSHA string, uid, gid int) error {
	if head, err := initGitAs(ctx, checkout, uid, gid, "rev-parse", "HEAD"); err != nil || head != expectedSHA {
		return errors.New("prepared source revision differs")
	}
	return nil
}

func chownCheckout(ctx context.Context, checkout string, uid, gid int) error {
	if uid >= 0 && gid >= 0 && os.Geteuid() == uid && os.Getegid() == gid {
		var st unix.Stat_t
		if unix.Lstat(checkout, &st) == nil && st.Uid == uint32(uid) && st.Gid == uint32(gid) {
			return nil
		}
	}
	err := filepath.WalkDir(checkout, func(name string, _ os.DirEntry, wErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if wErr != nil {
			return wErr
		}
		return os.Lchown(name, uid, gid)
	})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return errors.New("source checkout ownership could not be prepared")
	}
	return nil
}

func preparedCheckout(ctx context.Context, dir, projectID string) bool {
	if info, err := os.Lstat(filepath.Join(dir, ".git")); err != nil || !info.IsDir() {
		return false
	}
	id, err := initGit(ctx, dir, "config", "--local", "--get", "kabiro.repositoryIdentity")
	return err == nil && id == projectID
}

func ValidateActorSourceIdentity(parent string) error {
	identity, err := os.ReadFile("/run/ate/identity/uid")
	if os.Getpid() != 1 || os.Geteuid() != 0 || os.Getegid() != 0 ||
		parent != "/var/lib/kabiro/source" || err != nil ||
		!protocol.UUIDPattern.MatchString(strings.TrimSpace(string(identity))) {
		return errors.New("Actor Source requires the trusted native controller PID1 and its durable parent")
	}
	return nil
}

func InitializeActor(ctx context.Context, parent string, in Initialization) error {
	if err := ValidateActorSourceIdentity(parent); err != nil {
		return err
	}
	return initialize(ctx, parent, in, 1000, 1000)
}

func validateInitialization(ctx context.Context, p string, in Initialization, invalidMsg string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !filepath.IsAbs(p) || filepath.Clean(p) != p || !sourceIdentity.MatchString(in.WorkspaceID) ||
		!sourceIdentity.MatchString(in.ProjectID) || !protocol.ValidCommitSHA(in.Revision) ||
		!repositoryurl.Valid(in.RepositoryURL) || !repositoryurl.Valid(in.OriginURL) {
		return errors.New(invalidMsg)
	}
	if in.Branch != "" && !gitops.ValidGitBranchName(in.Branch) {
		return errors.New("invalid personal source branch")
	}
	return nil
}

func initialize(ctx context.Context, parent string, in Initialization, uid, gid int) error {
	if err := validateInitialization(ctx, parent, in, "invalid source initialization identity"); err != nil {
		return err
	}
	if err := os.Mkdir(parent, 0755); err != nil && !os.IsExist(err) {
		return errors.New("source parent could not be created")
	}
	if info, err := os.Lstat(parent); err != nil || !info.IsDir() {
		return errors.New("source parent is unavailable")
	}
	canonical := filepath.Join(parent, "project")
	if info, err := os.Lstat(canonical); err == nil {
		if !info.IsDir() || !preparedCheckout(ctx, canonical, in.ProjectID) {
			return errors.New("existing source does not match the Project")
		}
		return nil
	} else if !os.IsNotExist(err) {
		return errors.New("source checkout is unavailable")
	}
	staging := filepath.Join(parent, ".kabiro-source-init-"+in.WorkspaceID)
	published := filepath.Join(staging, "published")
	if _, err := os.Lstat(published); err == nil {
		return errors.New("original Actor Source is missing; reinitialization is refused")
	} else if !os.IsNotExist(err) {
		return errors.New("source initialization staging is unavailable")
	}
	if err := os.Mkdir(staging, 0700); err != nil && !os.IsExist(err) {
		return errors.New("source initialization staging is unavailable")
	}
	if info, err := os.Lstat(staging); err != nil || !info.IsDir() {
		return errors.New("source initialization staging is unsafe")
	}
	checkout := filepath.Join(staging, "checkout")
	if err := os.RemoveAll(checkout); err != nil {
		return errors.New("partial source initialization could not be removed")
	}
	cloneAsTarget := os.Geteuid() == 0 && uid >= 0 && gid >= 0 && !strings.HasPrefix(in.RepositoryURL, "file://")
	cloneUID, cloneGID := -1, -1
	if cloneAsTarget {
		if err := os.Chmod(staging, 0711); err != nil {
			return errors.New("source initialization staging is unavailable")
		}
		cloneUID, cloneGID = uid, gid
	}
	prepareDir := func() error {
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
	cloneArgs := func(partial bool) []string {
		args := []string{"clone", "--no-checkout", "--no-hardlinks", "--single-branch", "-c", "kabiro.repositoryIdentity=" + in.ProjectID}
		if in.Shallow {
			args = append(args, "--depth", "1")
		} else if partial {
			args = append(args, "--filter=blob:none")
		}
		if in.Branch != "" {
			args = append(args, "--branch", in.Branch)
		}
		return append(args, "--", in.RepositoryURL, checkout)
	}
	usePartial := !in.Shallow && !strings.HasPrefix(in.RepositoryURL, "file://")
	if err := prepareDir(); err != nil {
		return err
	}
	_, err := initGitAs(ctx, "", cloneUID, cloneGID, cloneArgs(usePartial)...)
	var partialErr *partialCloneUnsupportedError
	if usePartial && errors.As(err, &partialErr) {
		if os.RemoveAll(checkout) != nil {
			return errors.New("partial source initialization could not be removed")
		}
		if err := prepareDir(); err != nil {
			return err
		}
		_, err = initGitAs(ctx, "", cloneUID, cloneGID, cloneArgs(false)...)
	}
	if err != nil {
		return err
	}
	if err := ensureRevisionPresentAs(ctx, checkout, in.Branch, in.Revision, cloneUID, cloneGID); err != nil {
		return err
	}
	if err := checkoutRevisionAs(ctx, checkout, in.Branch, in.Revision, cloneUID, cloneGID, false); err != nil {
		return err
	}
	if in.Branch != "" {
		if _, err := initGitAs(ctx, checkout, cloneUID, cloneGID, "branch", "--set-upstream-to=origin/"+in.Branch, in.Branch); err != nil {
			return errors.New("personal source upstream is unavailable")
		}
	}
	if in.OriginURL != in.RepositoryURL {
		if _, err := initGitAs(ctx, checkout, cloneUID, cloneGID, "remote", "set-url", "origin", in.OriginURL); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	if err := verifyHeadAs(ctx, checkout, in.Revision, -1, -1); err != nil {
		return err
	}
	if !cloneAsTarget {
		if err := chownCheckout(ctx, checkout, uid, gid); err != nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if os.Rename(checkout, canonical) != nil {
		return errors.New("source checkout could not be published")
	}
	if os.WriteFile(published, []byte("published\n"), 0600) != nil {
		return errors.New("source publication marker could not be recorded")
	}
	if fd, err := os.Open(staging); err == nil {
		_ = fd.Sync()
		_ = fd.Close()
	}
	pfd, err := os.Open(parent)
	if err != nil {
		return err
	}
	defer pfd.Close()
	return pfd.Sync()
}

func ReconcileForkedCheckout(ctx context.Context, checkout string, in Initialization) error {
	if err := validateInitialization(ctx, checkout, in, "invalid source fork reconciliation identity"); err != nil {
		return err
	}
	if info, err := os.Lstat(checkout); err != nil || !info.IsDir() || !preparedCheckout(ctx, checkout, in.ProjectID) {
		return errors.New("existing source does not match the Project")
	}
	const uid, gid = 1000, 1000
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
	restored := false
	if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", in.RepositoryURL); err != nil {
		return errors.New("source origin configuration failed")
	}
	defer func() {
		if !restored {
			rCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_, _ = initGitAs(rCtx, checkout, uid, gid, "remote", "set-url", "origin", in.OriginURL)
		}
	}()
	branchFetched := false
	if in.Branch != "" {
		refspec := "+refs/heads/" + in.Branch + ":refs/remotes/origin/" + in.Branch
		remoteSHA, shaErr := initGitAs(ctx, checkout, uid, gid, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/"+in.Branch)
		if !hasCommitAs(ctx, checkout, uid, gid, in.Revision) || shaErr != nil || remoteSHA != in.Revision {
			if _, err := initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", refspec); err == nil {
				branchFetched = true
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
		} else {
			branchFetched = true
		}
	}
	if err := ensureRevisionPresentAs(ctx, checkout, in.Branch, in.Revision, uid, gid); err != nil {
		return err
	}
	if err := checkoutRevisionAs(ctx, checkout, in.Branch, in.Revision, uid, gid, true); err != nil {
		return err
	}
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
	if in.Branch != "" {
		if !branchFetched {
			_, _ = initGitAs(ctx, checkout, uid, gid, "fetch", "--no-write-fetch-head", "origin", "+refs/heads/"+in.Branch+":refs/remotes/origin/"+in.Branch)
		}
		if _, err := initGitAs(ctx, checkout, uid, gid, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+in.Branch); err == nil {
			_, _ = initGitAs(ctx, checkout, uid, gid, "branch", "--set-upstream-to=origin/"+in.Branch, in.Branch)
		}
	}
	if in.OriginURL != in.RepositoryURL {
		if _, err := initGitAs(ctx, checkout, uid, gid, "remote", "set-url", "origin", in.OriginURL); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	restored = true
	return verifyHeadAs(ctx, checkout, in.Revision, uid, gid)
}
