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

var sourceReqSeq atomic.Uint64

func TestParentSourceControlCASBoundariesWatchAndRejections(t *testing.T) {
	root := t.TempDir()
	src, err := workspacefiles.Open(root)
	testutil.Must(t, err)
	t.Cleanup(func() { src.Close() })
	svc, err := workspacefiles.NewService(src, "workspace-a")
	testutil.Must(t, err)
	t.Cleanup(svc.Revoke)
	msgs := make(chan protocol.Message, 128)
	conn := dialWSFixture(t, func(c *websocket.Conn) {
		for m := (protocol.Message{}); ReadMessage(c, &m) == nil; m = (protocol.Message{}) {
			msgs <- m
		}
	})
	streams := NewParentSourceStreams(svc.Handle)

	reply := func() (status int, body []byte) {
		for {
			select {
			case m := <-msgs:
				switch m.Type {
				case "http-response":
					status = m.Status
				case "stream-data":
					body = append(body, m.RawData...)
				case "stream-end", "stream-error":
					return status, body
				}
			case <-time.After(3 * time.Second):
				t.Fatal("timeout")
			}
		}
	}
	rawWrite := func(p string, content []byte, want int) []byte {
		id := fmt.Sprintf("w-%d", sourceReqSeq.Add(1))
		streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: id, Channel: "source", Method: http.MethodPost, Path: "/v1/workspaces/workspace-a/write", BodyStream: true, Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape(p)}})
		streams.WriteBody(id, content)
		streams.EndBody(id)
		st, res := reply()
		testutil.Check(t, st == want, p, st)
		return res
	}
	rawRead := func(ws, p string, want int) []byte {
		streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: fmt.Sprintf("r-%d", sourceReqSeq.Add(1)), Channel: "source", Method: http.MethodPost, Path: "/v1/workspaces/" + ws + "/read", Headers: map[string]string{"x-kabiro-source-raw": "1", "x-kabiro-source-path": url.PathEscape(p)}})
		st, res := reply()
		testutil.Check(t, st == want, p, st)
		return res
	}
	first := rawWrite("private.txt", []byte("owned-private"), 200)
	testutil.Check(t, string(rawWrite("private.txt", []byte("owned-private"), 200)) == string(first), "replay")
	rawWrite("private.txt", []byte("blind"), 409)
	outside := filepath.Join(t.TempDir(), "outside")
	testutil.Must(t, os.WriteFile(outside, []byte("outside"), 0600))
	testutil.Must(t, os.Symlink(outside, filepath.Join(root, "sym")))
	for _, p := range []string{"../outside", ".git/config", "sym", "/etc/passwd"} {
		rawRead("workspace-a", p, 403)
	}
	enc, _ := json.Marshal(map[string]any{"search": map[string]any{"query": "owned-private"}})
	streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: "s1", Channel: "source", Method: http.MethodPost, Path: "/v1/workspaces/workspace-a/search", Data: base64.StdEncoding.EncodeToString(enc)})
	sSt, sRes := reply()
	testutil.Check(t, sSt == 200 && strings.Contains(string(sRes), "private.txt") && !strings.Contains(string(rawRead("workspace-b", "private.txt", 404)), "owned"), "search/scope")

	streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: "watch", Channel: "source", Method: "GET", Path: "/v1/workspaces/workspace-a/events"})
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { return m.Type == "http-response" && m.Status == 200 })
	testutil.Must(t, os.WriteFile(filepath.Join(root, "a.txt"), []byte("w"), 0600))
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { b, _ := m.PayloadBytes(); return strings.Contains(string(b), "a.txt") })
	streams.Close("watch")
	testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { return m.Type == "stream-end" })

	streams.Start(t.Context(), conn, protocol.Message{Type: "http-request", StreamID: "b1", Channel: "app", Method: "POST", Path: "/v1/workspaces/workspace-a/read"})
	st, _ := reply()
	testutil.Check(t, st == 0 && len(ParentChannels(protocol.Assignment{})) == 0, st)
}
