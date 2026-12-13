package connector

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
	"kabiro.dev/services/runtime-connector/internal/trust"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type nativeParentControlFixture struct {
	t          *testing.T
	ctx        context.Context
	assignment protocol.Assignment
	source     *nativeSourceOwner
	peers      chan *websocket.Conn
	done       chan struct{}
	err        error
	requests   atomic.Int32
}

func newNativeParentControlFixture(t *testing.T) *nativeParentControlFixture {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	f := &nativeParentControlFixture{
		t: t, ctx: ctx, assignment: testutil.ValidAssignment(), source: &nativeSourceOwner{},
		peers: make(chan *websocket.Conn, 4), done: make(chan struct{}),
	}
	f.source.ready.Store(true)
	f.source.epoch.Store(7)
	f.assignment.SetNativeSource(f.source)
	f.assignment.SetNativeActorUID("10eea218-07af-4093-8d35-fb6b42ee0bed")
	const token = "owned-native-parent-control-capability"
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if f.requests.Add(1) > 2 {
			t.Error("native Parent opened more than the original and replacement control sockets")
			http.Error(w, "unexpected reconnect", http.StatusForbidden)
			return
		}
		for header, want := range map[string]string{
			"Authorization": "Bearer " + token, "X-Kabiro-Runtime-Attempt": f.assignment.RuntimeAttemptID,
			"X-Kabiro-Runtime-Generation": strconv.FormatUint(f.assignment.Generation, 10),
			"X-Kabiro-Runtime-Actor-UID":  f.assignment.NativeActorUID(),
			"X-Kabiro-Connector-Role":     "parent", "Sec-WebSocket-Protocol": protocol.ConnectorProtocol,
		} {
			if r.Header.Get(header) != want {
				t.Errorf("native Parent changed admitted %s on connection %d", header, f.requests.Load())
				http.Error(w, "changed admitted authority", http.StatusForbidden)
				return
			}
		}
		if r.URL.RequestURI() != "/runtime/connect" {
			t.Error("native Parent changed its original Kabiro endpoint")
			http.Error(w, "changed endpoint", http.StatusForbidden)
			return
		}
		peer, err := up.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("native control upgrade: %v", err)
			return
		}
		defer peer.Close()
		select {
		case f.peers <- peer:
		case <-ctx.Done():
			return
		}
		<-ctx.Done()
	}))
	f.assignment.ControlURL = testutil.WSURL(srv) + "/runtime/connect"
	t.Cleanup(func() {
		cancel()
		srv.Close()
		select {
		case <-f.done:
		case <-time.After(2 * time.Second):
			t.Error("owned native controller did not stop and join after cancellation")
		}
	})
	go func() {
		f.err = runNativeControllerWithOptions(ctx, f.assignment, token, f.source, nativeControllerOptions{})
		close(f.done)
	}()
	return f
}

func (f *nativeParentControlFixture) peer() *websocket.Conn {
	f.t.Helper()
	select {
	case p := <-f.peers:
		return p
	case <-f.done:
		f.t.Fatalf("native controller exited before connecting: %v", f.err)
	case <-f.ctx.Done():
		f.t.Fatal("native controller did not connect before its fixture deadline")
	}
	return nil
}

func (f *nativeParentControlFixture) write(peer *websocket.Conn, msg protocol.Message) {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	testutil.Must(f.t, peer.SetWriteDeadline(d))
	testutil.Must(f.t, peer.WriteJSON(msg))
}

func (f *nativeParentControlFixture) read(peer *websocket.Conn) protocol.Message {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	testutil.Must(f.t, peer.SetReadDeadline(d))
	var msg protocol.Message
	testutil.Must(f.t, peer.ReadJSON(&msg))
	return msg
}

