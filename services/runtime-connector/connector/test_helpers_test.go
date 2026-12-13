package connector

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/protocol"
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

func startChild(t *testing.T, ctx context.Context, a protocol.Assignment, token string) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- RunChild(ctx, a, token) }()
	return done
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func validAssignment() protocol.Assignment {
	return protocol.Assignment{
		Version:               protocol.AssignmentVersion,
		RuntimeAttemptID:      "runtime-test",
		Generation:            1,
		WorkspaceFolder:    "/workspace/outer",
		RepositoryURL:      "file:///kabiro/source/project.bundle",
		RepositoryIdentity:    "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision:              "main",
		ActorTemplatePath:     ".devcontainer/devcontainer.json",
		ControlURL:            "wss://kabiro.example.test/runtime/connect",
		Channels: []protocol.Channel{{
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
		up.Subprotocols = []string{protocol.ConnectorProtocol}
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

func waitForMessage(t *testing.T, messages <-chan protocol.Message, accept func(protocol.Message) bool) protocol.Message {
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
	out, err := gitops.GitOutput(context.Background(), workspace, args...)
	must(t, err)
	return out
}

func commitFile(t *testing.T, workspace, name, text string) {
	t.Helper()
	must(t, os.WriteFile(filepath.Join(workspace, name), []byte(text), 0600))
}

func commitRepository(t *testing.T) (string, protocol.Message) {
	t.Helper()
	workspace := t.TempDir()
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
