package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func browserInspectionFixture(t *testing.T) (protocol.Assignment, browser.RuntimeRequest, protocol.Message) {
	t.Helper()
	a := protocol.Assignment{RuntimeAttemptID: "owned-browser-attempt", Generation: 7, Channels: []protocol.Channel{{Name: "web", Kind: "app"}, {Name: "source", Kind: "source"}}}
	scope := browser.RuntimeRequest{
		SessionID: "owned-browser-session", TurnID: "owned-browser-turn", AgentSessionID: "ses_owned_browser",
		OwnerID: strings.Repeat("a", 64), ExpiresAt: time.Now().Add(20 * time.Second),
		Call: browser.ToolCall{Name: "browser-inspection", Arguments: json.RawMessage(`{"app":"web"}`)},
	}
	data, err := json.Marshal(scope)
	must(t, err)
	return a, scope, protocol.Message{Type: "operation-request", Action: "browser-inspection", OperationID: "owned-observation", AttemptID: a.RuntimeAttemptID, Generation: a.Generation, Data: string(data)}
}

func TestParentOperationsCommitRecoveryAndWakeDetection(t *testing.T) {
	release := make(chan struct{})
	ops := startParentOperations(context.Background(), func(_ context.Context, msg protocol.Message) protocol.Message {
		if msg.OperationID == "first" {
			<-release
		}
		return protocol.Message{Type: "operation-response", OperationID: msg.OperationID}
	})
	responses := make(chan protocol.Message, procutil.ParentOperationQueueLimit+2)
	srv := testutil.StartWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		for {
			var msg protocol.Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			responses <- msg
		}
	})
	a := testutil.ValidAssignment()
	a.ControlURL = testutil.WSURL(srv)
	ctrl, err := control.Dial(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer ctrl.Close()
	check(t, ops.submit(ctrl, protocol.Message{OperationID: "first"}), "first")
	accepted := 0
	for range procutil.ParentOperationQueueLimit + 2 {
		if ops.submit(ctrl, protocol.Message{OperationID: "queued"}) {
			accepted++
		}
	}
	close(release)
	firstResp := waitMsg(t, responses, func(protocol.Message) bool { return true })
	ops.stop()
	check(t, accepted >= procutil.ParentOperationQueueLimit && accepted <= procutil.ParentOperationQueueLimit+1 && firstResp.OperationID == "first", accepted, firstResp)

	// Commit recovery preserves manual files.
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	first, err := gitops.PrepareCommit(context.Background(), ws, msg)
	must(t, err)
	commitFile(t, ws, "manual.txt", "manual work after the lost response\n")
	commitFile(t, ws, "app.txt", "manual unsaved edit\n")
	before := commitGit(t, ws, "status", "--porcelain")
	msg.Action = "git-prepare-commit"
	r := handleParentOperation(context.Background(), protocol.Assignment{WorkspaceFolder: ws}, msg)
	check(t, r.Error == "" && r.CommitSHA == first && commitGit(t, ws, "rev-list", "--count", "HEAD") == "2" && commitGit(t, ws, "status", "--porcelain") == before, r)

	// SleepWithWakeDetection.
	w1, e1 := control.SleepWithWakeDetection(t.Context(), 20*time.Millisecond, nil)
	cCtx, cancel := context.WithCancel(t.Context())
	cancel()
	w2, e2 := control.SleepWithWakeDetection(cCtx, 5*time.Second, nil)
	fatalCh, wantErr := make(chan error, 1), errors.New("process exited")
	fatalCh <- wantErr
	w3, e3 := control.SleepWithWakeDetection(t.Context(), 5*time.Second, fatalCh)
	check(t, !w1 && e1 == nil && !w2 && e2 == nil && !w3 && errors.Is(e3, wantErr), "wake detection")
}

