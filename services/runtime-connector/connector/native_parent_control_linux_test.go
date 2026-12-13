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
		t: t, ctx: ctx, assignment: validAssignment(), source: &nativeSourceOwner{},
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
	f.assignment.ControlURL = wsURL(srv) + "/runtime/connect"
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
	must(f.t, peer.SetWriteDeadline(d))
	must(f.t, peer.WriteJSON(msg))
}

func (f *nativeParentControlFixture) read(peer *websocket.Conn) protocol.Message {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	must(f.t, peer.SetReadDeadline(d))
	var msg protocol.Message
	must(f.t, peer.ReadJSON(&msg))
	return msg
}

func (f *nativeParentControlFixture) started(peer *websocket.Conn, sourceReady bool) {
	f.t.Helper()
	want := protocol.Message{Type: "hello", Role: "parent", AttemptID: f.assignment.RuntimeAttemptID, Generation: f.assignment.Generation}
	if sourceReady {
		epoch := uint64(7)
		want.Channels, want.SourceEpoch = []protocol.Channel{{Name: "source", Kind: "source"}}, &epoch
	}
	if got := f.read(peer); !reflect.DeepEqual(got, want) {
		f.t.Fatalf("native hello changed identity or Source readiness: got %#v want %#v", got, want)
	}
	if got := f.read(peer); !reflect.DeepEqual(got, protocol.Message{Type: "status", Phase: "child-started"}) {
		f.t.Fatalf("native controller did not announce readiness on its transport: %#v", got)
	}
}

func (f *nativeParentControlFixture) reply(peer *websocket.Conn, req protocol.Message, wantErr string) {
	f.t.Helper()
	want := protocol.Message{Type: "operation-response", Action: req.Action, OperationID: req.OperationID, Error: wantErr}
	if got := f.read(peer); !reflect.DeepEqual(got, want) {
		f.t.Fatalf("native operation response: got %#v want %#v", got, want)
	}
}

func (f *nativeParentControlFixture) stop(peer *websocket.Conn) {
	f.t.Helper()
	f.write(peer, protocol.Message{Type: "stop"})
	if got := f.read(peer); !reflect.DeepEqual(got, protocol.Message{Type: "status", Phase: "stopping"}) {
		f.t.Fatalf("native Stop was not acknowledged: %#v", got)
	}
	select {
	case <-f.done:
	case <-f.ctx.Done():
		f.t.Fatal("native Stop join: fixture deadline elapsed")
	}
	must(f.t, f.err)
}

type nativeParentControlGit struct {
	dir     string
	process *os.Process
}

func newNativeParentControlGit(t *testing.T) *nativeParentControlGit {
	t.Helper()
	dir, err := os.MkdirTemp("", "kabiro-native-parent-control-git-")
	must(t, err)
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
		must(t, os.Chown(dir, 1000, 1000))
	}
	script := "#!/bin/sh\ndirectory=${0%/*}\nprintf 'call\\n' >> \"$directory/calls\"\nprintf '%s' \"$$\" > \"$directory/entered\"\nexec /bin/sleep 60\n"
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0755))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return g
}

func (g *nativeParentControlGit) wait(f *nativeParentControlFixture) {
	f.t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		if data, err := os.ReadFile(filepath.Join(g.dir, "entered")); err == nil {
			if pid, parseErr := strconv.Atoi(string(data)); parseErr == nil && pid > 0 {
				g.process, err = os.FindProcess(pid)
				must(f.t, err)
				return
			}
		}
		select {
		case <-ticker.C:
		case <-f.ctx.Done():
			f.t.Fatal("native Git did not enter before its fixture deadline")
		}
	}
}

func (g *nativeParentControlGit) calls(t *testing.T) int {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(g.dir, "calls"))
	must(t, err)
	return len(strings.Fields(string(data)))
}

func nativeParentControlGitRequest() protocol.Message {
	return protocol.Message{
		Type: "operation-request", Action: "git-observe-commit", OperationID: "owned-observe",
		ExpectedSHA: strings.Repeat("a", 40), CommitMessage: "observe only",
		AuthorName: "Owned Fixture", AuthorEmail: "fixture@example.invalid",
	}
}

