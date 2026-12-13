package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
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
)

func TestParentControlRejectsObsoleteOperations(t *testing.T) {
	for _, action := range []string{"source-drain", "browser-call", "browser-renew", "browser-close", "browser-recording-start", "browser-recording-finish", "browser-recording-chunk"} {
		msg := protocol.Message{Type: "operation-request", OperationID: "retired-parent-request", Action: action}
		r := handleParentOperation(context.Background(), validAssignment(), msg)
		checkf(t, r.Type == "operation-response" && r.OperationID == msg.OperationID && r.Action == action && r.Error == "unsupported parent operation" && r.Data == "", "obsolete route: %+v", r)
	}
}

func TestParentOperationsRunInOrderAndReportAFullQueue(t *testing.T) {
	release := make(chan struct{})
	ops := startParentOperations(context.Background(), func(_ context.Context, msg protocol.Message) protocol.Message {
		if msg.OperationID == "first" {
			<-release
		}
		return protocol.Message{Type: "operation-response", OperationID: msg.OperationID}
	})
	responses := make(chan protocol.Message, procutil.ParentOperationQueueLimit+2)
	srv := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		for {
			var msg protocol.Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			responses <- msg
		}
	})
	a := validAssignment()
	a.ControlURL = wsURL(srv)
	ctrl, err := control.Dial(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer ctrl.Close()
	check(t, ops.submit(ctrl, protocol.Message{OperationID: "first"}), "first operation refused")
	accepted := 0
	for range procutil.ParentOperationQueueLimit + 2 {
		if ops.submit(ctrl, protocol.Message{OperationID: "queued"}) {
			accepted++
		}
	}
	checkf(t, accepted >= procutil.ParentOperationQueueLimit && accepted <= procutil.ParentOperationQueueLimit+1, "queue admitted %d", accepted)
	close(release)
	select {
	case msg := <-responses:
		checkf(t, msg.OperationID == "first", "out of order: %#v", msg)
	case <-time.After(3 * time.Second):
		t.Fatal("first operation never responded")
	}
	ops.stop()
}

func TestControlReadDeadlineDetectsHalfOpenSockets(t *testing.T) {
	release := make(chan struct{})
	srv := startWSServer(t, true, func(*websocket.Conn, *http.Request) { <-release })
	defer close(release)
	a := validAssignment()
	a.ControlURL = wsURL(srv)
	ctrl, err := control.Dial(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer ctrl.Close()
	ctrl.ArmReadDeadline(200 * time.Millisecond)
	started := time.Now()
	var msg protocol.Message
	check(t, ctrl.Read(&msg) != nil && time.Since(started) <= 3*time.Second, "half-open peer not detected within deadline")
}

func TestControlPingsKeepAnIdleSocketAlive(t *testing.T) {
	srv := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		go func() {
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()
		for range 8 {
			time.Sleep(100 * time.Millisecond)
			if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
		}
		conn.WriteJSON(protocol.Message{Type: "stop"})
	})
	a := validAssignment()
	a.ControlURL = wsURL(srv)
	ctrl, err := control.Dial(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer ctrl.Close()
	ctrl.ArmReadDeadline(300 * time.Millisecond)
	var msg protocol.Message
	checkf(t, ctrl.Read(&msg) == nil && msg.Type == "stop", "heartbeat failed: %#v", msg)
}

func TestReconnectBackoffGrowsWithJitterAndResets(t *testing.T) {
	var backoff control.Backoff
	floor := procutil.ControlReconnectMin
	for i := range 12 {
		delay := backoff.Next()
		checkf(t, delay >= floor && delay <= floor+floor/2, "attempt %d waited %v, floor %v", i, delay, floor)
		floor = min(floor*2, procutil.ControlReconnectMax)
	}
	check(t, floor == procutil.ControlReconnectMax, "backoff never reached cap")
	backoff.Reset()
	check(t, backoff.Next() <= procutil.ControlReconnectMin+procutil.ControlReconnectMin/2, "reset did not restart backoff")
	seen := map[time.Duration]bool{}
	for range 20 {
		var fresh control.Backoff
		seen[fresh.Next()] = true
	}
	check(t, len(seen) >= 2, "reconnect delays have no jitter")
}

func TestParentInjectedChildProcess(t *testing.T) {
	if os.Getenv("KABIRO_INJECTION_RUN_CHILD") != "1" {
		return
	}
	content, err := os.ReadFile(os.Getenv("KABIRO_INJECTION_ASSIGNMENT"))
	must(t, err)
	var a protocol.Assignment
	var creds struct {
		Token       string            `json:"token"`
		Environment map[string]string `json:"environment"`
	}
	check(t, json.Unmarshal(content, &a) == nil && json.NewDecoder(os.Stdin).Decode(&creds) == nil, "injected Child lost assignment/stdin")
	a.RuntimeEnvironment = creds.Environment
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		for {
			if _, err := os.Stat(os.Getenv("KABIRO_INJECTION_CHILD_STOP")); err == nil {
				cancel()
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	if err := RunChild(ctx, a, creds.Token); err != nil {
		t.Error(err)
	}
	cancel()
	<-watched
}

func TestCommitControlFixture(t *testing.T) {
	raw := os.Getenv("KABIRO_OWNED_COMMIT_ASSIGNMENT")
	if raw == "" {
		t.Skip("requires the owned Kabiro integration fixture")
	}
	var a protocol.Assignment
	must(t, json.Unmarshal([]byte(raw), &a))
	ctrl, err := control.Dial(context.Background(), a, "parent", os.Getenv("KABIRO_OWNED_COMMIT_TOKEN"))
	must(t, err)
	defer ctrl.Close()
	must(t, ctrl.Write(protocol.Message{Type: "hello", Role: "parent", AttemptID: a.RuntimeAttemptID, Generation: a.Generation}))
	for {
		var msg protocol.Message
		if ctrl.Read(&msg) != nil {
			return
		}
		check(t, msg.Type == "operation-request", "owned commit fixture accepts only parent operations")
		if ctrl.Write(handleParentOperation(context.Background(), a, msg)) != nil {
			return
		}
	}
}

func installGitFailShim(t *testing.T, subcommand string) string {
	t.Helper()
	realGit, err := exec.LookPath("git")
	must(t, err)
	dir := t.TempDir()
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte(fmt.Sprintf("#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = %s ]; then exit 73; fi\ndone\nexec %s \"$@\"\n", subcommand, realGit)), 0700))
	orig := os.Getenv("PATH")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+orig)
	return orig
}

