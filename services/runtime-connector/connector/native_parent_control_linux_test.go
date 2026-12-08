package connector

import (
	"context"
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
)

type nativeParentControlFixture struct {
	t          *testing.T
	ctx        context.Context
	assignment Assignment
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
	up := websocket.Upgrader{Subprotocols: []string{ConnectorProtocol}}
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
			"X-Kabiro-Connector-Role":     "parent", "Sec-WebSocket-Protocol": ConnectorProtocol,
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
	go func() { f.err = runNativeController(ctx, f.assignment, token, f.source); close(f.done) }()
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

func (f *nativeParentControlFixture) write(peer *websocket.Conn, msg Message) {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	must(f.t, peer.SetWriteDeadline(d))
	must(f.t, peer.WriteJSON(msg))
}

func (f *nativeParentControlFixture) read(peer *websocket.Conn) Message {
	f.t.Helper()
	d, _ := f.ctx.Deadline()
	must(f.t, peer.SetReadDeadline(d))
	var msg Message
	must(f.t, peer.ReadJSON(&msg))
	return msg
}

func (f *nativeParentControlFixture) started(peer *websocket.Conn, sourceReady bool) {
	f.t.Helper()
	want := Message{Type: "hello", Role: "parent", AttemptID: f.assignment.RuntimeAttemptID, Generation: f.assignment.Generation}
	if sourceReady {
		epoch := uint64(7)
		want.Channels, want.SourceEpoch = []Channel{{Name: "source", Kind: "source"}}, &epoch
	}
	if got := f.read(peer); !reflect.DeepEqual(got, want) {
		f.t.Fatalf("native hello changed identity or Source readiness: got %#v want %#v", got, want)
	}
	if got := f.read(peer); !reflect.DeepEqual(got, Message{Type: "status", Phase: "child-started"}) {
		f.t.Fatalf("native controller did not announce readiness on its transport: %#v", got)
	}
}

func (f *nativeParentControlFixture) reply(peer *websocket.Conn, req Message, wantErr string) {
	f.t.Helper()
	want := Message{Type: "operation-response", Action: req.Action, OperationID: req.OperationID, Error: wantErr}
	if got := f.read(peer); !reflect.DeepEqual(got, want) {
		f.t.Fatalf("native operation response: got %#v want %#v", got, want)
	}
}

func (f *nativeParentControlFixture) stop(peer *websocket.Conn) {
	f.t.Helper()
	f.write(peer, Message{Type: "stop"})
	if got := f.read(peer); !reflect.DeepEqual(got, Message{Type: "status", Phase: "stopping"}) {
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

func nativeParentControlGitRequest() Message {
	return Message{
		Type: "operation-request", Action: "git-observe-commit", OperationID: "owned-observe",
		ExpectedSHA: strings.Repeat("a", 40), CommitMessage: "observe only",
		AuthorName: "Owned Fixture", AuthorEmail: "fixture@example.invalid",
	}
}

func TestNativeParentControlRejectsUnsupportedSourceOperations(t *testing.T) {
	f := newNativeParentControlFixture(t)
	peer := f.peer()
	f.started(peer, true)
	for _, req := range []Message{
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
	probes := []Message{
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
		mutate func(a *Assignment, s **nativeSourceOwner, actor *string)
	}{
		{"exact", nil},
		{"foreign-actor", func(_ *Assignment, _ **nativeSourceOwner, actor *string) { *actor = "559d9659-2148-4df2-8263-0af82e2c979d" }},
		{"unadmitted-actor", func(a *Assignment, _ **nativeSourceOwner, _ *string) { a.SetNativeActorUID("") }},
		{"nil-owner", func(_ *Assignment, s **nativeSourceOwner, _ *string) { *s = nil }},
		{"foreign-owner", func(a *Assignment, _ **nativeSourceOwner, _ *string) { a.SetNativeSource(&nativeSourceOwner{}) }},
		{"no-assigned-source", func(a *Assignment, _ **nativeSourceOwner, _ *string) { a.SetNativeSource(nil) }},
		{"not-ready", func(_ *Assignment, s **nativeSourceOwner, _ *string) { (*s).ready.Store(false) }},
		{"no-service", func(_ *Assignment, s **nativeSourceOwner, _ *string) { (*s).service = nil }},
		{"no-epoch", func(_ *Assignment, s **nativeSourceOwner, _ *string) { (*s).epoch.Store(0) }},
		{"foreign-path", func(a *Assignment, _ **nativeSourceOwner, _ *string) { a.WorkspaceFolder = "/foreign/project" }},
		{"unclean-path", func(a *Assignment, _ **nativeSourceOwner, _ *string) { a.WorkspaceFolder += "/." }},
		{"foreign-control", func(a *Assignment, _ **nativeSourceOwner, _ *string) { a.ConnectorStateDir = "/foreign/control" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			source := &nativeSourceOwner{service: &nativeSourceService{Handler: http.NotFoundHandler()}}
			source.ready.Store(true)
			source.epoch.Store(1)
			a := Assignment{WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: nativeBootstrapStateDirectory}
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

func TestNativeBootstrapSourceRoleDefaultsAndOverrides(t *testing.T) {
	epoch, readOnly := resolveBootstrapSourceRole(bootstrap{})
	if epoch != 1 || readOnly {
		t.Fatalf("default source role mismatch: epoch=%d readOnly=%v", epoch, readOnly)
	}
	epoch, readOnly = resolveBootstrapSourceRole(bootstrap{InitialWriterEpoch: 7, InitialReadOnly: true})
	if epoch != 7 || !readOnly {
		t.Fatalf("explicit source role mismatch: epoch=%d readOnly=%v", epoch, readOnly)
	}
}
