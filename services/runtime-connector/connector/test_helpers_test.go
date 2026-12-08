package connector

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func check(t testing.TB, ok bool, args ...any) {
	t.Helper()
	if !ok {
		t.Fatal(args...)
	}
}

func checkf(t testing.TB, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}

func awaitSig(t testing.TB, ch <-chan struct{}, d time.Duration, msg string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(d):
		t.Fatal(msg)
	}
}

func awaitErr(t testing.TB, ch <-chan error, d time.Duration, msg string) {
	t.Helper()
	select {
	case err := <-ch:
		must(t, err)
	case <-time.After(d):
		t.Fatal(msg)
	}
}

func startChild(t *testing.T, ctx context.Context, a Assignment, token string) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- RunChild(ctx, a, token) }()
	return done
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func validAssignment() Assignment {
	return Assignment{
		Version:               AssignmentVersion,
		RuntimeAttemptID:      "runtime-test",
		Generation:            1,
		WorkspaceFolder:       "/workspace/outer",
		RemoteWorkspaceFolder: "/workspace/project",
		RepositoryURL:         "file:///kabiro/source/project.bundle",
		RepositoryIdentity:    "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision:              "main",
		ActorTemplatePath:     ".devcontainer/devcontainer.json",
		ControlURL:            "wss://kabiro.example.test/runtime/connect",
		Channels: []Channel{{
			Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health",
		}},
	}
}

func wsURL(srv *httptest.Server) string {
	return "ws" + strings.TrimPrefix(srv.URL, "http")
}

// startWSServer starts a test WebSocket server with optional ConnectorProtocol subprotocol.
func startWSServer(t *testing.T, subprotocol bool, handle func(*websocket.Conn, *http.Request)) *httptest.Server {
	t.Helper()
	up := websocket.Upgrader{}
	if subprotocol {
		up.Subprotocols = []string{ConnectorProtocol}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		handle(conn, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// dialRawWS dials an httptest WebSocket server and registers cleanup.
func dialRawWS(t *testing.T, srv *httptest.Server) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(wsURL(srv), nil)
	must(t, err)
	t.Cleanup(func() { conn.Close() })
	return conn
}

func waitForMessage(t *testing.T, messages <-chan Message, accept func(Message) bool) Message {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for {
		select {
		case msg := <-messages:
			if accept(msg) {
				return msg
			}
		case <-timer.C:
			t.Fatal("timed out waiting for Connector message")
		}
	}
}

func commitGit(t *testing.T, workspace string, args ...string) string {
	t.Helper()
	out, err := gitOutput(context.Background(), workspace, args...)
	must(t, err)
	return out
}

func commitFile(t *testing.T, workspace, name, text string) {
	t.Helper()
	must(t, os.WriteFile(filepath.Join(workspace, name), []byte(text), 0600))
}

func commitRepository(t *testing.T) (string, Message) {
	t.Helper()
	workspace := t.TempDir()
	commitGit(t, workspace, "init", "--initial-branch=main")
	commitGit(t, workspace, "config", "user.name", "Owned Git fixture")
	commitGit(t, workspace, "config", "user.email", "owned@kabiro.local")
	commitGit(t, workspace, "config", "commit.gpgsign", "false")
	commitFile(t, workspace, "app.txt", "base\n")
	commitGit(t, workspace, "add", "-A")
	commitGit(t, workspace, "commit", "-m", "Owned base")
	return workspace, Message{
		OperationID: "owned-operation", ExpectedSHA: commitGit(t, workspace, "rev-parse", "HEAD"),
		CommitMessage: "Owned implementation", AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost",
		Branch: "kabiro/owned-change",
	}
}

func integrationFixture(t *testing.T, conflict bool) (string, Message) {
	t.Helper()
	workspace, message := commitRepository(t)
	commitGit(t, workspace, "checkout", "-b", message.Branch)
	commitFile(t, workspace, "app.txt", "ticket B\n")
	commitGit(t, workspace, "add", "-A")
	commitGit(t, workspace, "commit", "-m", "Ticket B")
	message.ExpectedSHA = commitGit(t, workspace, "rev-parse", "HEAD")
	commitGit(t, workspace, "checkout", "main")
	name := "other.txt"
	if conflict {
		name = "app.txt"
	}
	commitFile(t, workspace, name, "ticket A\n")
	commitGit(t, workspace, "add", "-A")
	commitGit(t, workspace, "commit", "-m", "Ticket A")
	message.MergeParentSHA = commitGit(t, workspace, "rev-parse", "HEAD")
	message.RepositoryURL = "file://" + workspace
	message.Action = "git-prepare-integration"
	commitGit(t, workspace, "checkout", message.Branch)
	return workspace, message
}

func nativeWorkspaceFolderAssignment(directory string) Assignment {
	a := Assignment{
		RuntimeAttemptID: "owned-attempt", Generation: 1,
		WorkspaceFolder: directory, ActorTemplatePath: ".devcontainer/devcontainer.json",
		RemoteWorkspaceFolder: "/workspace/project",
		RepositoryIdentity:    "owned-python-project", Revision: strings.Repeat("c", 40),
		Channels: []Channel{{Name: "ide", Kind: "ide"}, {Name: "app", Kind: "app"}},
	}
	a.SetNativeActorUID("owned-actor")
	return a
}

func rewriteWorkspaceMount(t *testing.T, directory string, change func(map[string]any)) {
	t.Helper()
	path := filepath.Join(directory, "primary")
	content, err := os.ReadFile(path)
	var primary []map[string]any
	if err != nil || json.Unmarshal(content, &primary) != nil || len(primary) != 1 {
		t.Fatal("primary inspection fixture is unavailable", err)
	}
	change(primary[0])
	content, err = json.Marshal(primary)
	must(t, err)
	must(t, os.WriteFile(path, content, 0600))
}

func nativeProjectServiceFixture() nativeProject {
	version := uint64(7)
	return nativeProject{
		Container: "database", EntryToken: "owned-entry",
		Assignment: Assignment{
			Version: AssignmentVersion, RuntimeAttemptID: "owned-attempt",
			Generation: 2, ControlURL: "wss://kabiro.example/internal/runtime-connect", EnvironmentVersion: &version,
		},
		Command: []string{"postgres", "-c", "listen_addresses=127.0.0.1"},
	}
}