func (f *nativeParentControlFixture) started(peer *websocket.Conn) {
	f.t.Helper()
	epoch := uint64(7)
	want := protocol.Message{
		Type: "hello", Role: "parent", AttemptID: f.assignment.RuntimeAttemptID, Generation: f.assignment.Generation,
		Channels: []protocol.Channel{{Name: "source", Kind: "source"}}, SourceEpoch: &epoch,
	}
	testutil.Checkf(f.t, reflect.DeepEqual(f.read(peer), want), "native hello changed identity or Source readiness")
	testutil.Check(f.t, reflect.DeepEqual(f.read(peer), protocol.Message{Type: "status", Phase: "child-started"}), "native controller did not announce readiness")
}

func (f *nativeParentControlFixture) reply(peer *websocket.Conn, req protocol.Message, wantErr string) {
	f.t.Helper()
	want := protocol.Message{Type: "operation-response", Action: req.Action, OperationID: req.OperationID, Error: wantErr}
	got := f.read(peer)
	testutil.Checkf(f.t, reflect.DeepEqual(got, want), "native operation response: got %#v want %#v", got, want)
}

func (f *nativeParentControlFixture) stop(peer *websocket.Conn) {
	f.t.Helper()
	f.write(peer, protocol.Message{Type: "stop"})
	testutil.Check(f.t, reflect.DeepEqual(f.read(peer), protocol.Message{Type: "status", Phase: "stopping"}), "native Stop was not acknowledged")
	select {
	case <-f.done:
	case <-f.ctx.Done():
		f.t.Fatal("native Stop join: fixture deadline elapsed")
	}
	testutil.Must(f.t, f.err)
}

type nativeParentControlGit struct {
	dir     string
	process *os.Process
}

func newNativeParentControlGit(t *testing.T) *nativeParentControlGit {
	t.Helper()
	dir, err := os.MkdirTemp("", "kabiro-native-parent-control-git-")
	testutil.Must(t, err)
	g := &nativeParentControlGit{dir: dir}
	t.Cleanup(func() {
		if g.process != nil {
			_ = g.process.Kill()
			_ = g.process.Release()
		}
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	})
	if os.Geteuid() == 0 {
		testutil.Must(t, os.Chown(dir, 1000, 1000))
	}
	script := "#!/bin/sh\ndirectory=${0%/*}\nprintf 'call\\n' >> \"$directory/calls\"\nprintf '%s' \"$$\" > \"$directory/entered\"\nexec /bin/sleep 60\n"
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0755))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return g
}

func (g *nativeParentControlGit) wait(f *nativeParentControlFixture) {
	f.t.Helper()
	testutil.WaitUntil(f.t, 8*time.Second, time.Millisecond, func() bool {
		if data, err := os.ReadFile(filepath.Join(g.dir, "entered")); err == nil {
			if pid, parseErr := strconv.Atoi(string(data)); parseErr == nil && pid > 0 {
				g.process, err = os.FindProcess(pid)
				testutil.Must(f.t, err)
				return true
			}
		}
		return false
	}, "native Git did not enter before its fixture deadline")
}

func (g *nativeParentControlGit) calls(t *testing.T) int {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(g.dir, "calls"))
	testutil.Must(t, err)
	return len(strings.Fields(string(data)))
}

func nativeParentControlGitRequest() protocol.Message {
	return protocol.Message{
		Type: "operation-request", Action: "git-prepare-commit", OperationID: "owned-commit",
		ExpectedSHA: strings.Repeat("a", 40), CommitMessage: "owned commit",
		AuthorName: "Owned Fixture", AuthorEmail: "fixture@example.invalid",
	}
}

