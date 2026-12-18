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
	"sync/atomic"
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

func TestParentOperationsRunInOrderAndReportAFullQueue(t *testing.T) {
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
	testutil.Must(t, err)
	defer ctrl.Close()
	testutil.Check(t, ops.submit(ctrl, protocol.Message{OperationID: "first"}), "first operation refused")
	accepted := 0
	for range procutil.ParentOperationQueueLimit + 2 {
		if ops.submit(ctrl, protocol.Message{OperationID: "queued"}) {
			accepted++
		}
	}
	testutil.Checkf(t, accepted >= procutil.ParentOperationQueueLimit && accepted <= procutil.ParentOperationQueueLimit+1, "queue admitted %d", accepted)
	close(release)
	select {
	case msg := <-responses:
		testutil.Checkf(t, msg.OperationID == "first", "out of order: %#v", msg)
	case <-time.After(3 * time.Second):
		t.Fatal("first operation never responded")
	}
	ops.stop()
}

func TestPrepareCommitRecoveryPreservesManualFiles(t *testing.T) {
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	first, err := gitops.PrepareCommit(context.Background(), ws, msg)
	testutil.Must(t, err)
	commitFile(t, ws, "manual.txt", "manual work after the lost response\n")
	commitFile(t, ws, "app.txt", "manual unsaved edit\n")
	before := commitGit(t, ws, "status", "--porcelain")
	msg.Action = "git-prepare-commit"
	r := handleParentOperation(context.Background(), protocol.Assignment{WorkspaceFolder: ws}, msg)
	testutil.Checkf(t, r.Error == "" && r.CommitSHA == first && commitGit(t, ws, "rev-list", "--count", "HEAD") == "2" && commitGit(t, ws, "status", "--porcelain") == before, "commit recovery mismatch: %+v", r)
}

func browserInspectionFixture(t *testing.T) (protocol.Assignment, browser.RuntimeRequest, protocol.Message) {
	t.Helper()
	a := protocol.Assignment{RuntimeAttemptID: "owned-browser-attempt", Generation: 7, Channels: []protocol.Channel{{Name: "web", Kind: "app"}, {Name: "source", Kind: "source"}}}
	scope := browser.RuntimeRequest{
		SessionID: "owned-browser-session", TurnID: "owned-browser-turn", AgentSessionID: "ses_owned_browser",
		OwnerID: strings.Repeat("a", 64), ExpiresAt: time.Now().Add(20 * time.Second),
		Call: browser.ToolCall{Name: "browser-inspection", Arguments: json.RawMessage(`{"app":"web"}`)},
	}
	data, err := json.Marshal(scope)
	testutil.Must(t, err)
	return a, scope, protocol.Message{Type: "operation-request", Action: "browser-inspection", OperationID: "owned-observation", AttemptID: a.RuntimeAttemptID, Generation: a.Generation, Data: string(data)}
}

