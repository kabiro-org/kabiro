package workspacefiles

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/protocol"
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
	out, err := gitops.Run(ctx, gitops.RunOptions{
		Workspace: dir, Config: []string{"-c", "core.logAllRefUpdates=false"},
		ExtraEnv: []string{"HOME=/tmp"}, SplitStderr: true,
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

func hasCommit(ctx context.Context, checkout, rev string) bool {
	_, err := initGit(ctx, checkout, "cat-file", "-e", rev+"^{commit}")
	return err == nil
}

func ensureRevisionPresent(ctx context.Context, checkout, branch, rev string) error {
	if hasCommit(ctx, checkout, rev) {
		return nil
	}
	defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
	_, _ = initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "origin", rev)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if hasCommit(ctx, checkout, rev) {
		return nil
	}
	if branch == "" {
		if _, err := initGit(ctx, checkout, "config", "--local", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	if _, err := initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "origin"); err != nil {
		return err
	}
	if hasCommit(ctx, checkout, rev) {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(checkout, ".git", "shallow")); err == nil {
		_, err = initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "--unshallow", "origin")
		return err
	}
	return nil
}

func checkoutAndVerify(ctx context.Context, checkout string, in Initialization, force bool) error {
	if err := ensureRevisionPresent(ctx, checkout, in.Branch, in.Revision); err != nil {
		return err
	}
	args := []string{"checkout"}
	if force {
		args = append(args, "-f")
	}
	if in.Branch != "" {
		args = append(args, "-B", in.Branch, in.Revision)
	} else {
		args = append(args, "--detach", in.Revision)
	}
	if _, err := initGit(ctx, checkout, args...); err != nil {
		return errors.New("source revision checkout failed")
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

func validateInitialization(ctx context.Context, p string, in Initialization) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !filepath.IsAbs(p) || filepath.Clean(p) != p || !sourceIdentity.MatchString(in.WorkspaceID) ||
		!sourceIdentity.MatchString(in.ProjectID) || !protocol.ValidCommitSHA(in.Revision) ||
		!protocol.ValidRepositoryURL(in.RepositoryURL) || !protocol.ValidRepositoryURL(in.OriginURL) {
		return errors.New("invalid source initialization identity")
	}
	if in.Branch != "" && !gitops.ValidGitBranchName(in.Branch) {
		return errors.New("invalid personal source branch")
	}
	return nil
}

func InitializeActor(ctx context.Context, parent string, in Initialization) error {
	if err := validateInitialization(ctx, parent, in); err != nil {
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
	if os.RemoveAll(checkout) != nil {
		return errors.New("partial source initialization could not be removed")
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
	_, err := initGit(ctx, "", cloneArgs(usePartial)...)
	var partialErr *partialCloneUnsupportedError
	if usePartial && errors.As(err, &partialErr) {
		if os.RemoveAll(checkout) != nil {
			return errors.New("partial source initialization could not be removed")
		}
		_, err = initGit(ctx, "", cloneArgs(false)...)
	}
	if err != nil {
		return err
	}
	if err := checkoutAndVerify(ctx, checkout, in, false); err != nil {
		return err
	}
	if in.Branch != "" {
		if _, err := initGit(ctx, checkout, "branch", "--set-upstream-to=origin/"+in.Branch, in.Branch); err != nil {
			return errors.New("personal source upstream is unavailable")
		}
	}
	if in.OriginURL != in.RepositoryURL {
		if _, err := initGit(ctx, checkout, "remote", "set-url", "origin", in.OriginURL); err != nil {
			return errors.New("source origin configuration failed")
		}
	}
	if head, err := initGit(ctx, checkout, "rev-parse", "HEAD"); err != nil || head != in.Revision {
		return errors.New("prepared source revision differs")
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if os.Rename(checkout, canonical) != nil || os.WriteFile(published, []byte("published\n"), 0600) != nil {
		return errors.New("source checkout could not be published")
	}
	for _, dir := range []string{staging, parent} {
		if fd, err := os.Open(dir); err == nil {
			_ = fd.Sync()
			_ = fd.Close()
		}
	}
	return nil
}

func setOriginURL(ctx context.Context, checkout, remoteURL string) error {
	if _, err := initGit(ctx, checkout, "remote", "set-url", "origin", remoteURL); err == nil {
		return nil
	}
	if _, err := initGit(ctx, checkout, "remote", "add", "origin", remoteURL); err != nil {
		return errors.New("source origin configuration failed")
	}
	return nil
}

func ReconcileForkedCheckout(ctx context.Context, checkout string, in Initialization) error {
	if err := validateInitialization(ctx, checkout, in); err != nil {
		return err
	}
	if info, err := os.Lstat(checkout); err != nil || !info.IsDir() || !preparedCheckout(ctx, checkout, in.ProjectID) {
		return errors.New("existing source does not match the Project")
	}
	gitDir, err := initGit(ctx, checkout, "rev-parse", "--absolute-git-dir")
	if err != nil || !filepath.IsAbs(gitDir) {
		return errors.New("source git directory resolution failed")
	}
	for _, stale := range []string{"index.lock", "rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"} {
		_ = os.RemoveAll(filepath.Join(gitDir, stale))
	}
	defer os.Remove(filepath.Join(gitDir, "FETCH_HEAD"))
	restored := false
	if err := setOriginURL(ctx, checkout, in.RepositoryURL); err != nil {
		return err
	}
	defer func() {
		if !restored {
			rCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_ = setOriginURL(rCtx, checkout, in.OriginURL)
		}
	}()
	branchFetched := false
	if in.Branch != "" {
		refspec := "+refs/heads/" + in.Branch + ":refs/remotes/origin/" + in.Branch
		remoteSHA, shaErr := initGit(ctx, checkout, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/"+in.Branch)
		if !hasCommit(ctx, checkout, in.Revision) || shaErr != nil || remoteSHA != in.Revision {
			if _, err := initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "origin", refspec); err == nil {
				branchFetched = true
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
		} else {
			branchFetched = true
		}
	}
	if err := checkoutAndVerify(ctx, checkout, in, true); err != nil {
		return err
	}
	if _, err := initGit(ctx, checkout, "clean", "-fdx"); err != nil {
		return errors.New("source fork cleanup failed")
	}
	if refs, refErr := initGit(ctx, checkout, "for-each-ref", "--format=%(refname:short)", "refs/heads"); refErr == nil {
		for line := range strings.SplitSeq(refs, "\n") {
			if branch := strings.TrimSpace(line); branch != "" && branch != in.Branch {
				_, _ = initGit(ctx, checkout, "branch", "-D", branch)
			}
		}
	}
	_, _ = initGit(ctx, checkout, "update-ref", "-d", "refs/stash")
	for _, name := range []string{"kabiro-opencode.db", "kabiro-opencode.db-wal", "kabiro-opencode.db-shm"} {
		if err := os.Remove(filepath.Join(gitDir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.New("source agent session cleanup failed")
		}
	}
	if in.Branch != "" {
		if !branchFetched {
			_, _ = initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "origin", "+refs/heads/"+in.Branch+":refs/remotes/origin/"+in.Branch)
		}
		if _, err := initGit(ctx, checkout, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+in.Branch); err == nil {
			_, _ = initGit(ctx, checkout, "branch", "--set-upstream-to=origin/"+in.Branch, in.Branch)
		}
	}
	if in.OriginURL != in.RepositoryURL {
		if err := setOriginURL(ctx, checkout, in.OriginURL); err != nil {
			return err
		}
	}
	restored = true
	if head, err := initGit(ctx, checkout, "rev-parse", "HEAD"); err != nil || head != in.Revision {
		return errors.New("prepared source revision differs")
	}
	return nil
}
