package control

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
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
	src, err := workspacefiles.Open(root)
	testutil.Must(t, err)
	t.Cleanup(func() { src.Close() })
	svc, err := workspacefiles.NewService(src, ws)
	testutil.Must(t, err)
	t.Cleanup(svc.Revoke)
	msgs := make(chan protocol.Message, 128)
	_, conn := dialWSFixture(t, testutil.ValidAssignment(), func(c *websocket.Conn) {
		for m := (protocol.Message{}); ReadMessage(c, &m) == nil; m = (protocol.Message{}) {
			msgs <- m
		}
	})
	return NewParentSourceStreams(svc.Handle), conn, msgs, root
}

func sourceMessage(t *testing.T, ws, op string, body any) protocol.Message {
	t.Helper()
	enc, err := json.Marshal(body)
	testutil.Must(t, err)
	return protocol.Message{
		Type: "http-request", StreamID: fmt.Sprintf("owned-%d", sourceRequestNumber.Add(1)), Channel: "source",
		Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/" + op, Data: base64.StdEncoding.EncodeToString(enc),
	}
}

func sourceReply(t *testing.T, msgs <-chan protocol.Message) (int, []byte) {
	t.Helper()
	var status int
	var body []byte
	for {
		select {
		case m := <-msgs:
			switch m.Type {
			case "http-response":
				status = m.Status
			case "stream-data":
				testutil.Check(t, m.RawData != nil, "binary frame")
				part, err := m.PayloadBytes()
				testutil.Must(t, err)
				body = append(body, part...)
			case "stream-end", "stream-error":
				return status, body
			}
		case <-time.After(3 * time.Second):
			t.Fatal("source reply timeout")
		}
	}
}

func TestParentSourceControlCASBoundariesWatchAndRejections(t *testing.T) {
	streams, conn, msgs, root := parentSourceFixture(t, "workspace-a")
	call := func(ws, op string, body any, want int) []byte {
		t.Helper()
		streams.Start(t.Context(), conn, sourceMessage(t, ws, op, body))
		st, res := sourceReply(t, msgs)
		testutil.Checkf(t, st == want, "%s: %d want %d", op, st, want)
		return res
	}
	rawRead := func(ws, p string, want int) []byte {
		t.Helper()
		id := fmt.Sprintf("src-%d", sourceRequestNumber.Add(1))
		streams.Start(t.Context(), conn, protocol.Message{
			Type: "http-request", StreamID: id, Channel: "source", Method: http.MethodPost,
			Path: "/v1/workspaces/" + ws + "/read",
			Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape(p)},
		})
		st, res := sourceReply(t, msgs)
		testutil.Checkf(t, st == want, "read %s: %d want %d", p, st, want)
		return res
	}
	rawWrite := func(ws, p string, content []byte, ver string, want int) []byte {
		t.Helper()
		id := fmt.Sprintf("src-%d", sourceRequestNumber.Add(1))
		streams.Start(t.Context(), conn, protocol.Message{
			Type: "http-request", StreamID: id, Channel: "source", Method: http.MethodPost,
			Path: "/v1/workspaces/" + ws + "/write", BodyStream: true,
			Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape(p), "x-kabiro-source-version": ver},
		})
		streams.WriteBody(id, content)
		streams.EndBody(id)
		st, res := sourceReply(t, msgs)
		testutil.Checkf(t, st == want, "write %s: %d want %d", p, st, want)
		return res
	}
	first := rawWrite("workspace-a", "private.txt", []byte("owned-private"), "", 200)
	testutil.Check(t, string(rawWrite("workspace-a", "private.txt", []byte("owned-private"), "", 200)) == string(first), "replay")
	rawWrite("workspace-a", "private.txt", []byte("blind"), "", 409)
	outside := filepath.Join(t.TempDir(), "outside")
	testutil.Must(t, os.WriteFile(outside, []byte("outside-private"), 0600))
	testutil.Must(t, os.Symlink(outside, filepath.Join(root, "symlink")))
	testutil.Must(t, os.Link(outside, filepath.Join(root, "hardlink")))
	for _, p := range []string{"../outside", ".git/config", "symlink", "hardlink", "/etc/passwd"} {
		rawRead("workspace-a", p, 403)
	}
	cur, err := os.ReadFile(filepath.Join(root, "private.txt"))
	testutil.Check(t, err == nil && string(cur) == "owned-private" && !strings.Contains(string(rawRead("workspace-b", "private.txt", 404)), "owned-private") &&
		strings.Contains(string(call("workspace-a", "search", map[string]any{"search": map[string]any{"query": "owned-private"}}, 200)), "private.txt"), "boundaries/search")

	// Watch + close.
	streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: "watch", Channel: "source", Method: "GET", Path: "/v1/workspaces/workspace-a/events"})
	resp := testutil.WaitForMessage(t, msgs, func(protocol.Message) bool { return true })
	testutil.Check(t, resp.Type == "http-response" && resp.Status == 200, resp)
	testutil.Must(t, os.WriteFile(filepath.Join(root, "atomic.tmp"), []byte("watch"), 0600))
	testutil.Must(t, os.Rename(filepath.Join(root, "atomic.tmp"), filepath.Join(root, "atomic.txt")))
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool {
		b, _ := m.PayloadBytes()
		return strings.Contains(string(b), "atomic.txt")
	})
	streams.Close("watch")
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { return m.Type == "stream-end" })

	// Proxy & channel rejections.
	for _, mut := range []func(*protocol.Message){
		func(m *protocol.Message) { m.Channel = "app" },
		func(m *protocol.Message) { m.Path = "http://outside.invalid/v1/workspaces/workspace-a/read" },
		func(m *protocol.Message) { m.Path += "?token=forged" },
		func(m *protocol.Message) { m.Method = "CONNECT" },
		func(m *protocol.Message) { m.Data = "!invalid" },
	} {
		msg := sourceMessage(t, "workspace-a", "read", map[string]string{"path": "private.txt"})
		mut(&msg)
		streams.Start(t.Context(), conn, msg)
		st, _ := sourceReply(t, msgs)
		testutil.Check(t, st == 0, st)
	}
	testutil.Check(t, len(ParentChannels(protocol.Assignment{})) == 0, "channels")
}