func TestBrowserInspectionRequiresExactFreshPrivateScope(t *testing.T) {
	cases := []struct {
		name   string
		args   string
		mutate func(*protocol.Assignment, *browser.RuntimeRequest, *protocol.Message)
		raw    func(string) string
	}{
		{"exact", "", nil, nil},
		{"attempt", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.AttemptID = "another-attempt" }, nil},
		{"generation", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Generation++ }, nil},
		{"empty-attempt", "", func(a *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { a.RuntimeAttemptID, m.AttemptID = "", "" }, nil},
		{"zero-generation", "", func(a *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { a.Generation, m.Generation = 0, 0 }, nil},
		{"operation", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.OperationID = "" }, nil},
		{"type", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Type = "http-request" }, nil},
		{"action", "", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Action = "browser-call" }, nil},
		{"expired", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.ExpiresAt = time.Now().Add(-time.Second) }, nil},
		{"overlong", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.ExpiresAt = time.Now().Add(31 * time.Second) }, nil},
		{"session", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.SessionID = "../session" }, nil},
		{"turn", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.TurnID = "" }, nil},
		{"owner", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.OwnerID = "foreign" }, nil},
		{"agent-session", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.AgentSessionID = "foreign" }, nil},
		{"public-tool", "", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Name = "browser_screenshot" }, nil},
		{"undeclared-app", `{"app":"foreign"}`, nil, nil},
		{"non-app-channel", `{"app":"source"}`, nil, nil},
		{"no-app", `{}`, nil, nil},
		{"null-arguments", `null`, nil, nil},
		{"array-arguments", `[]`, nil, nil},
		{"filesystem", `{"app":"web","path":"/foreign"}`, nil, nil},
		{"git-arguments", `{"app":"web","git":["--git-dir=/foreign"]}`, nil, nil},
		{"fake-commit", `{"app":"web","headCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, nil, nil},
		{"trailing-json", "", nil, func(s string) string { return s + " {}" }},
		{"unknown-scope", "", nil, func(s string) string { return strings.TrimSuffix(s, "}") + `,"workspaceFolder":"/foreign"}` }},
		{"oversize", "", nil, func(s string) string { return s + strings.Repeat(" ", 16385) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, scope, msg := browserInspectionFixture(t)
			if tc.args != "" {
				scope.Call.Arguments = json.RawMessage(tc.args)
			}
			if tc.mutate != nil {
				tc.mutate(&a, &scope, &msg)
			}
			data, err := json.Marshal(scope)
			testutil.Must(t, err)
			msg.Data = string(data)
			if tc.raw != nil {
				msg.Data = tc.raw(msg.Data)
			}
			obs, app, err := browser.DecodeInspectionRequest(msg, a)
			if tc.name != "exact" {
				testutil.Check(t, err != nil, "unadmitted inspection scope reached Source reader")
				return
			}
			sameScope := obs.SessionID == scope.SessionID && obs.TurnID == scope.TurnID && obs.OwnerID == scope.OwnerID && obs.AgentSessionID == scope.AgentSessionID
			testutil.Checkf(t, err == nil && app == "web" && sameScope, "private scope rejected: %q %+v %v", app, obs, err)
		})
	}
}

func TestBrowserCheckoutContextReadsActualGitWithoutHooksFsmonitorOrIndexWrites(t *testing.T) {
	ws, commit := commitRepository(t)
	a, scope, _ := browserInspectionFixture(t)
	a.WorkspaceFolder = ws
	hooks := t.TempDir()
	marker := filepath.Join(hooks, "executed")
	for _, name := range []string{"fsmonitor", "post-index-change", "pre-auto-gc", "post-checkout"} {
		testutil.Must(t, os.WriteFile(filepath.Join(hooks, name), []byte("#!/bin/sh\nprintf executed >> '"+marker+"'\nprintf 'owned-token\\000'\n"), 0700))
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
	index := filepath.Join(ws, ".git/index")
	old := time.Unix(1_600_000_000, 0)
	testutil.Must(t, os.Chtimes(index, old, old))
	before, err := os.ReadFile(index)
	testutil.Must(t, err)
	info, err := os.Stat(index)
	testutil.Must(t, err)
	lock := filepath.Join(ws, ".git/index.lock")
	testutil.Must(t, os.WriteFile(lock, []byte("owned pending writer"), 0600))
	for _, v := range []string{"clean", "tracked-dirty", "untracked-dirty"} {
		t.Run(v, func(t *testing.T) {
			if v == "tracked-dirty" {
				commitFile(t, ws, "app.txt", "actual dirty source\n")
			} else if v == "untracked-dirty" {
				commitFile(t, ws, "app.txt", "base\n")
				commitFile(t, ws, "manual.txt", "actual untracked source\n")
			}
			started := time.Now()
			obs, err := readBrowserCheckoutContext(t.Context(), a, scope, "web")
			testutil.Must(t, err)
			testutil.Checkf(t, obs.HeadCommit == commit.ExpectedSHA && obs.WorkingTreeModified == (v != "clean") && obs.App == "web" && obs.AttemptID == a.RuntimeAttemptID && obs.Generation == a.Generation && obs.SessionID == scope.SessionID && obs.TurnID == scope.TurnID, "context mismatch: %+v", obs)
			at, err := time.Parse(time.RFC3339Nano, obs.ObservedAt)
			testutil.Check(t, err == nil && !at.Before(started) && !at.After(time.Now()), "observation timestamp not fresh")
			_, mErr := os.Stat(marker)
			after, rErr := os.ReadFile(index)
			afterInfo, sErr := os.Stat(index)
			lockData, lErr := os.ReadFile(lock)
			testutil.Check(t, os.IsNotExist(mErr) && rErr == nil && bytes.Equal(before, after) && sErr == nil && os.SameFile(info, afterInfo) && info.ModTime().Equal(afterInfo.ModTime()) && info.Mode() == afterInfo.Mode() && lErr == nil && string(lockData) == "owned pending writer", "read-only inspection ran hooks or modified index/lock")
		})
	}
}

func TestBrowserCheckoutContextRejectsUnadmittedPathsAppsAndCancelledReads(t *testing.T) {
	ws, _ := commitRepository(t)
	a, scope, _ := browserInspectionFixture(t)
	for _, v := range []string{"relative", "unclean", "symlink", "undeclared-app", "non-app", "cancelled", "not-a-checkout", "nested-not-root"} {
		t.Run(v, func(t *testing.T) {
			cur, app, ctx := a, "web", t.Context()
			cur.WorkspaceFolder = ws
			switch v {
			case "relative":
				cur.WorkspaceFolder = "project"
			case "unclean":
				cur.WorkspaceFolder = ws + "/."
			case "symlink":
				cur.WorkspaceFolder = filepath.Join(t.TempDir(), "project")
				testutil.Must(t, os.Symlink(ws, cur.WorkspaceFolder))
			case "undeclared-app":
				app = "foreign"
			case "non-app":
				app = "source"
			case "cancelled":
				var cancel context.CancelFunc
				ctx, cancel = context.WithCancel(ctx)
				cancel()
			case "not-a-checkout":
				cur.WorkspaceFolder = t.TempDir()
			case "nested-not-root":
				cur.WorkspaceFolder = filepath.Join(ws, "nested")
				testutil.Must(t, os.Mkdir(cur.WorkspaceFolder, 0700))
			}
			obs, err := readBrowserCheckoutContext(ctx, cur, scope, app)
			testutil.Checkf(t, err != nil && obs == nil, "unadmitted inspection succeeded: %+v %v", obs, err)
		})
	}
}

func TestSleepWithWakeDetection(t *testing.T) {
	t.Run("normal-delay", func(t *testing.T) {
		base := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		var tick atomic.Int64
		wake, fatalErr := control.SleepWithWakeDetectionClock(t.Context(), 30*time.Millisecond, nil, func() time.Time {
			return base.Add(time.Duration(tick.Add(1)) * 15 * time.Millisecond)
		})
		testutil.Checkf(t, !wake && fatalErr == nil, "normal delay mismatch: wake=%v fatal=%v", wake, fatalErr)
	})

	t.Run("wall-clock-jump-wakes-immediately", func(t *testing.T) {
		base := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		var calls atomic.Int32
		started := time.Now()
		wake, fatalErr := control.SleepWithWakeDetectionClock(t.Context(), 5*time.Second, nil, func() time.Time {
			if calls.Add(1) == 1 {
				return base
			}
			return base.Add(30 * time.Second)
		})
		elapsed := time.Since(started)
		testutil.Checkf(t, wake && fatalErr == nil && elapsed < time.Second, "wall-clock jump did not wake immediately: wake=%v fatal=%v elapsed=%v", wake, fatalErr, elapsed)
	})

	t.Run("context-cancel-and-fatal-channel", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		wake, fatalErr := control.SleepWithWakeDetection(ctx, 5*time.Second, nil)
		testutil.Checkf(t, !wake && fatalErr == nil, "canceled sleep mismatch: wake=%v fatal=%v", wake, fatalErr)

		fatalCh := make(chan error, 1)
		wantErr := errors.New("process exited")
		fatalCh <- wantErr
		wake, fatalErr = control.SleepWithWakeDetection(t.Context(), 5*time.Second, fatalCh)
		testutil.Checkf(t, !wake && errors.Is(fatalErr, wantErr), "fatal channel mismatch: wake=%v fatal=%v", wake, fatalErr)
	})
}