func TestNativeParentControlRejectsUnsupportedSourceOperations(t *testing.T) {
	f := newNativeParentControlFixture(t)
	peer := f.peer()
	f.started(peer, true)
	for _, req := range []protocol.Message{
		{Type: "operation-request", Action: "source-resume", OperationID: "old-resume"},
		{Type: "operation-request", Action: "source-drain", OperationID: "old-drain"},
	} {
		f.write(peer, req)
		f.reply(peer, req, "operation requires its native Work or isolated browser owner")
	}
	if !f.source.ready.Load() || f.source.epoch.Load() != 7 {
		t.Fatal("unsupported Source operation changed the retained Source owner")
	}
	f.stop(peer)
}

func TestNativeParentControlStopRemainsReadableWhileWorkIsBlocked(t *testing.T) {
	git := newNativeParentControlGit(t)
	f := newNativeParentControlFixture(t)
	peer := f.peer()
	f.started(peer, true)
	f.write(peer, nativeParentControlGitRequest())
	git.wait(f)
	f.stop(peer)
	if git.process.Signal(syscall.Signal(0)) == nil || git.calls(t) != 1 || f.requests.Load() != 1 {
		t.Fatalf("native Stop did not join its one Git subprocess or reconnected: connections=%d", f.requests.Load())
	}
}

func TestNativeParentControlReconnectRetainsOriginalTransport(t *testing.T) {
	git := newNativeParentControlGit(t)
	f := newNativeParentControlFixture(t)
	first := f.peer()
	f.started(first, true)
	f.write(first, nativeParentControlGitRequest())
	git.wait(f)
	must(t, first.Close())
	second := f.peer()
	if first == second {
		t.Fatal("reconnect reused the closed peer socket")
	}
	f.started(second, true)
	must(t, git.process.Signal(syscall.Signal(0)))
	probes := []protocol.Message{
		{Type: "operation-request", Action: "source-drain", OperationID: "retired-drain"},
		{Type: "operation-request", Action: "source-resume", OperationID: "retired-resume"},
	}
	for _, p := range probes {
		f.write(second, p)
	}
	must(t, git.process.Kill())
	for _, p := range probes {
		f.reply(second, p, "operation requires its native Work or isolated browser owner")
	}
	f.stop(second)
	if git.calls(t) != 1 || f.requests.Load() != 2 {
		t.Fatalf("reconnect replayed Git or replaced its admitted transport: connections=%d", f.requests.Load())
	}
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
	must(t, err)
	check(t, v2.Version == 2 && v2.ProjectID == "proj-alpha" && v2.BootstrapToken == "boot-tok-v2", "v2 decode mismatch")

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
			check(t, err != nil, "invalid bootstrap accepted")
		})
	}
}

func TestFetchRuntimeBootstrapRetriesAndValidatesResponse(t *testing.T) {
	const actorUID = "10eea218-07af-4093-8d35-fb6b42ee0bed"
	rev := strings.Repeat("b", 40)
	a := validAssignment()
	a.RuntimeAttemptID = "attempt-dyn-1"
	a.Generation = 3
	a.WorkspaceFolder = "/var/lib/kabiro/source/project"
	a.ConnectorStateDir = trust.BootstrapStateDirectory
	a.RepositoryIdentity = "proj-dyn"
	a.Revision = rev
	a.RepositoryURL = "https://forge.kabiro.invalid/proj-dyn.git"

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
			AttemptID:   "attempt-dyn-1",
			Generation:  3,
			ParentToken: "parent-dyn-token",
			Assignment:  a,
			Source: workspacefiles.Initialization{
				WorkspaceID:   "ws-dyn",
				ProjectID:     "proj-dyn",
				Revision:      rev,
				RepositoryURL: a.RepositoryURL,
				OriginURL:     a.RepositoryURL,
			},
		})
	}))
	defer srv.Close()

	cfg := dynamicBootstrap{
		Version:           2,
		ProjectID:         "proj-dyn",
		ControlURL:        strings.Replace(srv.URL, "https://", "wss://", 1) + "/internal/runtime-connect",
		BootstrapToken:    "boot-secret",
		WorkspaceFolder:   "/var/lib/kabiro/source/project",
		ConnectorStateDir: trust.BootstrapStateDirectory,
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	got, err := fetchRuntimeBootstrap(ctx, cfg, actorUID, srv.Client())
	must(t, err)
	check(t, calls.Load() == 2 && got.AttemptID == "attempt-dyn-1" && got.ParentToken == "parent-dyn-token" && got.Source.WorkspaceID == "ws-dyn", "bootstrap fetch mismatch")
}