func TestNativeParentControlRejectsUnsupportedSourceOperations(t *testing.T) {
	f := newNativeParentControlFixture(t)
	streamCancelled := make(chan struct{})
	f.source.mu.Lock()
	f.source.service = &nativeSourceService{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(streamCancelled)
	})}
	f.source.mu.Unlock()
	peer := f.peer()
	f.started(peer)
	for _, req := range []protocol.Message{
		{Type: "operation-request", Action: "source-resume", OperationID: "old-resume"},
		{Type: "operation-request", Action: "source-drain", OperationID: "old-drain"},
	} {
		f.write(peer, req)
		f.reply(peer, req, "operation requires its native Work or isolated browser owner")
	}
	f.write(peer, protocol.Message{Type: "http-request", StreamID: "src-watch", Channel: "source", Method: http.MethodGet, Path: "/v1/workspaces/owned/events"})
	got := f.read(peer)
	testutil.Checkf(t, got.Type == "http-response" && got.StreamID == "src-watch" && got.Status == http.StatusOK, "native Source stream did not open: %#v", got)
	f.write(peer, protocol.Message{Type: "stream-close", StreamID: "src-watch"})
	got = f.read(peer)
	testutil.Checkf(t, got.Type == "stream-end" && got.StreamID == "src-watch", "native Source stream did not close: %#v", got)
	select {
	case <-streamCancelled:
	case <-f.ctx.Done():
		t.Fatal("stream-close did not cancel native Source handler")
	}
	testutil.Check(t, f.source.ready.Load() && f.source.epoch.Load() == 7, "unsupported Source operation changed retained Source owner")
	f.stop(peer)
}

func TestNativeParentControlStopRemainsReadableWhileWorkIsBlocked(t *testing.T) {
	git := newNativeParentControlGit(t)
	f := newNativeParentControlFixture(t)
	peer := f.peer()
	f.started(peer)
	f.write(peer, nativeParentControlGitRequest())
	git.wait(f)
	f.stop(peer)
	testutil.Checkf(t, git.process.Signal(syscall.Signal(0)) != nil && git.calls(t) == 1 && f.requests.Load() == 1, "native Stop did not join Git subprocess or reconnected: connections=%d", f.requests.Load())
}

func TestNativeParentControlReconnectRetainsOriginalTransport(t *testing.T) {
	git := newNativeParentControlGit(t)
	f := newNativeParentControlFixture(t)
	first := f.peer()
	f.started(first)
	f.write(first, nativeParentControlGitRequest())
	git.wait(f)
	testutil.Must(t, first.Close())
	second := f.peer()
	testutil.Check(t, first != second, "reconnect reused the closed peer socket")
	f.started(second)
	testutil.Must(t, git.process.Signal(syscall.Signal(0)))
	probes := []protocol.Message{
		{Type: "operation-request", Action: "source-drain", OperationID: "retired-drain"},
		{Type: "operation-request", Action: "source-resume", OperationID: "retired-resume"},
	}
	for _, p := range probes {
		f.write(second, p)
	}
	testutil.Must(t, git.process.Kill())
	for _, p := range probes {
		f.reply(second, p, "operation requires its native Work or isolated browser owner")
	}
	f.stop(second)
	testutil.Checkf(t, git.calls(t) == 1 && f.requests.Load() == 2, "reconnect replayed Git or replaced transport: connections=%d", f.requests.Load())
}

