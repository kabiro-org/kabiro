package connector

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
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
	f := &nativeParentControlFixture{t: t, ctx: ctx, assignment: testutil.ValidAssignment(), source: &nativeSourceOwner{}, peers: make(chan *websocket.Conn, 4), done: make(chan struct{})}
	f.source.ready.Store(true)
	f.source.epoch.Store(7)
	f.assignment.SetNativeSource(f.source.Handle)
	f.assignment.SetNativeActorUID("10eea218-07af-4093-8d35-fb6b42ee0bed")
	const token = "owned-native-parent-control-capability"
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if f.requests.Add(1) > 2 || r.URL.RequestURI() != "/runtime/connect" {
			t.Error("unexpected reconnect or endpoint")
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		for h, want := range map[string]string{
			"Authorization": "Bearer " + token, "X-Kabiro-Runtime-Attempt": f.assignment.RuntimeAttemptID,
			"X-Kabiro-Runtime-Generation": strconv.FormatUint(f.assignment.Generation, 10),
			"X-Kabiro-Runtime-Actor-UID":  f.assignment.NativeActorUID(), "X-Kabiro-Connector-Role": "parent", "Sec-WebSocket-Protocol": protocol.ConnectorProtocol,
		} {
			if r.Header.Get(h) != want {
				t.Errorf("header %s mismatch", h)
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
		}
		peer, err := up.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade: %v", err)
			return
		}
		defer peer.Close()
		select {
		case f.peers <- peer:
			<-ctx.Done()
		case <-ctx.Done():
		}
	}))
	f.assignment.ControlURL = testutil.WSURL(srv) + "/runtime/connect"
	t.Cleanup(func() { cancel(); srv.Close(); awaitSig(t, f.done, 2*time.Second, "controller stop") })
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
		f.t.Fatalf("controller exited: %v", f.err)
	case <-f.ctx.Done():
		f.t.Fatal("controller did not connect")
	}
	return nil
}

func (f *nativeParentControlFixture) write(peer *websocket.Conn, msg protocol.Message) {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	must(f.t, peer.SetWriteDeadline(d))
	must(f.t, peer.WriteJSON(msg))
}

func (f *nativeParentControlFixture) read(peer *websocket.Conn) (msg protocol.Message) {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	must(f.t, peer.SetReadDeadline(d))
	must(f.t, peer.ReadJSON(&msg))
	return msg
}

func (f *nativeParentControlFixture) started(peer *websocket.Conn) {
	f.t.Helper()
	check(f.t, reflect.DeepEqual(f.read(peer), protocol.Message{Type: "hello", Role: "parent", AttemptID: f.assignment.RuntimeAttemptID, Generation: f.assignment.Generation, Channels: []protocol.Channel{{Name: "source", Kind: "source"}}}), "hello")
	check(f.t, reflect.DeepEqual(f.read(peer), protocol.Message{Type: "status", Phase: "child-started"}), "status")
}

func (f *nativeParentControlFixture) stop(peer *websocket.Conn) {
	f.t.Helper()
	f.write(peer, protocol.Message{Type: "stop"})
	check(f.t, reflect.DeepEqual(f.read(peer), protocol.Message{Type: "status", Phase: "stopping"}), "stopping")
	awaitSig(f.t, f.done, 8*time.Second, "stop join")
	must(f.t, f.err)
}

