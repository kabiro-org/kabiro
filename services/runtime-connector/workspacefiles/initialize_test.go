package workspacefiles

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func initializationRepo(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "library.txt"), []byte("library\n"), 0600))
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "Factory"}, {"config", "user.email", "factory@kabiro.test"}, {"add", "."}, {"commit", "-m", "initial"}} {
		_, err := initGit(context.Background(), dir, args...)
		testutil.Must(t, err)
	}
	revision, err := initGit(context.Background(), dir, "rev-parse", "HEAD")
	testutil.Must(t, err)
	return "file://" + dir, revision
}

func TestCompanionInitialization(t *testing.T) {
	ctx := context.Background()
	repository, revision := initializationRepo(t)
	in := Initialization{WorkspaceID: "01994a7d-0000-7000-8000-000000000001", ProjectID: "01994a7d-0000-7000-8000-000000000002", RepositoryURL: repository, OriginURL: repository, Revision: revision, Branch: "main"}
	companion := CompanionInitialization{Alias: "shared-lib", ProjectID: "01994a7d-0000-7000-8000-000000000003", RepositoryURL: repository, OriginURL: "https://forge.test/owner/library", Revision: revision, Branch: "main"}
	parent := t.TempDir()
	testutil.Must(t, InitializeActor(ctx, parent, in))
	primary := filepath.Join(parent, "project")
	config, err := os.ReadFile(filepath.Join(primary, ".git", "config"))
	testutil.Must(t, err)
	testutil.Must(t, os.WriteFile(filepath.Join(primary, "personal.txt"), []byte("keep primary"), 0600))
	in.Companions = []CompanionInitialization{companion}
	testutil.Must(t, InitializeActor(ctx, parent, in))
	sibling := filepath.Join(parent, "repos", companion.Alias)
	head, err := initGit(ctx, sibling, "rev-parse", "HEAD")
	testutil.Must(t, err)
	testutil.Check(t, head == revision, head)
	origin, err := initGit(ctx, sibling, "remote", "get-url", "origin")
	testutil.Must(t, err)
	testutil.Check(t, origin == companion.OriginURL, "capability URL must not persist", origin)
	siblingConfig, err := os.ReadFile(filepath.Join(sibling, ".git", "config"))
	testutil.Must(t, err)
	testutil.Check(t, !strings.Contains(string(siblingConfig), companion.RepositoryURL), "source proxy URL must be scrubbed")
	_, err = initGit(ctx, sibling, "remote", "set-url", "origin", "https://kabiro.test/internal/runtime-source/attempt/capability/companion/shared-lib")
	testutil.Must(t, err)
	_, branchErr := initGit(ctx, sibling, "symbolic-ref", "--quiet", "HEAD")
	testutil.Check(t, branchErr != nil, "companion must be detached")
	testutil.Must(t, os.WriteFile(filepath.Join(sibling, "local.txt"), []byte("keep sibling"), 0600))
	testutil.Must(t, InitializeActor(ctx, parent, in))
	origin, err = initGit(ctx, sibling, "remote", "get-url", "origin")
	testutil.Must(t, err)
	testutil.Check(t, origin == companion.OriginURL, "resume must scrub legacy capability URL")
	for path, want := range map[string]string{filepath.Join(primary, "personal.txt"): "keep primary", filepath.Join(sibling, "local.txt"): "keep sibling", filepath.Join(primary, ".git", "config"): string(config)} {
		got, readErr := os.ReadFile(path)
		testutil.Must(t, readErr)
		testutil.Check(t, string(got) == want, path)
	}
	invalid := func(change func(*CompanionInitialization)) []CompanionInitialization {
		c := companion
		change(&c)
		return []CompanionInitialization{c}
	}
	for _, tc := range []struct {
		name       string
		companions []CompanionInitialization
	}{
		{"traversal", invalid(func(c *CompanionInitialization) { c.Alias = "../project" })},
		{"absolute", invalid(func(c *CompanionInitialization) { c.Alias = "/project" })},
		{"uppercase", invalid(func(c *CompanionInitialization) { c.Alias = "Lib" })},
		{"duplicate", []CompanionInitialization{companion, companion}},
		{"too-many", make([]CompanionInitialization, 9)},
		{"invalid-id", invalid(func(c *CompanionInitialization) { c.ProjectID = "not-a-uuid" })},
		{"invalid-revision", invalid(func(c *CompanionInitialization) { c.Revision = "HEAD" })},
		{"invalid-url", invalid(func(c *CompanionInitialization) { c.RepositoryURL = "ssh://forge/repo" })},
		{"invalid-origin", invalid(func(c *CompanionInitialization) { c.OriginURL = "ssh://forge/repo" })},
		{"invalid-branch", invalid(func(c *CompanionInitialization) { c.Branch = "../main" })},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := in
			bad.Companions = tc.companions
			fresh := t.TempDir()
			testutil.Check(t, InitializeActor(ctx, fresh, bad) != nil, tc.name)
			_, statErr := os.Stat(filepath.Join(fresh, "project"))
			testutil.Check(t, os.IsNotExist(statErr), "validate before primary publication")
		})
	}
	t.Run("reconcile revision and identity", func(t *testing.T) {
		origin := strings.TrimPrefix(repository, "file://")
		testutil.Must(t, os.WriteFile(filepath.Join(origin, "library.txt"), []byte("updated\n"), 0600))
		_, err := initGit(ctx, origin, "commit", "-am", "updated")
		testutil.Must(t, err)
		next, err := initGit(ctx, origin, "rev-parse", "HEAD")
		testutil.Must(t, err)
		in.Companions[0].Revision = next
		testutil.Must(t, InitializeActor(ctx, parent, in))
		head, err := initGit(ctx, sibling, "rev-parse", "HEAD")
		testutil.Must(t, err)
		testutil.Check(t, head == next, "companion revision must be reconciled", head)
		_, err = os.Lstat(filepath.Join(sibling, "local.txt"))
		testutil.Check(t, os.IsNotExist(err), "reconciliation must publish a fresh checkout")
		in.Companions[0].ProjectID = strings.Replace(companion.ProjectID, "000003", "000004", 1)
		testutil.Must(t, InitializeActor(ctx, parent, in))
		identity, err := initGit(ctx, sibling, "config", "--local", "--get", "kabiro.repositoryIdentity")
		testutil.Must(t, err)
		testutil.Check(t, identity == in.Companions[0].ProjectID, "companion identity must be reconciled")
	})
	t.Run("prune removed companions", func(t *testing.T) {
		removed := filepath.Join(parent, "repos", "removed")
		testutil.Must(t, os.Mkdir(removed, 0700))
		testutil.Must(t, os.Symlink(primary, filepath.Join(parent, "repos", "removed-link")))
		testutil.Must(t, InitializeActor(ctx, parent, in))
		_, err := os.Lstat(removed)
		testutil.Check(t, os.IsNotExist(err), "removed companion must be pruned")
		in.Companions = nil
		testutil.Must(t, InitializeActor(ctx, parent, in))
		entries, err := os.ReadDir(filepath.Join(parent, "repos"))
		testutil.Must(t, err)
		testutil.Check(t, len(entries) == 0, "empty declaration must prune every companion")
		got, err := os.ReadFile(filepath.Join(primary, ".git", "config"))
		testutil.Must(t, err)
		testutil.Check(t, string(got) == string(config), "primary config must be untouched")
		head, err := initGit(ctx, primary, "rev-parse", "HEAD")
		testutil.Must(t, err)
		testutil.Check(t, head == revision, "primary HEAD must be untouched")
	})
	for _, failure := range []string{"clone", "fetch"} {
		t.Run("failed "+failure+" cleans staging", func(t *testing.T) {
			bad := companion
			if failure == "clone" {
				bad.RepositoryURL = "file://" + filepath.Join(t.TempDir(), "missing-repository")
			} else {
				bad.Revision = strings.Repeat("f", 40)
			}
			in.Companions = []CompanionInitialization{bad}
			testutil.Check(t, InitializeActor(ctx, parent, in) != nil, failure+" must fail")
			_, err := os.Lstat(filepath.Join(parent, ".kabiro-companion-init-"+in.WorkspaceID+"-"+bad.Alias))
			testutil.Check(t, os.IsNotExist(err), "failed clone must clean capability-bearing staging")
		})
	}
}