func TestNativeBrowserInspectionRequiresCurrentNativeSourceIdentity(t *testing.T) {
	const actorUID = "6ec64223-9bdd-49e2-85a0-0cfa1f9a13d1"
	cases := []struct {
		name   string
		mutate func(a *protocol.Assignment, s **nativeSourceOwner, actor *string)
	}{
		{"exact", nil},
		{"foreign-actor", func(_ *protocol.Assignment, _ **nativeSourceOwner, actor *string) { *actor = "559d9659-2148-4df2-8263-0af82e2c979d" }},
		{"unadmitted-actor", func(a *protocol.Assignment, _ **nativeSourceOwner, _ *string) { a.SetNativeActorUID("") }},
		{"nil-owner", func(_ *protocol.Assignment, s **nativeSourceOwner, _ *string) { *s = nil }},
		{"foreign-owner", func(a *protocol.Assignment, _ **nativeSourceOwner, _ *string) { a.SetNativeSource(&nativeSourceOwner{}) }},
		{"no-assigned-source", func(a *protocol.Assignment, _ **nativeSourceOwner, _ *string) { a.SetNativeSource(nil) }},
		{"not-ready", func(_ *protocol.Assignment, s **nativeSourceOwner, _ *string) { (*s).ready.Store(false) }},
		{"no-service", func(_ *protocol.Assignment, s **nativeSourceOwner, _ *string) { (*s).service = nil }},
		{"no-epoch", func(_ *protocol.Assignment, s **nativeSourceOwner, _ *string) { (*s).epoch.Store(0) }},
		{"foreign-path", func(a *protocol.Assignment, _ **nativeSourceOwner, _ *string) { a.WorkspaceFolder = "/foreign/project" }},
		{"unclean-path", func(a *protocol.Assignment, _ **nativeSourceOwner, _ *string) { a.WorkspaceFolder += "/." }},
		{"foreign-control", func(a *protocol.Assignment, _ **nativeSourceOwner, _ *string) { a.ConnectorStateDir = "/foreign/control" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			source := &nativeSourceOwner{service: &nativeSourceService{Handler: http.NotFoundHandler()}}
			source.ready.Store(true)
			source.epoch.Store(1)
			a := protocol.Assignment{WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: trust.BootstrapStateDirectory}
			a.SetNativeActorUID(actorUID)
			a.SetNativeSource(source)
			curActor := actorUID
			if tc.mutate != nil {
				tc.mutate(&a, &source, &curActor)
			}
			if err := validateNativeBrowserInspectionSource(a, source, curActor); (err == nil) != (tc.name == "exact") {
				t.Fatalf("native Source identity check: %v", err)
			}
		})
	}
}

func TestNativeBrowserInspectionRejectsWrongScopeBeforeSourceAccess(t *testing.T) {
	a, _, msg := browserInspectionFixture(t)
	msg.Generation++
	reply := handleNativeBrowserInspection(t.Context(), a, nil, msg)
	if reply.Error == "" || reply.Data != "" || reply.Type != "operation-response" || reply.OperationID != msg.OperationID || reply.Action != "browser-inspection" {
		t.Fatalf("unadmitted observation returned context or lost protocol identity: %+v", reply)
	}
}

func TestDecodeSubstrateBootstrap(t *testing.T) {
	v2Raw := `{"version":2,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"boot-tok-v2","kabiroCA":"ca-pem","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`
	v2, err := decodeSubstrateBootstrap(v2Raw)
	testutil.Must(t, err)
	testutil.Check(t, v2.Version == 2 && v2.ProjectID == "proj-alpha" && v2.BootstrapToken == "boot-tok-v2", "v2 decode mismatch")

	for _, bad := range []struct{ name, raw string }{
		{"retired-v1", `{"version":1,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`},
		{"retired-v0", `{"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`},
		{"unknown-version", `{"version":3,"projectId":"proj-alpha"}`},
		{"v2-unknown-field", `{"version":2,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control","parentToken":"forbidden"}`},
		{"v2-wrong-workspace", `{"version":2,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/foreign","connectorStateDir":"/var/lib/kabiro/control"}`},
		{"v2-public-ws", `{"version":2,"projectId":"proj-alpha","controlUrl":"ws://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`},
		{"v2-trailing", v2Raw + " {}"},
	} {
		t.Run(bad.name, func(t *testing.T) {
			_, err := decodeSubstrateBootstrap(bad.raw)
			testutil.Check(t, err != nil, "invalid bootstrap accepted")
		})
	}
}