func installBlockingGit(t *testing.T) (waitProc func(*nativeParentControlFixture) *os.Process, calls func() int) {
	t.Helper()
	dir, err := os.MkdirTemp("", "kabiro-native-parent-control-git-")
	must(t, err)
	var proc *os.Process
	t.Cleanup(func() {
		if proc != nil {
			_ = proc.Kill()
			_ = proc.Release()
		}
		_ = os.RemoveAll(dir)
	})
	if os.Geteuid() == 0 {
		must(t, os.Chown(dir, 1000, 1000))
	}
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\nd=${0%/*}\nprintf 'call\\n' >> \"$d/calls\"\nprintf '%s' \"$$\" > \"$d/entered\"\nexec /bin/sleep 60\n"), 0755))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	waitProc = func(f *nativeParentControlFixture) *os.Process {
		testutil.WaitUntil(f.t, 8*time.Second, time.Millisecond, func() bool {
			if b, e := os.ReadFile(filepath.Join(dir, "entered")); e == nil {
				if pid, pe := strconv.Atoi(string(b)); pe == nil && pid > 0 {
					proc, e = os.FindProcess(pid)
					must(f.t, e)
					return true
				}
			}
			return false
		}, "git enter")
		return proc
	}
	calls = func() int {
		b, e := os.ReadFile(filepath.Join(dir, "calls"))
		must(t, e)
		return len(strings.Fields(string(b)))
	}
	return waitProc, calls
}

func nativeParentControlGitRequest() protocol.Message {
	return protocol.Message{
		Type: "operation-request", Action: "git-prepare-commit", OperationID: "owned-commit",
		ExpectedSHA: strings.Repeat("a", 40), CommitMessage: "owned commit", AuthorName: "Owned Fixture", AuthorEmail: "fixture@example.invalid",
	}
}

func TestNativeParentControlSourceStopAndReconnect(t *testing.T) {
	t.Run("unsupported-ops-and-source-stream", func(t *testing.T) {
		f, cancelled := newNativeParentControlFixture(t), make(chan struct{})
		f.source.mu.Lock()
		f.source.service = func(ctx context.Context, _ protocol.SourceRequest, w http.ResponseWriter) {
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
			<-ctx.Done()
			close(cancelled)
		}
		f.source.mu.Unlock()
		peer := f.peer()
		f.started(peer)
		for _, req := range []protocol.Message{{Type: "operation-request", Action: "unsupported-op-a", OperationID: "op-a"}, {Type: "operation-request", Action: "unsupported-op-b", OperationID: "op-b"}} {
			f.write(peer, req)
			check(t, reflect.DeepEqual(f.read(peer), protocol.Message{Type: "operation-response", Action: req.Action, OperationID: req.OperationID, Error: "operation requires its native Work or isolated browser owner"}), req.Action)
		}
		f.write(peer, protocol.Message{Type: "http-request", StreamID: "src-watch", Channel: "source", Method: "GET", Path: "/v1/workspaces/owned/events"})
		got := f.read(peer)
		check(t, got.Type == "http-response" && got.StreamID == "src-watch" && got.Status == 200, got)
		f.write(peer, protocol.Message{Type: "stream-close", StreamID: "src-watch"})
		got = f.read(peer)
		awaitSig(t, cancelled, 2*time.Second, "source cancel")
		check(t, got.Type == "stream-end" && got.StreamID == "src-watch" && f.source.ready.Load() && f.source.epoch.Load() == 7, got)
		f.stop(peer)
	})

	t.Run("stop-while-blocked", func(t *testing.T) {
		waitGit, calls := installBlockingGit(t)
		f := newNativeParentControlFixture(t)
		peer := f.peer()
		f.started(peer)
		f.write(peer, nativeParentControlGitRequest())
		proc := waitGit(f)
		f.stop(peer)
		check(t, proc.Signal(syscall.Signal(0)) != nil && calls() == 1 && f.requests.Load() == 1, "stop blocked")
	})

	t.Run("reconnect-retains-transport", func(t *testing.T) {
		waitGit, calls := installBlockingGit(t)
		f := newNativeParentControlFixture(t)
		first := f.peer()
		f.started(first)
		f.write(first, nativeParentControlGitRequest())
		proc := waitGit(f)
		must(t, first.Close())
		second := f.peer()
		check(t, first != second, "reused peer")
		f.started(second)
		must(t, proc.Signal(syscall.Signal(0)))
		probes := []protocol.Message{{Type: "operation-request", Action: "unsupported-op-a", OperationID: "probe-a"}, {Type: "operation-request", Action: "unsupported-op-b", OperationID: "probe-b"}}
		for _, p := range probes {
			f.write(second, p)
		}
		must(t, proc.Kill())
		for _, p := range probes {
			check(t, reflect.DeepEqual(f.read(second), protocol.Message{Type: "operation-response", Action: p.Action, OperationID: p.OperationID, Error: "operation requires its native Work or isolated browser owner"}), p.OperationID)
		}
		f.stop(second)
		check(t, calls() == 1 && f.requests.Load() == 2, "reconnect")
	})
}

func TestNativeParentBootstrapTrustForkAndBrowserInspection(t *testing.T) {
	// Browser inspection requires ready source and valid scope.
	ws, commit := commitRepository(t)
	a, _, msg := browserInspectionFixture(t)
	a.WorkspaceFolder = ws
	src := &nativeSourceOwner{}
	src.ready.Store(true)
	okReply := handleNativeBrowserInspection(t.Context(), a, src, msg)
	check(t, okReply.Error == "" && strings.Contains(okReply.Data, commit.ExpectedSHA), okReply)
	src.ready.Store(false)
	badGen := msg
	badGen.Generation++
	for _, tc := range []struct {
		s *nativeSourceOwner
		m protocol.Message
	}{{nil, msg}, {src, msg}, {&nativeSourceOwner{}, badGen}} {
		r := handleNativeBrowserInspection(t.Context(), a, tc.s, tc.m)
		check(t, r.Error != "" && r.Data == "" && r.Type == "operation-response" && r.OperationID == tc.m.OperationID && r.Action == "browser-inspection", r)
	}

	// Bootstrap decode validation.
	v2Raw := `{"version":2,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"boot-tok-v2","kabiroCA":"ca-pem","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`
	v2, err := decodeSubstrateBootstrap(v2Raw)
	check(t, err == nil && v2.Version == 2 && v2.ProjectID == "proj-alpha" && v2.BootstrapToken == "boot-tok-v2", err)
	for _, bad := range []string{
		`{"version":1,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`,
		`{"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`,
		`{"version":3,"projectId":"proj-alpha"}`,
		`{"version":2,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control","parentToken":"forbidden"}`,
		`{"version":2,"projectId":"proj-alpha","controlUrl":"wss://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/foreign","connectorStateDir":"/var/lib/kabiro/control"}`,
		`{"version":2,"projectId":"proj-alpha","controlUrl":"ws://kabiro.example/internal/runtime-connect","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`,
		v2Raw + " {}",
	} {
		_, err := decodeSubstrateBootstrap(bad)
		check(t, err != nil, bad)
	}

	// Dynamic bootstrap fetch retry.
	const actorUID = "10eea218-07af-4093-8d35-fb6b42ee0bed"
	rev := strings.Repeat("b", 40)
	ab := testutil.ValidAssignment()
	ab.RuntimeAttemptID, ab.Generation, ab.WorkspaceFolder, ab.ConnectorStateDir = "attempt-dyn-1", 3, "/var/lib/kabiro/source/project", trust.BootstrapStateDirectory
	ab.RepositoryIdentity, ab.Revision, ab.RepositoryURL = "proj-dyn", rev, "https://forge.kabiro.invalid/proj-dyn.git"
	var calls atomic.Int32
	bSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/internal/runtime-bootstrap" || r.Header.Get("Authorization") != "Bearer boot-secret" || r.Header.Get("X-Kabiro-Project-ID") != "proj-dyn" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID {
			w.WriteHeader(403)
			return
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(409)
			return
		}
		_ = json.NewEncoder(w).Encode(runtimeBootstrapResponse{AttemptID: "attempt-dyn-1", Generation: 3, ParentToken: "parent-dyn-token", Assignment: ab, Source: workspacefiles.Initialization{WorkspaceID: "ws-dyn", ProjectID: "proj-dyn", Revision: rev, RepositoryURL: ab.RepositoryURL, OriginURL: ab.RepositoryURL}})
	}))
	defer bSrv.Close()
	bCtx, bCancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer bCancel()
	got, err := fetchRuntimeBootstrap(bCtx, dynamicBootstrap{Version: 2, ProjectID: "proj-dyn", ControlURL: strings.Replace(bSrv.URL, "https://", "wss://", 1) + "/internal/runtime-connect", BootstrapToken: "boot-secret", WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: trust.BootstrapStateDirectory}, actorUID, bSrv.Client())
	check(t, err == nil && calls.Load() == 2 && got.AttemptID == "attempt-dyn-1" && got.ParentToken == "parent-dyn-token" && got.Source.WorkspaceID == "ws-dyn", err)

	// Trust polling & source owner Rebind.
	tGot, err := waitForNativeProjectTrust(t.Context(), func() ([]byte, error) { return []byte("already-ready"), nil })
	check(t, err == nil && string(tGot) == "already-ready", err)
	dir := t.TempDir()
	target := filepath.Join(dir, "trust.pem")
	go func() {
		time.Sleep(15 * time.Millisecond)
		_ = os.WriteFile(target+".tmp", []byte("renamed-trust"), 0644)
		_ = os.Rename(target+".tmp", target)
	}()
	tCtx, tCancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer tCancel()
	tGot, err = waitForNativeProjectTrust(tCtx, func() ([]byte, error) { return os.ReadFile(target) })
	cCtx, cCancel := context.WithTimeout(t.Context(), 40*time.Millisecond)
	defer cCancel()
	_, toErr := waitForNativeProjectTrust(cCtx, func() ([]byte, error) { return nil, errors.New("not ready") })
	owner := &nativeSourceOwner{workspaceID: "ws-old"}
	owner.epoch.Store(1)
	owner.ready.Store(true)
	check(t, err == nil && string(tGot) == "renamed-trust" && toErr != nil && owner.Rebind("ws-new", 4) == nil && owner.workspaceID == "ws-new" && owner.epoch.Load() == 4 && owner.Rebind("INVALID_WS", 5) != nil && owner.Rebind("ws-new", 0) != nil, "trust/rebind")

	// Fork detection reconciles & rebinds source.
	const uid1, uid2 = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	var curUID atomic.Value
	curUID.Store(uid1)
	srv, peers := startHelloPeerServer(t)
	fSrc := &nativeSourceOwner{workspaceID: "ws-1"}
	fSrc.ready.Store(true)
	fSrc.epoch.Store(1)
	a1 := testutil.ValidAssignment()
	a1.RuntimeAttemptID, a1.Generation, a1.ControlURL = "attempt-1", 1, testutil.WSURL(srv)
	a1.SetNativeSource(fSrc.Handle)
	a1.SetNativeActorUID(uid1)
	var forkCalls, reconcileCalls, rebindStarts atomic.Int32
	fSrc.start = func(string, uint64) (protocol.SourceHandler, func(), error) {
		rebindStarts.Add(1)
		return func(_ context.Context, _ protocol.SourceRequest, w http.ResponseWriter) { w.WriteHeader(404) }, func() {}, nil
	}
	fCtx, fCancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer fCancel()
	fDone := make(chan error, 1)
	go func() {
		fDone <- runNativeControllerWithOptions(fCtx, a1, "parent-token-1", fSrc, nativeControllerOptions{
			readyzAddr: "127.0.0.1:0", readActorUID: func() (string, error) { return curUID.Load().(string), nil },
			onFork: func(_ context.Context, _ string) (runtimeBootstrapResponse, error) {
				forkCalls.Add(1)
				a2 := a1
				a2.RuntimeAttemptID, a2.Generation = "attempt-2", 2
				return runtimeBootstrapResponse{AttemptID: "attempt-2", Generation: 2, ParentToken: "parent-token-2", Assignment: a2, Source: workspacefiles.Initialization{WorkspaceID: "ws-2", ProjectID: a1.RepositoryIdentity, Revision: strings.Repeat("c", 40)}}, nil
			},
			reconcile: func(_ context.Context, _ string, s workspacefiles.Initialization) error {
				reconcileCalls.Add(1)
				check(t, s.WorkspaceID == "ws-2", "ws-2")
				return nil
			},
		})
	}()
	p1 := <-peers
	p1.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	check(t, p1.attempt == "attempt-1" && p1.token == "Bearer parent-token-1" && p1.uid == uid1, p1)
	must(t, p1.conn.Close())
	p2 := <-peers
	p2.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	check(t, forkCalls.Load() == 0 && reconcileCalls.Load() == 0 && p2.attempt == "attempt-1" && p2.uid == uid1, p2)
	curUID.Store(uid2)
	must(t, p2.conn.Close())
	p3 := <-peers
	p3.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	check(t, forkCalls.Load() == 1 && reconcileCalls.Load() == 1 && rebindStarts.Load() == 1 && p3.attempt == "attempt-2" && p3.token == "Bearer parent-token-2" && p3.uid == uid2 && p3.hello.AttemptID == "attempt-2" && p3.hello.Generation == 2, p3)
	fCancel()
	_ = p3.conn.Close()
	testutil.AwaitErr(t, fDone, 3*time.Second, "controller stop")
}
