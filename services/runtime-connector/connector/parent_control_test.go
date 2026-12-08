package connector

import (
	"bytes"
	"context"
	"encoding/json"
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
)

func TestParentControlRejectsObsoleteBrowserExecution(t *testing.T) {
	for _, action := range []string{"browser-call", "browser-renew", "browser-close", "browser-recording-start", "browser-recording-finish", "browser-recording-chunk"} {
		msg := Message{Type: "operation-request", OperationID: "retired-browser-request", Action: action}
		r := handleParentOperation(context.Background(), validAssignment(), msg)
		checkf(t, r.Type == "operation-response" && r.OperationID == msg.OperationID && r.Action == action && r.Error == "unsupported parent operation" && r.Data == "", "obsolete route: %+v", r)
	}
}

func TestParentOperationsRunInOrderAndReportAFullQueue(t *testing.T) {
	release := make(chan struct{})
	ops := startParentOperations(context.Background(), func(_ context.Context, msg Message) Message {
		if msg.OperationID == "first" {
			<-release
		}
		return Message{Type: "operation-response", OperationID: msg.OperationID}
	})
	responses := make(chan Message, parentOperationQueueLimit+2)
	srv := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		for {
			var msg Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			responses <- msg
		}
	})
	a := validAssignment()
	a.ControlURL = wsURL(srv)
	control, err := dialControl(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer control.Close()
	check(t, ops.submit(control, Message{OperationID: "first"}), "first operation refused")
	accepted := 0
	for range parentOperationQueueLimit + 2 {
		if ops.submit(control, Message{OperationID: "queued"}) {
			accepted++
		}
	}
	checkf(t, accepted >= parentOperationQueueLimit && accepted <= parentOperationQueueLimit+1, "queue admitted %d", accepted)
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
	control, err := dialControl(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer control.Close()
	control.ArmReadDeadline(200 * time.Millisecond)
	started := time.Now()
	var msg Message
	check(t, control.Read(&msg) != nil && time.Since(started) <= 3*time.Second, "half-open peer not detected within deadline")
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
		conn.WriteJSON(Message{Type: "stop"})
	})
	a := validAssignment()
	a.ControlURL = wsURL(srv)
	control, err := dialControl(context.Background(), a, "parent", "owned-test-capability")
	must(t, err)
	defer control.Close()
	control.ArmReadDeadline(300 * time.Millisecond)
	var msg Message
	checkf(t, control.Read(&msg) == nil && msg.Type == "stop", "heartbeat failed: %#v", msg)
}

func TestReconnectBackoffGrowsWithJitterAndResets(t *testing.T) {
	var backoff reconnectBackoff
	floor := controlReconnectMin
	for i := range 12 {
		delay := backoff.Next()
		checkf(t, delay >= floor && delay <= floor+floor/2, "attempt %d waited %v, floor %v", i, delay, floor)
		floor = min(floor*2, controlReconnectMax)
	}
	check(t, floor == controlReconnectMax, "backoff never reached cap")
	backoff.Reset()
	check(t, backoff.Next() <= controlReconnectMin+controlReconnectMin/2, "reset did not restart backoff")
	seen := map[time.Duration]bool{}
	for range 20 {
		var fresh reconnectBackoff
		seen[fresh.Next()] = true
	}
	check(t, len(seen) >= 2, "reconnect delays have no jitter")
}

func TestParentOperationCannotForgeNativeWorkDrainOrFallBackToDocker(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "private-daemon-was-called")
	must(t, os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\n: > '"+marker+"'\n"), 0700))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	a := validAssignment()
	a.SetNativeSource(http.NotFoundHandler())
	for _, data := range []string{"", "checkpoint-a"} {
		r := handleParentOperation(t.Context(), a, Message{OperationID: "checkpoint-a", Action: "source-drain", Data: data})
		checkf(t, strings.Contains(r.Error, "native Work writer barrier"), "unproven drain: %#v", r)
	}
	_, err := os.Stat(marker)
	check(t, os.IsNotExist(err), "Source drain reached private Docker engine")
}

func TestParentSourceFenceDrainsConcurrentWritersAndRejectsLateOperations(t *testing.T) {
	var fence parentSourceFence
	entered, release, drained := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var writes atomic.Int32
	handle := fence.Wrap(func(_ context.Context, msg Message) Message {
		switch msg.Action {
		case "browser-call":
			close(entered)
			<-release
			writes.Add(1)
		case "source-drain":
			close(drained)
		default:
			writes.Add(1)
		}
		return Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action}
	})
	ctx := context.Background()
	writerDone := make(chan struct{})
	go func() { handle(ctx, Message{Action: "browser-call", OperationID: "in-flight"}); close(writerDone) }()
	<-entered
	drainDone := make(chan Message, 1)
	go func() { drainDone <- handle(ctx, Message{Action: "source-drain", OperationID: "checkpoint-a"}) }()
	select {
	case <-drained:
		t.Fatal("Source drain raced a still-running browser operation")
	default:
	}
	close(release)
	<-writerDone
	select {
	case reply := <-drainDone:
		check(t, reply.Error == "" && writes.Load() == 1, "Source drain did not settle earlier writer")
	case <-time.After(3 * time.Second):
		t.Fatal("Source drain did not finish")
	}
	for _, action := range []string{"workspace-git", "git-prepare-commit", "git-push", "skills-install", "browser-call", "browser-renew", "browser-recording-start"} {
		checkf(t, handle(ctx, Message{Action: action, OperationID: "late"}).Error != "", "late %s bypassed fence", action)
	}
	check(t, writes.Load() == 1, "late operation reached writer after drain")
}