func TestFetchRuntimeBootstrapRetriesAndValidatesResponse(t *testing.T) {
	const actorUID = "10eea218-07af-4093-8d35-fb6b42ee0bed"
	rev := strings.Repeat("b", 40)
	a := testutil.ValidAssignment()
	a.RuntimeAttemptID, a.Generation = "attempt-dyn-1", 3
	a.WorkspaceFolder, a.ConnectorStateDir = "/var/lib/kabiro/source/project", trust.BootstrapStateDirectory
	a.RepositoryIdentity, a.Revision, a.RepositoryURL = "proj-dyn", rev, "https://forge.kabiro.invalid/proj-dyn.git"

	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/internal/runtime-bootstrap" ||
			r.Header.Get("Authorization") != "Bearer boot-secret" ||
			r.Header.Get("X-Kabiro-Project-ID") != "proj-dyn" ||
			r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		json.NewEncoder(w).Encode(runtimeBootstrapResponse{
			AttemptID: "attempt-dyn-1", Generation: 3, ParentToken: "parent-dyn-token", Assignment: a,
			Source: workspacefiles.Initialization{WorkspaceID: "ws-dyn", ProjectID: "proj-dyn", Revision: rev, RepositoryURL: a.RepositoryURL, OriginURL: a.RepositoryURL},
		})
	}))
	defer srv.Close()

	cfg := dynamicBootstrap{
		Version: 2, ProjectID: "proj-dyn", ControlURL: strings.Replace(srv.URL, "https://", "wss://", 1) + "/internal/runtime-connect",
		BootstrapToken: "boot-secret", WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: trust.BootstrapStateDirectory,
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	got, err := fetchRuntimeBootstrap(ctx, cfg, actorUID, srv.Client())
	testutil.Must(t, err)
	testutil.Check(t, calls.Load() == 2 && got.AttemptID == "attempt-dyn-1" && got.ParentToken == "parent-dyn-token" && got.Source.WorkspaceID == "ws-dyn", "bootstrap fetch mismatch")
}

func TestNativeParentForkDetectionReconcilesAndRebindsSource(t *testing.T) {
	const uid1 = "11111111-1111-4111-8111-111111111111"
	const uid2 = "22222222-2222-4222-8222-222222222222"
	var currentUID atomic.Value
	currentUID.Store(uid1)

	srv, peers := startHelloPeerServer(t)

	source := &nativeSourceOwner{workspaceID: "ws-1"}
	source.ready.Store(true)
	source.epoch.Store(1)

	a1 := testutil.ValidAssignment()
	a1.RuntimeAttemptID, a1.Generation, a1.ControlURL = "attempt-1", 1, testutil.WSURL(srv)
	a1.SetNativeSource(source)
	a1.SetNativeActorUID(uid1)

	var forkCalls, reconcileCalls, rebindStarts atomic.Int32
	source.start = func(string, uint64) (*nativeSourceService, func(), error) {
		rebindStarts.Add(1)
		return &nativeSourceService{Handler: http.NotFoundHandler()}, func() {}, nil
	}

	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- runNativeControllerWithOptions(ctx, a1, "parent-token-1", source, nativeControllerOptions{
			readyzAddr:   "127.0.0.1:0",
			readActorUID: func() (string, error) { return currentUID.Load().(string), nil },
			onFork: func(_ context.Context, _ string) (runtimeBootstrapResponse, error) {
				forkCalls.Add(1)
				a2 := a1
				a2.RuntimeAttemptID, a2.Generation = "attempt-2", 2
				return runtimeBootstrapResponse{
					AttemptID: "attempt-2", Generation: 2, ParentToken: "parent-token-2", Assignment: a2,
					Source: workspacefiles.Initialization{WorkspaceID: "ws-2", ProjectID: a1.RepositoryIdentity, Revision: strings.Repeat("c", 40)},
				}, nil
			},
			reconcile: func(_ context.Context, _ string, src workspacefiles.Initialization, _ func(string) error) error {
				reconcileCalls.Add(1)
				testutil.Check(t, src.WorkspaceID == "ws-2", "wrong fork source workspace")
				return nil
			},
		})
	}()

	p1 := <-peers
	p1.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	testutil.Checkf(t, p1.attempt == "attempt-1" && p1.token == "Bearer parent-token-1" && p1.uid == uid1 && *p1.hello.SourceEpoch == 1, "initial connect mismatch: %+v", p1)

	testutil.Must(t, p1.conn.Close())
	p2 := <-peers
	p2.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	testutil.Checkf(t, forkCalls.Load() == 0 && reconcileCalls.Load() == 0 && p2.attempt == "attempt-1" && p2.uid == uid1, "same-actor resume triggered fork: %+v", p2)

	currentUID.Store(uid2)
	testutil.Must(t, p2.conn.Close())
	p3 := <-peers
	p3.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	testutil.Checkf(t, forkCalls.Load() == 1 && reconcileCalls.Load() == 1 && rebindStarts.Load() == 1 &&
		p3.attempt == "attempt-2" && p3.token == "Bearer parent-token-2" && p3.uid == uid2 &&
		p3.hello.AttemptID == "attempt-2" && p3.hello.Generation == 2 && *p3.hello.SourceEpoch == 2,
		"fork reconnect mismatch: %+v", p3)

	cancel()
	_ = p3.conn.Close()
	testutil.AwaitErr(t, done, 3*time.Second, "controller did not stop")
}