func TestPrepareCommitRecoveryPreservesManualFiles(t *testing.T) {
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	first, err := gitops.PrepareCommit(context.Background(), ws, msg)
	must(t, err)
	commitFile(t, ws, "manual.txt", "manual work after the lost response\n")
	commitFile(t, ws, "app.txt", "manual unsaved edit\n")
	before := commitGit(t, ws, "status", "--porcelain")
	msg.Action = "git-observe-commit"
	r := handleParentOperation(context.Background(), protocol.Assignment{WorkspaceFolder: ws}, msg)
	checkf(t, r.Error == "" && r.CommitSHA == first && commitGit(t, ws, "rev-list", "--count", "HEAD") == "2" && commitGit(t, ws, "status", "--porcelain") == before, "commit recovery mismatch: %+v", r)
}

func TestPrepareCommitRecoveryRejectsFalseIdentity(t *testing.T) {
	for _, v := range []string{"prefix", "body", "parent", "title", "missing-id"} {
		t.Run(v, func(t *testing.T) {
			ws, msg := commitRepository(t)
			if v == "parent" {
				commitFile(t, ws, "intervening.txt", "another commit\n")
				commitGit(t, ws, "add", "-A")
				commitGit(t, ws, "commit", "-m", "Intervening manual commit")
			}
			commitFile(t, ws, "app.txt", "implementation\n")
			commitGit(t, ws, "add", "-A")
			body := msg.CommitMessage + "\n\nKabiro-Operation: " + msg.OperationID
			switch v {
			case "prefix":
				body += "-different"
			case "body":
				body = msg.CommitMessage + "\n\nQuoted Kabiro-Operation: " + msg.OperationID
			case "title":
				body = "Another implementation\n\nKabiro-Operation: " + msg.OperationID
			}
			commitGit(t, ws, "commit", "-m", body)
			if v == "missing-id" {
				msg.OperationID = ""
			}
			head := commitGit(t, ws, "rev-parse", "HEAD")
			commitFile(t, ws, "manual.txt", "preserve me\n")
			_, err := gitops.PrepareCommit(context.Background(), ws, msg)
			check(t, err != nil && commitGit(t, ws, "rev-parse", "HEAD") == head && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "false identity accepted or mutated repo")
		})
	}
}