func TestParentSourceFenceRetainsCheckpointAfterFailedOrLostDrainReply(t *testing.T) {
	var fence parentSourceFence
	calls := 0
	handle := fence.Wrap(func(_ context.Context, msg Message) Message {
		calls++
		return Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: "owned drain failure"}
	})
	ctx := context.Background()
	check(t, handle(ctx, Message{Action: "source-drain"}).Error != "" && calls == 0, "drain without checkpoint admitted")
	for range 2 {
		handle(ctx, Message{Action: "source-drain", OperationID: "checkpoint-a"})
	}
	check(t, calls == 2, "same recorded drain could not reconcile")
	for _, msg := range []Message{{Action: "source-drain", OperationID: "checkpoint-b"}, {Action: "workspace-git", OperationID: "late"}} {
		check(t, handle(ctx, msg).Error == "Source writers are fenced for the recorded checkpoint", "failed drain lost fence")
	}
	check(t, calls == 2, "different operation dispatched after uncertain drain")
}

func TestParentInjectedChildProcess(t *testing.T) {
	if os.Getenv("KABIRO_INJECTION_RUN_CHILD") != "1" {
		return
	}
	content, err := os.ReadFile(os.Getenv("KABIRO_INJECTION_ASSIGNMENT"))
	must(t, err)
	var a Assignment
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
	var a Assignment
	must(t, json.Unmarshal([]byte(raw), &a))
	control, err := dialControl(context.Background(), a, "parent", os.Getenv("KABIRO_OWNED_COMMIT_TOKEN"))
	must(t, err)
	defer control.Close()
	must(t, control.Write(Message{Type: "hello", Role: "parent", AttemptID: a.RuntimeAttemptID, Generation: a.Generation}))
	for {
		var msg Message
		if control.Read(&msg) != nil {
			return
		}
		check(t, msg.Type == "operation-request", "owned commit fixture accepts only parent operations")
		if control.Write(handleParentOperation(context.Background(), a, msg)) != nil {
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
	first, err := prepareCommit(context.Background(), ws, msg)
	must(t, err)
	commitFile(t, ws, "manual.txt", "manual work after the lost response\n")
	commitFile(t, ws, "app.txt", "manual unsaved edit\n")
	before := commitGit(t, ws, "status", "--porcelain")
	msg.Action = "git-observe-commit"
	r := handleParentOperation(context.Background(), Assignment{WorkspaceFolder: ws}, msg)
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
			_, err := prepareCommit(context.Background(), ws, msg)
			check(t, err != nil && commitGit(t, ws, "rev-parse", "HEAD") == head && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "false identity accepted or mutated repo")
		})
	}
}

