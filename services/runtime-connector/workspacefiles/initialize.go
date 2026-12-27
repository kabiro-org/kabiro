package workspacefiles

import (
	"context"
	"errors"
	"os"
	"path/filepath"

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

func initGit(ctx context.Context, dir string, args ...string) (string, error) {
	out, err := gitops.Run(ctx, gitops.RunOptions{
		Workspace: dir, Config: []string{"-c", "core.logAllRefUpdates=false"}, ExtraEnv: []string{"HOME=/tmp"}, SplitStderr: true,
	}, args...)
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", errors.New("source checkout preparation failed")
	}
	return out, nil
}

func InitializeActor(ctx context.Context, parent string, in Initialization) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !filepath.IsAbs(parent) || filepath.Clean(parent) != parent || !sourceIdentity.MatchString(in.WorkspaceID) ||
		!sourceIdentity.MatchString(in.ProjectID) || !protocol.ValidCommitSHA(in.Revision) ||
		!protocol.ValidRepositoryURL(in.RepositoryURL) || !protocol.ValidRepositoryURL(in.OriginURL) ||
		(in.Branch != "" && !gitops.ValidGitBranchName(in.Branch)) {
		return errors.New("invalid source initialization identity")
	}
	if err := os.MkdirAll(parent, 0755); err != nil {
		return errors.New("source parent could not be created")
	}
	canonical := filepath.Join(parent, "project")
	if info, err := os.Lstat(canonical); err == nil {
		if id, gErr := initGit(ctx, canonical, "config", "--local", "--get", "kabiro.repositoryIdentity"); !info.IsDir() || gErr != nil || id != in.ProjectID {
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
	}
	checkout := filepath.Join(staging, "checkout")
	if os.MkdirAll(staging, 0700) != nil || os.RemoveAll(checkout) != nil {
		return errors.New("source initialization staging is unavailable")
	}
	args := []string{"clone", "--no-checkout", "--no-hardlinks", "--single-branch", "-c", "kabiro.repositoryIdentity=" + in.ProjectID}
	if in.Shallow {
		args = append(args, "--depth", "1")
	}
	if in.Branch != "" {
		args = append(args, "--branch", in.Branch)
	}
	if _, err := initGit(ctx, "", append(args, "--", in.RepositoryURL, checkout)...); err != nil {
		return err
	}
	has := func() bool {
		_, err := initGit(ctx, checkout, "cat-file", "-e", in.Revision+"^{commit}")
		return err == nil
	}
	if !has() {
		defer os.Remove(filepath.Join(checkout, ".git", "FETCH_HEAD"))
		_, _ = initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "origin", in.Revision)
		if !has() {
			if in.Branch == "" {
				_, _ = initGit(ctx, checkout, "config", "--local", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
			}
			if _, err := initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "origin"); err != nil {
				return err
			}
			if !has() {
				if _, err := os.Lstat(filepath.Join(checkout, ".git", "shallow")); err == nil {
					if _, err := initGit(ctx, checkout, "fetch", "--no-write-fetch-head", "--unshallow", "origin"); err != nil {
						return err
					}
				}
			}
		}
	}
	coArgs := []string{"checkout", "--detach", in.Revision}
	if in.Branch != "" {
		coArgs = []string{"checkout", "-B", in.Branch, in.Revision}
	}
	if _, err := initGit(ctx, checkout, coArgs...); err != nil {
		return errors.New("source revision checkout failed")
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
	if os.Rename(checkout, canonical) != nil || os.WriteFile(published, []byte("published\n"), 0600) != nil {
		return errors.New("source checkout could not be published")
	}
	return nil
}