func TestUnconfirmedPrepareRecoveryNeverCommitsLaterManualWork(t *testing.T) {
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	origPath := installGitFailShim(t, "commit")
	_, err := gitops.PrepareCommit(context.Background(), ws, msg)
	check(t, err != nil, "fixture did not fail commit")
	t.Setenv("PATH", origPath)
	index := commitGit(t, ws, "diff", "--cached")
	check(t, index != "", "fixture did not stage implementation")
	commitFile(t, ws, "app.txt", "later manual edit\n")
	commitFile(t, ws, "manual.txt", "later manual file\n")
	status := commitGit(t, ws, "status", "--porcelain")
	msg.Action = "git-observe-commit"
	_, err = gitops.PrepareCommit(context.Background(), ws, msg)
	check(t, err != nil && commitGit(t, ws, "rev-parse", "HEAD") == msg.ExpectedSHA && commitGit(t, ws, "diff", "--cached") == index && commitGit(t, ws, "status", "--porcelain") == status, "observation changed HEAD, index or manual work")
	for name, want := range map[string]string{"app.txt": "later manual edit\n", "manual.txt": "later manual file\n"} {
		b, err := os.ReadFile(filepath.Join(ws, name))
		checkf(t, err == nil && string(b) == want, "observation changed %s: %q, %v", name, b, err)
	}
}

func TestPushCommitRecoveryObservesExactRemote(t *testing.T) {
	ws, msg := commitRepository(t)
	remote := t.TempDir()
	commitGit(t, remote, "init", "--bare")
	commitGit(t, ws, "remote", "add", "origin", remote)
	commitGit(t, ws, "push", "origin", "HEAD:refs/heads/"+msg.Branch)
	commitGit(t, ws, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "expired-source"))
	msg.RepositoryURL = "file://" + remote
	commitFile(t, ws, "app.txt", "implementation\n")
	sha, err := gitops.PrepareCommit(context.Background(), ws, msg)
	must(t, err)
	msg.CommitSHA = sha
	first, err := gitops.PushCommit(context.Background(), ws, msg)
	checkf(t, err == nil && first == sha && commitGit(t, ws, "remote", "get-url", "origin") != remote, "push failed or replaced origin: %q %v", first, err)
	commitFile(t, ws, "manual.txt", "preserve after push\n")
	installGitFailShim(t, "push")
	second, err := gitops.PushCommit(context.Background(), ws, msg)
	checkf(t, err == nil && second == sha && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "push recovery failed: %q %v", second, err)
	commitGit(t, remote, "update-ref", "refs/heads/"+msg.Branch, msg.ExpectedSHA)
	msg.ExpectedSHA = strings.Repeat("1", 40)
	_, err = gitops.PushCommit(context.Background(), ws, msg)
	check(t, err != nil, "accepted changed remote head")
	msg.ExpectedSHA, msg.RepositoryURL = commitGit(t, ws, "rev-parse", "HEAD^"), "file://"+filepath.Join(t.TempDir(), "unavailable-forge")
	_, err = gitops.PushCommit(context.Background(), ws, msg)
	checkf(t, err != nil && err.Error() == "remote branch could not be observed", "wrong remote read error: %v", err)
	msg.RepositoryURL = "file://" + remote
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Later manual work")
	_, err = gitops.PushCommit(context.Background(), ws, msg)
	check(t, err != nil, "accepted changed local head")
}

func TestParentGitCancellationBoundsInheritedPipes(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "descendant")
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte(fmt.Sprintf("#!/bin/sh\n/bin/sleep 60 &\nprintf '%%s' \"$!\" > %q\nwait\n", pidFile)), 0700))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done, joined := make(chan error, 1), false
	go func() {
		cmd := gitops.HardenedGitCommand(ctx, "", nil, "status")
		var out, errBuf bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &errBuf
		done <- cmd.Run()
	}()
	var desc *os.Process
	t.Cleanup(func() {
		cancel()
		if desc != nil {
			_ = desc.Kill()
		}
		if !joined {
			<-done
		}
	})
	for until := time.Now().Add(2 * time.Second); time.Now().Before(until); time.Sleep(time.Millisecond) {
		if raw, err := os.ReadFile(pidFile); err == nil {
			if pid, parseErr := strconv.Atoi(string(raw)); parseErr == nil && pid > 0 {
				desc, err = os.FindProcess(pid)
				must(t, err)
				break
			}
		}
	}
	check(t, desc != nil, "owned CLI did not start pipe-holding descendant")
	cancel()
	select {
	case err := <-done:
		joined = true
		check(t, err != nil, "cancelled CLI reported success")
		if runtime.GOOS == "linux" {
			path := fmt.Sprintf("/proc/%d/stat", desc.Pid)
			for d := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
				raw, rErr := os.ReadFile(path)
				if os.IsNotExist(rErr) {
					break
				}
				if fields := strings.Fields(string(raw)[strings.LastIndexByte(string(raw), ')')+1:]); rErr == nil && len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X") {
					break
				}
				check(t, !time.Now().After(d), "cancelled native CLI left owned descendant running")
			}
		}
	case <-time.After(3 * time.Second):
		_ = desc.Kill()
		<-done
		joined = true
		t.Fatal("cancelled CLI retained inherited stdout/stderr pipes")
	}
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
	must(t, err)
	return a, scope, protocol.Message{Type: "operation-request", Action: "browser-inspection", OperationID: "owned-observation", AttemptID: a.RuntimeAttemptID, Generation: a.Generation, Data: string(data)}
}

