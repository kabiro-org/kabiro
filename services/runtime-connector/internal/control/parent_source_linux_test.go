package control

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

var sourceRequestNumber atomic.Uint64

func parentSourceFixture(t *testing.T, ws string) (*ParentSourceStreams, *Connection, <-chan protocol.Message, string) {
	t.Helper()
	root := t.TempDir()
	source, err := workspacefiles.Open(root)
	testutil.Must(t, err)
	t.Cleanup(func() { source.Close() })
	access := workspacefiles.Access{WorkspaceID: ws, ServiceID: "source-" + ws, Epoch: 1, Token: strings.Repeat("a", 32)}
	svc, err := workspacefiles.NewService(source, access)
	testutil.Must(t, err)
	t.Cleanup(svc.Revoke)
	streams := NewParentSourceStreams(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+access.Token)
		r.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
		r.Header.Set("X-Kabiro-Source-Epoch", "1")
		svc.ServeHTTP(w, r)
	}))
	msgs := make(chan protocol.Message, 128)
	_, conn := dialWSFixture(t, testutil.ValidAssignment(), func(c *websocket.Conn) {
		for {
			var m protocol.Message
			if ReadMessage(c, &m) != nil {
				return
			}
			msgs <- m
		}
	})
	return streams, conn, msgs, root
}

func sourceMessage(t *testing.T, ws, op string, body any) protocol.Message {
	t.Helper()
	enc, err := json.Marshal(body)
	testutil.Must(t, err)
	return protocol.Message{
		Type: "http-request", StreamID: fmt.Sprintf("owned-%d", sourceRequestNumber.Add(1)), Channel: "source",
		Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/" + op,
		Data: base64.StdEncoding.EncodeToString(enc),
	}
}

func sourceReply(t *testing.T, msgs <-chan protocol.Message) (int, []byte) {
	t.Helper()
	status := 0
	var body []byte
	for {
		select {
		case m := <-msgs:
			switch m.Type {
			case "http-response":
				status = m.Status
			case "stream-data":
				testutil.Check(t, m.RawData != nil, "Source stream-data did not use binary framing")
				part, err := m.PayloadBytes()
				testutil.Must(t, err)
				body = append(body, part...)
			case "stream-end", "stream-error":
				return status, body
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Source did not settle on its Parent connection")
		}
	}
}

func TestParentSourceControlUsesCanonicalTreeFencesCASAndPathBoundaries(t *testing.T) {
	streams, conn, msgs, root := parentSourceFixture(t, "workspace-a")
	call := func(ws, op string, body any, want int) []byte {
		t.Helper()
		streams.Start(t.Context(), conn, sourceMessage(t, ws, op, body))
		status, res := sourceReply(t, msgs)
		testutil.Checkf(t, status == want, "%s: status %d, expected %d", op, status, want)
		return res
	}
	create := map[string]any{"path": "private.txt", "content": []byte("owned-private")}
	first := call("workspace-a", "write", create, 200)
	testutil.Check(t, string(call("workspace-a", "write", create, 200)) == string(first), "lost save reply created a different result")
	call("workspace-a", "write", map[string]any{"path": "private.txt", "content": []byte("blind")}, 409)
	outside := filepath.Join(t.TempDir(), "outside")
	testutil.Must(t, os.WriteFile(outside, []byte("outside-private"), 0600))
	testutil.Must(t, os.Symlink(outside, filepath.Join(root, "symlink")))
	testutil.Must(t, os.Link(outside, filepath.Join(root, "hardlink")))
	for _, p := range []string{"../outside", ".git/config", "symlink", "hardlink", "/etc/passwd"} {
		call("workspace-a", "read", map[string]string{"path": p}, 403)
	}
	testutil.Check(t, !strings.Contains(string(call("workspace-b", "read", map[string]string{"path": "private.txt"}, 404)), "owned-private"), "cross-Workspace denial leaked Source")
	cur, err := os.ReadFile(filepath.Join(root, "private.txt"))
	testutil.Check(t, err == nil && string(cur) == "owned-private", "canonical tree was not preserved")
	testutil.Check(t, strings.Contains(string(call("workspace-a", "search", map[string]any{"search": map[string]any{"query": "owned-private"}}, 200)), "private.txt"), "search did not inspect canonical Source")
}

func TestParentSourceWatchAndCancellationStayOnTheirOriginalConnection(t *testing.T) {
	streams, conn, msgs, root := parentSourceFixture(t, "workspace-a")
	streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: "watch", Channel: "source", Method: "GET", Path: "/v1/workspaces/workspace-a/events"})
	first := testutil.WaitForMessage(t, msgs, func(protocol.Message) bool { return true })
	testutil.Check(t, first.Type == "http-response" && first.Status == 200, "watch did not return authenticated headers")
	testutil.Must(t, os.WriteFile(filepath.Join(root, "atomic.tmp"), []byte("watch"), 0600))
	testutil.Must(t, os.Rename(filepath.Join(root, "atomic.tmp"), filepath.Join(root, "atomic.txt")))
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool {
		data, _ := m.PayloadBytes()
		return strings.Contains(string(data), "atomic.txt")
	})
	streams.Close("watch")
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { return m.Type == "stream-end" })
}

func TestParentSourceRejectsProxyTargetsAndUndeclaredChannels(t *testing.T) {
	streams, conn, msgs, _ := parentSourceFixture(t, "workspace-a")
	for _, mutate := range []func(*protocol.Message){
		func(m *protocol.Message) { m.Channel = "app" },
		func(m *protocol.Message) { m.Path = "http://outside.invalid/v1/workspaces/workspace-a/read" },
		func(m *protocol.Message) { m.Path += "?token=forged" },
		func(m *protocol.Message) { m.Method = "CONNECT" },
		func(m *protocol.Message) { m.Data = "!invalid" },
	} {
		msg := sourceMessage(t, "workspace-a", "read", map[string]string{"path": "private.txt"})
		mutate(&msg)
		streams.Start(t.Context(), conn, msg)
		status, _ := sourceReply(t, msgs)
		testutil.Check(t, status == 0, "unsupported Parent proxy target reached Source")
	}
	testutil.Check(t, fmt.Sprint(ParentChannels(protocol.Assignment{})) == "[]", "Project assignment advertised native Source")
}