func TestUnconfirmedPrepareRecoveryNeverCommitsLaterManualWork(t *testing.T) {
	ws, msg := commitRepository(t)
	commitFile(t, ws, "app.txt", "implementation\n")
	origPath := installGitFailShim(t, "commit")
	_, err := prepareCommit(context.Background(), ws, msg)
	check(t, err != nil, "fixture did not fail commit")
	t.Setenv("PATH", origPath)
	index := commitGit(t, ws, "diff", "--cached")
	check(t, index != "", "fixture did not stage implementation")
	commitFile(t, ws, "app.txt", "later manual edit\n")
	commitFile(t, ws, "manual.txt", "later manual file\n")
	status := commitGit(t, ws, "status", "--porcelain")
	msg.Action = "git-observe-commit"
	_, err = prepareCommit(context.Background(), ws, msg)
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
	sha, err := prepareCommit(context.Background(), ws, msg)
	must(t, err)
	msg.CommitSHA = sha
	first, err := pushCommit(context.Background(), ws, msg)
	checkf(t, err == nil && first == sha && commitGit(t, ws, "remote", "get-url", "origin") != remote, "push failed or replaced origin: %q %v", first, err)
	commitFile(t, ws, "manual.txt", "preserve after push\n")
	installGitFailShim(t, "push")
	second, err := pushCommit(context.Background(), ws, msg)
	checkf(t, err == nil && second == sha && commitGit(t, ws, "status", "--porcelain") == "?? manual.txt", "push recovery failed: %q %v", second, err)
	commitGit(t, remote, "update-ref", "refs/heads/"+msg.Branch, msg.ExpectedSHA)
	msg.ExpectedSHA = strings.Repeat("1", 40)
	_, err = pushCommit(context.Background(), ws, msg)
	check(t, err != nil, "accepted changed remote head")
	msg.ExpectedSHA, msg.RepositoryURL = commitGit(t, ws, "rev-parse", "HEAD^"), "file://"+filepath.Join(t.TempDir(), "unavailable-forge")
	_, err = pushCommit(context.Background(), ws, msg)
	checkf(t, err != nil && err.Error() == "remote branch could not be observed", "wrong remote read error: %v", err)
	msg.RepositoryURL = "file://" + remote
	commitGit(t, ws, "add", "-A")
	commitGit(t, ws, "commit", "-m", "Later manual work")
	_, err = pushCommit(context.Background(), ws, msg)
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
		cmd := hardenedGitCommand(ctx, "", nil, "status")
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

func browserInspectionFixture(t *testing.T) (Assignment, browserRuntimeRequest, Message) {
	t.Helper()
	a := Assignment{RuntimeAttemptID: "owned-browser-attempt", Generation: 7, Channels: []Channel{{Name: "web", Kind: "app"}, {Name: "source", Kind: "source"}}}
	scope := browserRuntimeRequest{
		SessionID: "owned-browser-session", TurnID: "owned-browser-turn", AgentSessionID: "ses_owned_browser",
		OwnerID: strings.Repeat("a", 64), ExpiresAt: time.Now().Add(20 * time.Second),
		Call: browserToolCall{Name: "browser-inspection", Arguments: json.RawMessage(`{"app":"web"}`)},
	}
	data, err := json.Marshal(scope)
	must(t, err)
	return a, scope, Message{Type: "operation-request", Action: "browser-inspection", OperationID: "owned-observation", AttemptID: a.RuntimeAttemptID, Generation: a.Generation, Data: string(data)}
}

func TestBrowserInspectionRequiresExactFreshPrivateScope(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*Assignment, *browserRuntimeRequest, *Message)
		raw    func(string) string
	}{
		{"exact", nil, nil},
		{"attempt", func(_ *Assignment, _ *browserRuntimeRequest, m *Message) { m.AttemptID = "another-attempt" }, nil},
		{"generation", func(_ *Assignment, _ *browserRuntimeRequest, m *Message) { m.Generation++ }, nil},
		{"empty-attempt", func(a *Assignment, _ *browserRuntimeRequest, m *Message) { a.RuntimeAttemptID, m.AttemptID = "", "" }, nil},
		{"zero-generation", func(a *Assignment, _ *browserRuntimeRequest, m *Message) { a.Generation, m.Generation = 0, 0 }, nil},
		{"operation", func(_ *Assignment, _ *browserRuntimeRequest, m *Message) { m.OperationID = "" }, nil},
		{"type", func(_ *Assignment, _ *browserRuntimeRequest, m *Message) { m.Type = "http-request" }, nil},
		{"action", func(_ *Assignment, _ *browserRuntimeRequest, m *Message) { m.Action = "browser-call" }, nil},
		{"expired", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.ExpiresAt = time.Now().Add(-time.Second) }, nil},
		{"overlong", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.ExpiresAt = time.Now().Add(31 * time.Second) }, nil},
		{"session", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.SessionID = "../session" }, nil},
		{"turn", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.TurnID = "" }, nil},
		{"owner", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.OwnerID = "foreign" }, nil},
		{"agent-session", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.AgentSessionID = "foreign" }, nil},
		{"public-tool", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Name = "browser_screenshot" }, nil},
		{"undeclared-app", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`{"app":"foreign"}`) }, nil},
		{"non-app-channel", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`{"app":"source"}`) }, nil},
		{"no-app", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`{}`) }, nil},
		{"null-arguments", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`null`) }, nil},
		{"array-arguments", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`[]`) }, nil},
		{"filesystem", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`{"app":"web","path":"/foreign"}`) }, nil},
		{"git-arguments", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`{"app":"web","git":["--git-dir=/foreign"]}`) }, nil},
		{"fake-commit", func(_ *Assignment, s *browserRuntimeRequest, _ *Message) { s.Call.Arguments = json.RawMessage(`{"app":"web","headCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`) }, nil},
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
			obs, app, err := decodeBrowserInspectionRequest(msg, a)
			if tc.name != "exact" {
				check(t, err != nil, "unadmitted inspection scope reached Source reader")
				return
			}
			checkf(t, err == nil && app == "web" && sameBrowserScope(obs, scope), "private scope rejected: %q %+v %v", app, obs, err)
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

func TestBrowserInspectionCannotBypassSourceFence(t *testing.T) {
	a, _, msg := browserInspectionFixture(t)
	var fence parentSourceFence
	reads := 0
	handle := fence.Wrap(func(_ context.Context, req Message) Message {
		if req.Action == "browser-inspection" {
			_, _, err := decodeBrowserInspectionRequest(req, a)
			must(t, err)
			reads++
		}
		return Message{Type: "operation-response", OperationID: req.OperationID, Action: req.Action}
	})
	check(t, handle(t.Context(), msg).Error == "" && reads == 1, "unfenced private operation failed")
	check(t, handle(t.Context(), Message{Action: "source-drain", OperationID: "owned-checkpoint"}).Error == "", "drain failed")
	r := handle(t.Context(), msg)
	check(t, r.Error != "" && r.Data == "" && reads == 1, "inspection bypassed Source drain")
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