func TestBrowserInspectionRequiresExactFreshPrivateScope(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*protocol.Assignment, *browser.RuntimeRequest, *protocol.Message)
		raw    func(string) string
	}{
		{"exact", nil, nil},
		{"attempt", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.AttemptID = "another-attempt" }, nil},
		{"generation", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Generation++ }, nil},
		{"empty-attempt", func(a *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { a.RuntimeAttemptID, m.AttemptID = "", "" }, nil},
		{"zero-generation", func(a *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { a.Generation, m.Generation = 0, 0 }, nil},
		{"operation", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.OperationID = "" }, nil},
		{"type", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Type = "http-request" }, nil},
		{"action", func(_ *protocol.Assignment, _ *browser.RuntimeRequest, m *protocol.Message) { m.Action = "browser-call" }, nil},
		{"expired", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.ExpiresAt = time.Now().Add(-time.Second) }, nil},
		{"overlong", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.ExpiresAt = time.Now().Add(31 * time.Second) }, nil},
		{"session", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.SessionID = "../session" }, nil},
		{"turn", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.TurnID = "" }, nil},
		{"owner", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.OwnerID = "foreign" }, nil},
		{"agent-session", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.AgentSessionID = "foreign" }, nil},
		{"public-tool", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Name = "browser_screenshot" }, nil},
		{"undeclared-app", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`{"app":"foreign"}`) }, nil},
		{"non-app-channel", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`{"app":"source"}`) }, nil},
		{"no-app", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`{}`) }, nil},
		{"null-arguments", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`null`) }, nil},
		{"array-arguments", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`[]`) }, nil},
		{"filesystem", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`{"app":"web","path":"/foreign"}`) }, nil},
		{"git-arguments", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`{"app":"web","git":["--git-dir=/foreign"]}`) }, nil},
		{"fake-commit", func(_ *protocol.Assignment, s *browser.RuntimeRequest, _ *protocol.Message) { s.Call.Arguments = json.RawMessage(`{"app":"web","headCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`) }, nil},
		{"trailing-json", nil, func(s string) string { return s + " {}" }},
		{"unknown-scope", nil, func(s string) string { return strings.TrimSuffix(s, "}") + `,"workspaceFolder":"/foreign"}` }},
		{"oversize", nil, func(s string) string { return s + strings.Repeat(" ", 16385) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, scope, msg := browserInspectionFixture(t)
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
				check(t, err != nil, "unadmitted inspection scope reached Source reader")
				return
			}
			checkf(t, err == nil && app == "web" && browser.SameScope(obs, scope), "private scope rejected: %q %+v %v", app, obs, err)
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
	index := filepath.Join(ws, ".git/index")
	old := time.Unix(1_600_000_000, 0)
	must(t, os.Chtimes(index, old, old))
	before, err := os.ReadFile(index)
	must(t, err)
	info, err := os.Stat(index)
	must(t, err)
	lock := filepath.Join(ws, ".git/index.lock")
	must(t, os.WriteFile(lock, []byte("owned pending writer"), 0600))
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
			must(t, err)
			checkf(t, obs.HeadCommit == commit.ExpectedSHA && obs.WorkingTreeModified == (v != "clean") && obs.App == "web" && obs.AttemptID == a.RuntimeAttemptID && obs.Generation == a.Generation && obs.SessionID == scope.SessionID && obs.TurnID == scope.TurnID, "context mismatch: %+v", obs)
			at, err := time.Parse(time.RFC3339Nano, obs.ObservedAt)
			check(t, err == nil && !at.Before(started) && !at.After(time.Now()), "observation timestamp not fresh")
			_, mErr := os.Stat(marker)
			after, rErr := os.ReadFile(index)
			afterInfo, sErr := os.Stat(index)
			lockData, lErr := os.ReadFile(lock)
			check(t, os.IsNotExist(mErr) && rErr == nil && bytes.Equal(before, after) && sErr == nil && os.SameFile(info, afterInfo) && info.ModTime().Equal(afterInfo.ModTime()) && info.Mode() == afterInfo.Mode() && lErr == nil && string(lockData) == "owned pending writer", "read-only inspection ran hooks or modified index/lock")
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
				must(t, os.Symlink(ws, cur.WorkspaceFolder))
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
				must(t, os.Mkdir(cur.WorkspaceFolder, 0700))
			}
			obs, err := readBrowserCheckoutContext(ctx, cur, scope, app)
			checkf(t, err != nil && obs == nil, "unadmitted inspection succeeded: %+v %v", obs, err)
		})
	}
}

