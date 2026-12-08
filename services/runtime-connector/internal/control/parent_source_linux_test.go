package control

import (
	"context"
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
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

var sourceRequestNumber atomic.Uint64

func parentSourceFixture(t *testing.T, ws string) (*ParentSourceStreams, *Connection, <-chan protocol.Message, string) {
	t.Helper()
	root := t.TempDir()
	source, err := workspacefiles.Open(root)
	must(t, err)
	t.Cleanup(func() { source.Close() })
	access := workspacefiles.Access{WorkspaceID: ws, ServiceID: "source-" + ws, Epoch: 1, WriterEpoch: 1, Token: strings.Repeat("a", 32)}
	svc, err := workspacefiles.NewService(source, access)
	must(t, err)
	t.Cleanup(svc.Revoke)
	streams := NewParentSourceStreams(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+access.Token)
		r.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
		r.Header.Set("X-Kabiro-Source-Epoch", "1")
		svc.ServeHTTP(w, r)
	}))
	msgs := make(chan protocol.Message, 128)
	_, conn := dialWSFixture(t, validAssignment(), func(c *websocket.Conn) {
		for {
			var m protocol.Message
			if c.ReadJSON(&m) != nil {
				return
			}
			msgs <- m
		}
	})
	return streams, conn, msgs, root
}

func sourceMessage(t *testing.T, ws, op, epoch string, body any) protocol.Message {
	t.Helper()
	enc, err := json.Marshal(body)
	must(t, err)
	return protocol.Message{
		Type: "http-request", StreamID: fmt.Sprintf("owned-%d", sourceRequestNumber.Add(1)), Channel: "source",
		Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/" + op,
		Headers: map[string]string{"x-kabiro-writer-epoch": epoch}, Data: base64.StdEncoding.EncodeToString(enc),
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
				part, err := base64.StdEncoding.DecodeString(m.Data)
				must(t, err)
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
	call := func(ws, op, epoch string, body any, want int) []byte {
		t.Helper()
		streams.Start(context.Background(), conn, sourceMessage(t, ws, op, epoch, body))
		status, res := sourceReply(t, msgs)
		if status != want {
			t.Fatalf("%s: status %d, expected %d", op, status, want)
		}
		return res
	}
	create := map[string]any{"path": "private.txt", "content": []byte("owned-private")}
	first := call("workspace-a", "write", "1", create, 200)
	if string(call("workspace-a", "write", "1", create, 200)) != string(first) {
		t.Fatal("lost save reply created a different result")
	}
	for _, epoch := range []string{"", "0", "2"} {
		call("workspace-a", "write", epoch, map[string]any{"path": "private.txt", "content": []byte("stale")}, 409)
	}
	call("workspace-a", "write", "1", map[string]any{"path": "private.txt", "content": []byte("blind")}, 409)
	outside := filepath.Join(t.TempDir(), "outside")
	must(t, os.WriteFile(outside, []byte("outside-private"), 0600))
	must(t, os.Symlink(outside, filepath.Join(root, "symlink")))
	must(t, os.Link(outside, filepath.Join(root, "hardlink")))
	for _, p := range []string{"../outside", ".git/config", "symlink", "hardlink", "/etc/passwd"} {
		call("workspace-a", "read", "", map[string]string{"path": p}, 403)
	}
	if strings.Contains(string(call("workspace-b", "read", "", map[string]string{"path": "private.txt"}, 404)), "owned-private") {
		t.Fatal("cross-Workspace denial leaked Source")
	}
	if cur, err := os.ReadFile(filepath.Join(root, "private.txt")); err != nil || string(cur) != "owned-private" {
		t.Fatal("canonical tree was not preserved")
	}
	if !strings.Contains(string(call("workspace-a", "search", "", map[string]any{"search": map[string]any{"query": "owned-private"}}, 200)), "private.txt") {
		t.Fatal("search did not inspect canonical Source")
	}
}

func TestParentSourceWatchAndCancellationStayOnTheirOriginalConnection(t *testing.T) {
	streams, conn, msgs, root := parentSourceFixture(t, "workspace-a")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	streams.Start(ctx, conn, protocol.Message{Type: "http-request", StreamID: "watch", Channel: "source", Method: "GET", Path: "/v1/workspaces/workspace-a/events"})
	select {
	case m := <-msgs:
		if m.Type != "http-response" || m.Status != 200 {
			t.Fatal("watch did not return authenticated headers")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("watch did not open")
	}
	must(t, os.WriteFile(filepath.Join(root, "atomic.tmp"), []byte("watch"), 0600))
	must(t, os.Rename(filepath.Join(root, "atomic.tmp"), filepath.Join(root, "atomic.txt")))
	deadline := time.After(3 * time.Second)
	for {
		select {
		case m := <-msgs:
			if data, _ := base64.StdEncoding.DecodeString(m.Data); strings.Contains(string(data), "atomic.txt") {
				streams.Close("watch")
				for {
					select {
					case ended := <-msgs:
						if ended.Type == "stream-end" {
							return
						}
					case <-deadline:
						t.Fatal("closed Source watch retained its stream")
					}
				}
			}
		case <-deadline:
			t.Fatal("Source watch did not observe atomic save")
		}
	}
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
		msg := sourceMessage(t, "workspace-a", "read", "", map[string]string{"path": "private.txt"})
		mutate(&msg)
		streams.Start(context.Background(), conn, msg)
		if status, _ := sourceReply(t, msgs); status != 0 {
			t.Fatal("unsupported Parent proxy target reached Source")
		}
	}
	if fmt.Sprint(ParentChannels(protocol.Assignment{})) != "[]" {
		t.Fatal("Project assignment advertised native Source")
	}
}