func TestBrowserInspectionScopeAndCheckoutContext(t *testing.T) {
	for _, tc := range []struct {
		name, args string
		mutate     func(*protocol.Assignment, *browser.RuntimeRequest, *protocol.Message)
		raw        func(string) string
	}{
		{"exact", "", nil, nil},
		{"attempt", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) {
			m.AttemptID = "another-attempt"
		}, nil},
		{"generation", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Generation++ }, nil},
		{"empty-attempt", "", func(a *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) {
			a.RuntimeAttemptID, m.AttemptID = "", ""
		}, nil},
		{"zero-generation", "", func(a *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) {
			a.Generation, m.Generation = 0, 0
		}, nil},
		{"operation", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.OperationID = "" }, nil},
		{"type", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Type = "http-request" }, nil},
		{"action", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) {
			m.Action = "browser-call"
		}, nil},
		{"expired", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) {
			s.ExpiresAt = time.Now().Add(-time.Second)
		}, nil},
		{"overlong", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) {
			s.ExpiresAt = time.Now().Add(31 * time.Second)
		}, nil},
		{"session", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) {
			s.SessionID = "../session"
		}, nil},
		{"turn", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.TurnID = "" }, nil},
		{"owner", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.OwnerID = "foreign" }, nil},
		{"agent-session", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) {
			s.AgentSessionID = "foreign"
		}, nil},
		{"public-tool", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) {
			s.Call.Name = "browser_screenshot"
		}, nil},
		{"undeclared-app", `{"app":"foreign"}`, nil, nil}, {"non-app-channel", `{"app":"source"}`, nil, nil},
		{"no-app", `{}`, nil, nil}, {"null-arguments", `null`, nil, nil}, {"array-arguments", `[]`, nil, nil},
		{"filesystem", `{"app":"web","path":"/foreign"}`, nil, nil}, {"git-arguments", `{"app":"web","git":["--git-dir=/foreign"]}`, nil, nil},
		{"fake-commit", `{"app":"web","headCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, nil, nil},
		{"trailing-json", "", nil, func(s string) string { return s + " {}" }},
		{"unknown-scope", "", nil, func(s string) string { return strings.TrimSuffix(s, "}") + `,"workspaceFolder":"/foreign"}` }},
		{"oversize", "", nil, func(s string) string { return s + strings.Repeat(" ", 16385) }},
	} {
		a, scope, msg := browserInspectionFixture(t)
		if tc.args != "" {
			scope.Call.Arguments = json.RawMessage(tc.args)
		}
		if tc.mutate != nil {
			tc.mutate(&a, &scope, &msg)
		}
		data, err := json.Marshal(scope)
		must(t, err)
		msg.Data = string(data)
		if tc.raw != nil {
			msg.Data = tc.raw(msg.Data)
		}
		obs, app, err := browser.DecodeInspectionRequest(msg, a)
		if tc.name != "exact" {
			check(t, err != nil, tc.name)
		} else {
			check(t, err == nil && app == "web" && obs.SessionID == scope.SessionID && obs.TurnID == scope.TurnID && obs.OwnerID == scope.OwnerID && obs.AgentSessionID == scope.AgentSessionID, tc.name, err)
		}
	}

	ws, commit := commitRepository(t)
	a, scope, _ := browserInspectionFixture(t)
	a.WorkspaceFolder = ws
	hooks := t.TempDir()
	marker := filepath.Join(hooks, "executed")
	for _, name := range []string{"fsmonitor", "post-index-change", "pre-auto-gc", "post-checkout"} {
		must(t, os.WriteFile(filepath.Join(hooks, name), []byte("#!/bin/sh\nprintf executed >> '"+marker+"'\nprintf 'owned-token\\000'\n"), 0700))
	}
	commitGit(t, ws, "config", "core.fsmonitor", filepath.Join(hooks, "fsmonitor"))
	commitGit(t, ws, "config", "core.hooksPath", hooks)
	foreign, _ := commitRepository(t)
	for k, v := range map[string]string{
		"GIT_DIR": filepath.Join(foreign, ".git"), "GIT_WORK_TREE": foreign, "GIT_INDEX_FILE": filepath.Join(foreign, ".git/index"),
		"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "core.fsmonitor", "GIT_CONFIG_VALUE_0": filepath.Join(hooks, "fsmonitor"),
		"GIT_CONFIG_KEY_1": "core.hooksPath", "GIT_CONFIG_VALUE_1": hooks,
	} {
		t.Setenv(k, v)
	}
	index, lock := filepath.Join(ws, ".git/index"), filepath.Join(ws, ".git/index.lock")
	old := time.Unix(1_600_000_000, 0)
	must(t, os.Chtimes(index, old, old))
	before, err := os.ReadFile(index)
	must(t, err)
	info, err := os.Stat(index)
	must(t, err)
	must(t, os.WriteFile(lock, []byte("owned pending writer"), 0600))
	for _, v := range []string{"clean", "tracked-dirty", "untracked-dirty"} {
		if v == "tracked-dirty" {
			commitFile(t, ws, "app.txt", "actual dirty source\n")
		} else if v == "untracked-dirty" {
			commitFile(t, ws, "app.txt", "base\n")
			commitFile(t, ws, "manual.txt", "actual untracked source\n")
		}
		started := time.Now()
		obs, err := readBrowserCheckoutContext(t.Context(), a, scope, "web")
		must(t, err)
		at, tErr := time.Parse(time.RFC3339Nano, obs.ObservedAt)
		_, mErr := os.Stat(marker)
		after, _ := os.ReadFile(index)
		afterInfo, _ := os.Stat(index)
		lockData, _ := os.ReadFile(lock)
		check(t, obs.HeadCommit == commit.ExpectedSHA && obs.WorkingTreeModified == (v != "clean") && obs.App == "web" &&
			obs.AttemptID == a.RuntimeAttemptID && obs.Generation == a.Generation && obs.SessionID == scope.SessionID && obs.TurnID == scope.TurnID &&
			tErr == nil && !at.Before(started) && !at.After(time.Now()) && os.IsNotExist(mErr) && bytes.Equal(before, after) &&
			os.SameFile(info, afterInfo) && info.ModTime().Equal(afterInfo.ModTime()) && string(lockData) == "owned pending writer", v)
	}

	symDir, nestedDir := filepath.Join(t.TempDir(), "project"), filepath.Join(ws, "nested")
	must(t, os.Symlink(ws, symDir))
	must(t, os.Mkdir(nestedDir, 0700))
	cancelledCtx, cancelNow := context.WithCancel(t.Context())
	cancelNow()
	for _, tc := range []struct {
		name, folder, app string
		ctx               context.Context
	}{
		{"relative", "project", "web", t.Context()}, {"unclean", ws + "/.", "web", t.Context()},
		{"symlink", symDir, "web", t.Context()}, {"undeclared-app", ws, "foreign", t.Context()},
		{"non-app", ws, "source", t.Context()}, {"cancelled", ws, "web", cancelledCtx},
		{"not-a-checkout", t.TempDir(), "web", t.Context()}, {"nested-not-root", nestedDir, "web", t.Context()},
	} {
		cur := a
		cur.WorkspaceFolder = tc.folder
		obs, err := readBrowserCheckoutContext(tc.ctx, cur, scope, tc.app)
		check(t, err != nil && obs == nil, tc.name)
	}
}