func TestBrowserObservationUsesTheExactAdmittedSourceWithoutProjectGit(t *testing.T) {
	ws, commit := commitRepository(t)
	a, scope, _ := browserInspectionFixture(t)
	a.WorkspaceFolder = ws
	commitFile(t, ws, "manual.txt", "Owned manual edit\n")
	marker, helper := filepath.Join(t.TempDir(), "helper-ran"), filepath.Join(t.TempDir(), "fsmonitor")
	must(t, os.WriteFile(helper, []byte("#!/bin/sh\ntouch '"+marker+"'\n"), 0700))
	commitGit(t, ws, "config", "core.fsmonitor", helper)
	before, err := os.ReadFile(filepath.Join(ws, ".git", "index"))
	must(t, err)
	obs, err := readBrowserCheckoutContext(context.Background(), a, scope, "web")
	must(t, err)
	checkf(t, obs.HeadCommit == commit.ExpectedSHA && obs.WorkingTreeModified && obs.App == "web" && obs.SessionID == scope.SessionID && obs.TurnID == scope.TurnID && obs.AttemptID == a.RuntimeAttemptID && obs.Generation == a.Generation, "incorrect context: %+v", obs)
	_, mErr := os.Stat(marker)
	after, aErr := os.ReadFile(filepath.Join(ws, ".git", "index"))
	check(t, os.IsNotExist(mErr) && aErr == nil && bytes.Equal(after, before), "inspection executed fsmonitor or modified index")
}

func TestSleepWithWakeDetection(t *testing.T) {
	t.Run("normal-delay", func(t *testing.T) {
		base := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		var tick atomic.Int64
		wake, fatalErr := sleepWithWakeDetectionClock(t.Context(), 30*time.Millisecond, nil, func() time.Time {
			return base.Add(time.Duration(tick.Add(1)) * 15 * time.Millisecond)
		})
		checkf(t, !wake && fatalErr == nil, "normal delay mismatch: wake=%v fatal=%v", wake, fatalErr)
	})

	t.Run("wall-clock-jump-wakes-immediately", func(t *testing.T) {
		base := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		var calls atomic.Int32
		started := time.Now()
		wake, fatalErr := sleepWithWakeDetectionClock(t.Context(), 5*time.Second, nil, func() time.Time {
			if calls.Add(1) == 1 {
				return base
			}
			// Simulate Substrate Memory-Restore wall-clock jump (+30s) during sleep.
			return base.Add(30 * time.Second)
		})
		elapsed := time.Since(started)
		checkf(t, wake && fatalErr == nil && elapsed < time.Second, "wall-clock jump did not wake immediately: wake=%v fatal=%v elapsed=%v", wake, fatalErr, elapsed)
	})

	t.Run("context-cancel-and-fatal-channel", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		wake, fatalErr := sleepWithWakeDetection(ctx, 5*time.Second, nil)
		checkf(t, !wake && fatalErr == nil, "canceled sleep mismatch: wake=%v fatal=%v", wake, fatalErr)

		fatalCh := make(chan error, 1)
		wantErr := errors.New("process exited")
		fatalCh <- wantErr
		wake, fatalErr = sleepWithWakeDetection(t.Context(), 5*time.Second, fatalCh)
		checkf(t, !wake && errors.Is(fatalErr, wantErr), "fatal channel mismatch: wake=%v fatal=%v", wake, fatalErr)
	})
}