func TestNativeParentSourceUpdateOperation(t *testing.T) {
	publicDir := func(prefix string) string {
		dir, err := os.MkdirTemp("", prefix)
		testutil.Must(t, err)
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		testutil.Must(t, os.Chmod(dir, 0755))
		return dir
	}
	repo := filepath.Join(publicDir("kabiro-src-upd-repo-"), "origin")
	testutil.Must(t, os.Mkdir(repo, 0755))
	runGit := func(dir string, args ...string) string {
		out, gErr := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
		testutil.Checkf(t, gErr == nil, "git %v: %v: %s", args, gErr, out)
		return strings.TrimSpace(string(out))
	}
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "Fixture"}, {"config", "user.email", "fixture@kabiro.invalid"}} {
		runGit(repo, args...)
	}
	testutil.Must(t, os.WriteFile(filepath.Join(repo, "bun.lock"), []byte("lock-1"), 0644))
	runGit(repo, "add", ".")
	runGit(repo, "commit", "-m", "v1")
	rev1 := runGit(repo, "rev-parse", "HEAD")

	parentDir := publicDir("kabiro-src-upd-parent-")
	checkout := filepath.Join(parentDir, "project")
	runGit(parentDir, "clone", "--", "file://"+repo, checkout)
	runGit(checkout, "checkout", "--detach", rev1)

	testutil.Must(t, os.WriteFile(filepath.Join(repo, "bun.lock"), []byte("lock-2"), 0644))
	runGit(repo, "add", ".")
	runGit(repo, "commit", "-m", "v2")
	rev2 := runGit(repo, "rev-parse", "HEAD")

	if os.Geteuid() == 0 {
		for _, rootDir := range []string{repo, checkout} {
			testutil.Must(t, filepath.WalkDir(rootDir, func(p string, _ os.DirEntry, wErr error) error {
				if wErr != nil {
					return wErr
				}
				return os.Lchown(p, 1000, 1000)
			}))
		}
	}

	a := testutil.ValidAssignment()
	a.WorkspaceFolder = checkout
	reply := handleSourceUpdate(t.Context(), a, protocol.Message{
		Type: "operation-request", OperationID: "op-upd-1", Action: "source-update", ExpectedSHA: rev2, RepositoryURL: "file://" + repo,
	})
	testutil.Checkf(t, reply.Error == "" && reply.CommitSHA == rev2 && reply.OperationID == "op-upd-1", "source-update failed: %+v", reply)
	var payload struct {
		LockfileHash string `json:"lockfileHash"`
	}
	testutil.Must(t, json.Unmarshal([]byte(reply.Data), &payload))
	wantHash, err := workspacefiles.ComputeLockfileHash(checkout)
	testutil.Must(t, err)
	testutil.Check(t, payload.LockfileHash == wantHash && len(wantHash) == 64, "source-update lockfileHash mismatch")
}