func TestNativeParentForkDetectionReconcilesAndRebindsSource(t *testing.T) {
	const uid1 = "11111111-1111-4111-8111-111111111111"
	const uid2 = "22222222-2222-4222-8222-222222222222"
	var currentUID atomic.Value
	currentUID.Store(uid1)

	type connView struct {
		attempt string
		token   string
		uid     string
		hello   protocol.Message
	}
	observed := make(chan connView, 4)
	peers := make(chan *websocket.Conn, 4)
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		var hello, status protocol.Message
		if err := conn.ReadJSON(&hello); err != nil {
			conn.Close()
			return
		}
		if err := conn.ReadJSON(&status); err != nil {
			conn.Close()
			return
		}
		observed <- connView{
			attempt: r.Header.Get("X-Kabiro-Runtime-Attempt"),
			token:   r.Header.Get("Authorization"),
			uid:     r.Header.Get("X-Kabiro-Runtime-Actor-UID"),
			hello:   hello,
		}
		peers <- conn
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				conn.Close()
				return
			}
		}
	}))
	defer srv.Close()

	source := &nativeSourceOwner{workspaceID: "ws-1"}
	source.ready.Store(true)
	source.epoch.Store(1)

	a1 := validAssignment()
	a1.RuntimeAttemptID = "attempt-1"
	a1.Generation = 1
	a1.ControlURL = wsURL(srv)
	a1.SetNativeSource(source)
	a1.SetNativeActorUID(uid1)

	var forkCalls, reconcileCalls, rebindStarts atomic.Int32
	source.start = func(workspaceID string, epoch uint64) (*nativeSourceService, func(), error) {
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
			onFork: func(_ context.Context, newUID string) (runtimeBootstrapResponse, error) {
				forkCalls.Add(1)
				a2 := a1
				a2.RuntimeAttemptID = "attempt-2"
				a2.Generation = 2
				return runtimeBootstrapResponse{
					AttemptID:   "attempt-2",
					Generation:  2,
					ParentToken: "parent-token-2",
					Assignment:  a2,
					Source:      workspacefiles.Initialization{WorkspaceID: "ws-2", ProjectID: a1.RepositoryIdentity, Revision: strings.Repeat("c", 40)},
				}, nil
			},
			reconcile: func(_ context.Context, _ string, src workspacefiles.Initialization, _ func(string) error) error {
				reconcileCalls.Add(1)
				check(t, src.WorkspaceID == "ws-2", "wrong fork source workspace")
				return nil
			},
		})
	}()

	// 1. Initial connection under uid1.
	c1 := <-observed
	p1 := <-peers
	checkf(t, c1.attempt == "attempt-1" && c1.token == "Bearer parent-token-1" && c1.uid == uid1 && *c1.hello.SourceEpoch == 1, "initial connect mismatch: %+v", c1)

	// 2. Same-actor resume (uid unchanged) must NOT trigger fork or reconcile.
	must(t, p1.Close())
	c2 := <-observed
	p2 := <-peers
	checkf(t, forkCalls.Load() == 0 && reconcileCalls.Load() == 0 && c2.attempt == "attempt-1" && c2.uid == uid1, "same-actor resume triggered fork: %+v", c2)

	// 3. Fork (uid changes to uid2): re-fetches bootstrap, reconciles checkout, rebinds nativeSourceOwner, reconnects with new attemptId + parentToken!
	currentUID.Store(uid2)
	must(t, p2.Close())
	c3 := <-observed
	p3 := <-peers
	checkf(t, forkCalls.Load() == 1 && reconcileCalls.Load() == 1 && rebindStarts.Load() == 1 &&
		c3.attempt == "attempt-2" && c3.token == "Bearer parent-token-2" && c3.uid == uid2 &&
		c3.hello.AttemptID == "attempt-2" && c3.hello.Generation == 2 && *c3.hello.SourceEpoch == 2,
		"fork reconnect mismatch: %+v", c3)

	cancel()
	_ = p3.Close()
	select {
	case err := <-done:
		must(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("controller did not stop")
	}
}

