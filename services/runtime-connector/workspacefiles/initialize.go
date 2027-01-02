package workspacefiles

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type Initialization struct {
	WorkspaceID   string                    `json:"workspaceId"`
	ProjectID     string                    `json:"projectId"`
	Revision      string                    `json:"revision"`
	RepositoryURL string                    `json:"repositoryUrl"`
	OriginURL     string                    `json:"originUrl"`
	Branch        string                    `json:"branch,omitempty"`
	Shallow       bool                      `json:"shallow,omitempty"`
	Companions    []CompanionInitialization `json:"companions,omitempty"`
}

type CompanionInitialization struct {
	Alias         string `json:"alias"`
	ProjectID     string `json:"projectId"`
	Revision      string `json:"revision"`
	RepositoryURL string `json:"repositoryUrl"`
	OriginURL     string `json:"originUrl"`
	Branch        string `json:"branch,omitempty"`
}

var companionAlias = regexp.MustCompile(`^[a-z][a-z0-9-]{0,47}$`)

func validateCompanions(companions []CompanionInitialization) error {
	if len(companions) > 8 {
		return errors.New("at most eight companion repositories are allowed")
	}
	aliases := make(map[string]bool, len(companions))
	for _, c := range companions {
		if !companionAlias.MatchString(c.Alias) || aliases[c.Alias] || !protocol.UUIDPattern.MatchString(c.ProjectID) ||
			!protocol.ValidCommitSHA(c.Revision) || !protocol.ValidRepositoryURL(c.RepositoryURL) || !protocol.ValidRepositoryURL(c.OriginURL) ||
			(c.Branch != "" && !gitops.ValidGitBranchName(c.Branch)) {
			return errors.New("invalid companion repository initialization")
		}
		aliases[c.Alias] = true
	}
	return nil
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
	if err := validateCompanions(in.Companions); err != nil {
		return err
	}
	if err := initializePrimary(ctx, parent, in); err != nil {
		return err
	}
	if err := pruneCompanions(parent, in.Companions); err != nil {
		return err
	}
	if len(in.Companions) <= 1 {
		for _, c := range in.Companions {
			if err := initializeCompanion(ctx, parent, in.WorkspaceID, c); err != nil {
				return err
			}
		}
		return nil
	}
	compCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	sem := make(chan struct{}, 4)
	var (
		wg       sync.WaitGroup
		firstErr error
		errOnce  sync.Once
	)
	for _, c := range in.Companions {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			if err := initializeCompanion(compCtx, parent, in.WorkspaceID, c); err != nil {
				errOnce.Do(func() {
					firstErr = err
					cancel()
				})
			}
		})
	}
	wg.Wait()
	return firstErr
}

func initializePrimary(ctx context.Context, parent string, in Initialization) error {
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
	args := []string{
		"clone", "--no-checkout", "--no-hardlinks", "--single-branch",
		"-c", "kabiro.repositoryIdentity=" + in.ProjectID,
		"-c", "core.untrackedCache=true",
		"-c", "index.version=4",
	}
	if in.Shallow {
		args = append(args, "--depth", "1", "--no-tags")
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

func pruneCompanions(parent string, companions []CompanionInitialization) error {
	repos := filepath.Join(parent, "repos")
	if info, err := os.Lstat(repos); err == nil {
		if !info.IsDir() {
			return errors.New("companion repository parent must be a directory")
		}
	} else if !os.IsNotExist(err) {
		return errors.New("companion repository parent is unavailable")
	} else if len(companions) == 0 {
		return nil
	}
	if err := os.MkdirAll(repos, 0755); err != nil {
		return errors.New("companion repository parent could not be created")
	}
	wanted := make(map[string]bool, len(companions))
	for _, c := range companions {
		wanted[c.Alias] = true
	}
	entries, err := os.ReadDir(repos)
	if err != nil {
		return errors.New("companion repository parent is unavailable")
	}
	for _, entry := range entries {
		if !wanted[entry.Name()] {
			if err := os.RemoveAll(filepath.Join(repos, entry.Name())); err != nil {
				return errors.New("removed companion repository could not be pruned")
			}
		}
	}
	return nil
}

func initializeCompanion(ctx context.Context, parent, workspaceID string, c CompanionInitialization) error {
	repos := filepath.Join(parent, "repos")
	canonical := filepath.Join(repos, c.Alias)
	existing := false
	if info, err := os.Lstat(canonical); err == nil {
		existing = true
		if info.IsDir() {
			id, gitErr := initGit(ctx, canonical, "config", "--local", "--get", "kabiro.repositoryIdentity")
			head, headErr := initGit(ctx, canonical, "rev-parse", "HEAD")
			if gitErr == nil && id == c.ProjectID && headErr == nil && head == c.Revision {
				_, err := initGit(ctx, canonical, "remote", "set-url", "origin", c.OriginURL)
				return err
			}
		}
	} else if !os.IsNotExist(err) {
		return errors.New("companion repository checkout is unavailable")
	}
	staging := filepath.Join(parent, ".kabiro-companion-init-"+workspaceID+"-"+c.Alias)
	if info, err := os.Lstat(staging); err == nil && !info.IsDir() {
		return errors.New("companion initialization staging must be a directory")
	}
	defer os.RemoveAll(staging)
	checkout := filepath.Join(staging, "checkout")
	if os.MkdirAll(staging, 0700) != nil || os.RemoveAll(checkout) != nil {
		return errors.New("companion initialization staging is unavailable")
	}
	args := []string{"clone", "--depth", "1", "--single-branch", "--no-checkout", "--no-hardlinks", "-c", "kabiro.repositoryIdentity=" + c.ProjectID}
	if c.Branch != "" {
		args = append(args, "--branch", c.Branch)
	}
	if _, err := initGit(ctx, "", append(args, "--", c.RepositoryURL, checkout)...); err != nil {
		return err
	}
	if _, err := initGit(ctx, checkout, "cat-file", "-e", c.Revision+"^{commit}"); err != nil {
		if _, err := initGit(ctx, checkout, "fetch", "--depth", "1", "--no-write-fetch-head", "origin", c.Revision); err != nil {
			return err
		}
	}
	if _, err := initGit(ctx, checkout, "checkout", "--detach", c.Revision); err != nil {
		return errors.New("companion revision checkout failed")
	}
	if _, err := initGit(ctx, checkout, "remote", "set-url", "origin", c.OriginURL); err != nil {
		return errors.New("companion origin configuration failed")
	}
	previous := filepath.Join(staging, "previous")
	if existing {
		if err := os.Rename(canonical, previous); err != nil {
			return errors.New("stale companion checkout could not be replaced")
		}
	}
	if err := os.Rename(checkout, canonical); err != nil {
		if existing {
			_ = os.Rename(previous, canonical)
		}
		return errors.New("companion checkout could not be published")
	}
	return nil
}