func TestWaitForNativeProjectTrust(t *testing.T) {
	got, err := waitForNativeProjectTrust(t.Context(), func() ([]byte, error) { return []byte("already-ready"), nil })
	testutil.Check(t, err == nil && string(got) == "already-ready", "immediate trust return mismatch")

	dir := t.TempDir()
	target := filepath.Join(dir, "trust.pem")
	go func() {
		time.Sleep(15 * time.Millisecond)
		tmp := filepath.Join(dir, ".trust-tmp")
		_ = os.WriteFile(tmp, []byte("renamed-trust"), 0644)
		_ = os.Rename(tmp, target)
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	got, err = waitForNativeProjectTrust(ctx, func() ([]byte, error) { return os.ReadFile(target) })
	testutil.Check(t, err == nil && string(got) == "renamed-trust", "trust poll after rename mismatch")

	cancelCtx, cancelNow := context.WithTimeout(t.Context(), 40*time.Millisecond)
	defer cancelNow()
	_, err = waitForNativeProjectTrust(cancelCtx, func() ([]byte, error) { return nil, errors.New("not ready") })
	testutil.Check(t, err != nil, "waitForNativeProjectTrust did not fail on timeout")
}

func TestWaitForNativeSourceReadyPipeAndRebind(t *testing.T) {
	newPipe := func() (*os.File, *os.File) {
		r, w, err := os.Pipe()
		testutil.Must(t, err)
		t.Cleanup(func() { _ = r.Close(); _ = w.Close() })
		return r, w
	}
	r, w := newPipe()
	_, err := w.Write([]byte{1})
	testutil.Must(t, err)
	_ = w.Close()
	testutil.Must(t, waitForNativeSourceReady(t.Context(), r))

	r2, w2 := newPipe()
	_ = w2.Close()
	testutil.Check(t, waitForNativeSourceReady(t.Context(), r2) != nil, "early EOF accepted as ready")

	r3, _ := newPipe()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	testutil.Check(t, waitForNativeSourceReady(ctx, r3) != nil, "canceled pipe wait succeeded")

	owner := &nativeSourceOwner{workspaceID: "ws-old"}
	owner.epoch.Store(1)
	owner.ready.Store(true)
	testutil.Must(t, owner.Rebind("ws-new", 4))
	testutil.Check(t, owner.workspaceID == "ws-new" && owner.epoch.Load() == 4, "owner Rebind did not update identity")
	testutil.Check(t, owner.Rebind("INVALID_WS", 5) != nil && owner.Rebind("ws-new", 0) != nil, "owner Rebind accepted invalid identity")
}

func TestDefaultPackageCacheEnvironmentAppliesUnsetAndPreservesExplicit(t *testing.T) {
	keys := []string{"PNPM_STORE_DIR", "NPM_CONFIG_CACHE", "BUN_INSTALL_CACHE_DIR", "UV_CACHE_DIR", "PIP_CACHE_DIR", "GOCACHE"}
	for _, k := range keys {
		t.Setenv(k, "")
		testutil.Must(t, os.Unsetenv(k))
	}
	t.Setenv("PIP_CACHE_DIR", "/container/custom-pip")
	values := map[string]string{"PNPM_STORE_DIR": "/project/custom-pnpm"}
	cacheRoot := filepath.Join(t.TempDir(), "kabiro-cache")
	testutil.Must(t, applyDefaultPackageCacheEnvironment(values, cacheRoot))

	info, err := os.Stat(cacheRoot)
	testutil.Must(t, err)
	testutil.Check(t, info.IsDir() && info.Mode().Perm() == 0755, "cache root directory mode mismatch", info.Mode())
	testutil.Check(t, os.Getenv("PIP_CACHE_DIR") == "/container/custom-pip", "ambient PIP_CACHE_DIR was overridden")
	testutil.Check(t, values["PNPM_STORE_DIR"] == "/project/custom-pnpm", "explicit project PNPM_STORE_DIR was overridden")
	for name, want := range map[string]string{
		"NPM_CONFIG_CACHE":      filepath.Join(cacheRoot, "npm"),
		"BUN_INSTALL_CACHE_DIR": filepath.Join(cacheRoot, "bun"),
		"UV_CACHE_DIR":          filepath.Join(cacheRoot, "uv"),
		"GOCACHE":               filepath.Join(cacheRoot, "go-build"),
	} {
		testutil.Checkf(t, os.Getenv(name) == want && values[name] == want, "default %s mismatch: env=%q map=%q want=%q", name, os.Getenv(name), values[name], want)
	}
}