func TestNativeParentSourceUpdateOperation(t *testing.T) {
	repoBase, err := os.MkdirTemp("", "kabiro-src-upd-repo-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(repoBase) })
	must(t, os.Chmod(repoBase, 0755))
	repo := filepath.Join(repoBase, "origin")
	must(t, os.Mkdir(repo, 0755))
	runGit := func(dir string, args ...string) string {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		out, gErr := cmd.CombinedOutput()
		if gErr != nil {
			t.Fatalf("git %v: %v: %s", args, gErr, out)
		}
		return strings.TrimSpace(string(out))
	}
	runGit(repo, "init", "--initial-branch=main")
	runGit(repo, "config", "user.name", "Fixture")
	runGit(repo, "config", "user.email", "fixture@kabiro.invalid")
	must(t, os.WriteFile(filepath.Join(repo, "bun.lock"), []byte("lock-1"), 0644))
	runGit(repo, "add", ".")
	runGit(repo, "commit", "-m", "v1")
	rev1 := runGit(repo, "rev-parse", "HEAD")

	parentDir, err := os.MkdirTemp("", "kabiro-src-upd-parent-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(parentDir) })
	must(t, os.Chmod(parentDir, 0755))
	checkout := filepath.Join(parentDir, "project")
	runGit(parentDir, "clone", "--", "file://"+repo, checkout)
	runGit(checkout, "checkout", "--detach", rev1)

	must(t, os.WriteFile(filepath.Join(repo, "bun.lock"), []byte("lock-2"), 0644))
	runGit(repo, "add", ".")
	runGit(repo, "commit", "-m", "v2")
	rev2 := runGit(repo, "rev-parse", "HEAD")

	if os.Geteuid() == 0 {
		for _, rootDir := range []string{repo, checkout} {
			must(t, filepath.WalkDir(rootDir, func(p string, _ os.DirEntry, wErr error) error {
				if wErr != nil {
					return wErr
				}
				return os.Lchown(p, 1000, 1000)
			}))
		}
	}

	a := validAssignment()
	a.WorkspaceFolder = checkout
	reply := handleSourceUpdate(t.Context(), a, protocol.Message{
		Type:          "operation-request",
		OperationID:   "op-upd-1",
		Action:        "source-update",
		ExpectedSHA:   rev2,
		RepositoryURL: "file://" + repo,
	})
	checkf(t, reply.Error == "" && reply.CommitSHA == rev2 && reply.OperationID == "op-upd-1", "source-update failed: %+v", reply)
	var payload struct {
		LockfileHash string `json:"lockfileHash"`
	}
	must(t, json.Unmarshal([]byte(reply.Data), &payload))
	wantHash, err := workspacefiles.ComputeLockfileHash(checkout)
	must(t, err)
	check(t, payload.LockfileHash == wantHash && len(wantHash) == 64, "source-update lockfileHash mismatch")
}

func TestWaitForNativeProjectTrustUsesInotify(t *testing.T) {
	// 1. Immediate return when trust is already present.
	dir1 := t.TempDir()
	got, err := waitForNativeProjectTrust(t.Context(), dir1, func() ([]byte, error) {
		return []byte("already-ready"), nil
	})
	must(t, err)
	check(t, string(got) == "already-ready", "immediate trust return mismatch")

	// 2. Wakes instantly on atomic os.Rename (IN_MOVED_TO).
	dir2 := t.TempDir()
	target := filepath.Join(dir2, "trust.pem")
	go func() {
		time.Sleep(15 * time.Millisecond)
		tmp := filepath.Join(dir2, ".trust-tmp")
		_ = os.WriteFile(tmp, []byte("renamed-trust"), 0644)
		_ = os.Rename(tmp, target)
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	got, err = waitForNativeProjectTrust(ctx, dir2, func() ([]byte, error) {
		return os.ReadFile(target)
	})
	must(t, err)
	check(t, string(got) == "renamed-trust", "inotify IN_MOVED_TO wake mismatch")

	// 3. Respects context cancellation cleanly.
	dir3 := t.TempDir()
	cancelCtx, cancelNow := context.WithTimeout(t.Context(), 40*time.Millisecond)
	defer cancelNow()
	_, err = waitForNativeProjectTrust(cancelCtx, dir3, func() ([]byte, error) {
		return nil, errors.New("not ready")
	})
	check(t, err != nil, "waitForNativeProjectTrust did not fail on timeout")
}

func TestWaitForNativeSourceReadyPipeAndRebind(t *testing.T) {
	// 1. Immediate 1-byte signal returns nil.
	r, w, err := os.Pipe()
	must(t, err)
	defer r.Close()
	_, err = w.Write([]byte{1})
	must(t, err)
	_ = w.Close()
	must(t, waitForNativeSourceReady(t.Context(), r))

	// 2. Early EOF without byte returns error immediately.
	r2, w2, err := os.Pipe()
	must(t, err)
	defer r2.Close()
	_ = w2.Close()
	check(t, waitForNativeSourceReady(t.Context(), r2) != nil, "early EOF accepted as ready")

	// 3. Context cancellation unblocks cleanly.
	r3, w3, err := os.Pipe()
	must(t, err)
	defer w3.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	check(t, waitForNativeSourceReady(ctx, r3) != nil, "canceled pipe wait succeeded")

	// 4. nativeSourceOwner.Rebind updates workspaceID and epoch cleanly.
	owner := &nativeSourceOwner{workspaceID: "ws-old"}
	owner.epoch.Store(1)
	owner.ready.Store(true)
	must(t, owner.Rebind("ws-new", 4))
	check(t, owner.workspaceID == "ws-new" && owner.epoch.Load() == 4, "owner Rebind did not update identity")
	check(t, owner.Rebind("INVALID_WS", 5) != nil && owner.Rebind("ws-new", 0) != nil, "owner Rebind accepted invalid identity")
}

func TestDefaultPackageCacheEnvironmentAppliesUnsetAndPreservesExplicit(t *testing.T) {
	keys := []string{"PNPM_STORE_DIR", "NPM_CONFIG_CACHE", "BUN_INSTALL_CACHE_DIR", "UV_CACHE_DIR", "PIP_CACHE_DIR", "GOCACHE"}
	for _, k := range keys {
		t.Setenv(k, "")
		must(t, os.Unsetenv(k))
	}
	// Ambient container env var must never be overridden.
	t.Setenv("PIP_CACHE_DIR", "/container/custom-pip")
	// Explicit project env var in values map must never be overridden.
	values := map[string]string{
		"PNPM_STORE_DIR": "/project/custom-pnpm",
	}
	cacheRoot := filepath.Join(t.TempDir(), "kabiro-cache")
	must(t, applyDefaultPackageCacheEnvironment(values, cacheRoot))

	info, err := os.Stat(cacheRoot)
	must(t, err)
	check(t, info.IsDir() && info.Mode().Perm() == 0755, "cache root directory mode mismatch", info.Mode())
	check(t, os.Getenv("PIP_CACHE_DIR") == "/container/custom-pip", "ambient PIP_CACHE_DIR was overridden")
	check(t, values["PNPM_STORE_DIR"] == "/project/custom-pnpm", "explicit project PNPM_STORE_DIR was overridden")
	for name, want := range map[string]string{
		"NPM_CONFIG_CACHE":      filepath.Join(cacheRoot, "npm"),
		"BUN_INSTALL_CACHE_DIR": filepath.Join(cacheRoot, "bun"),
		"UV_CACHE_DIR":          filepath.Join(cacheRoot, "uv"),
		"GOCACHE":               filepath.Join(cacheRoot, "go-build"),
	} {
		checkf(t, os.Getenv(name) == want && values[name] == want, "default %s mismatch: env=%q map=%q want=%q", name, os.Getenv(name), values[name], want)
	}
}
