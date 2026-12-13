package connector

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func startChild(t *testing.T, ctx context.Context, a protocol.Assignment, token string) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- runChild(ctx, a, token, childOptions{}) }()
	return done
}

func commitGit(t *testing.T, workspace string, args ...string) string {
	t.Helper()
	out, err := gitops.GitOutput(context.Background(), workspace, args...)
	testutil.Must(t, err)
	return out
}

func commitFile(t *testing.T, workspace, name, text string) {
	t.Helper()
	path := filepath.Join(workspace, name)
	testutil.Must(t, os.WriteFile(path, []byte(text), 0600))
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(path, 1000, 1000))
	}
}

func commitRepository(t *testing.T) (string, protocol.Message) {
	t.Helper()
	workspace, err := os.MkdirTemp("", "kabiro-commit-git-")
	testutil.Must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(workspace) })
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(workspace, 1000, 1000))
	}
	commitGit(t, workspace, "init", "--initial-branch=main")
	commitGit(t, workspace, "config", "user.name", "Owned Git fixture")
	commitGit(t, workspace, "config", "user.email", "owned@kabiro.local")
	commitGit(t, workspace, "config", "commit.gpgsign", "false")
	commitFile(t, workspace, "app.txt", "base\n")
	commitGit(t, workspace, "add", "-A")
	commitGit(t, workspace, "commit", "-m", "Owned base")
	return workspace, protocol.Message{
		OperationID: "owned-operation", ExpectedSHA: commitGit(t, workspace, "rev-parse", "HEAD"),
		CommitMessage: "Owned implementation", AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost",
		Branch: "kabiro/owned-change",
	}
}

func nativeProjectServiceFixture() nativeProject {
	return nativeProject{
		Version:    2,
		ProjectID:  "proj-alpha",
		Container:  "database",
		ControlURL: "wss://kabiro.example/internal/runtime-connect",
		EntryToken: "owned-entry",
		Command:    []string{"postgres", "-c", "listen_addresses=127.0.0.1"},
	}
}
