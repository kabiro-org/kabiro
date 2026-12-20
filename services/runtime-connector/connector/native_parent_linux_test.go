package connector

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func TestNativeParentControlBootstrapTrustAndFork(t *testing.T) {
	// Source stream, stop while blocked, reconnect retains transport.
	dir, err := os.MkdirTemp("", "kabiro-block-git-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if os.Geteuid() == 0 {
		must(t, os.Chown(dir, 1000, 1000))
	}
	must(t, os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\nd=${0%/*}\nprintf '%s' \"$$\" > \"$d/pid\"\nexec /bin/sleep 60\n"), 0755))
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	src, cancelled := &nativeSourceOwner{}, make(chan struct{})
	src.ready.Store(true)
	src.service = func(c context.Context, _ protocol.SourceRequest, w http.ResponseWriter) {
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		<-c.Done()
		close(cancelled)
	}
	srv, peers := startHelloPeerServer(t)
	a := testutil.ValidAssignment()
	a.ControlURL = testutil.WSURL(srv)
	a.SetNativeSource(src.Handle)
	a.SetNativeActorUID("10eea218-07af-4093-8d35-fb6b42ee0bed")
	done := make(chan error, 1)
	go func() {
		done <- runNativeControllerWithOptions(ctx, a, "parent-tok", src, nativeControllerOptions{readyzAddr: "127.0.0.1:0"})
	}()
	t.Cleanup(func() { cancel(); testutil.AwaitErr(t, done, 3*time.Second, "stop") })
	p := <-peers
	p.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" && m.Phase == "child-started" })
	p.send(t, protocol.Message{Type: "http-request", StreamID: "w1", Channel: "source", Method: "GET", Path: "/v1/workspaces/owned/events"})
	check(t, p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "w1" }).Status == 200, "watch")
	p.send(t, protocol.Message{Type: "stream-close", StreamID: "w1"})
	awaitSig(t, cancelled, 2*time.Second, "cancel")
	p.send(t, protocol.Message{Type: "operation-request", Action: "git-prepare-commit", OperationID: "c1", ExpectedSHA: strings.Repeat("a", 40), CommitMessage: "m", AuthorName: "F", AuthorEmail: "f@x.invalid"})
	var proc *os.Process
	testutil.WaitUntil(t, 5*time.Second, time.Millisecond, func() bool {
		b, e := os.ReadFile(filepath.Join(dir, "pid"))
		pid, pe := strconv.Atoi(string(b))
		if e == nil && pe == nil && pid > 0 {
			proc, _ = os.FindProcess(pid)
			return proc != nil
		}
		return false
	}, "git")
	must(t, p.conn.Close())
	p2 := <-peers
	p2.waitMsg(t, func(m protocol.Message) bool { return m.Phase == "child-started" })
	must(t, proc.Signal(syscall.Signal(0)))
	p2.send(t, protocol.Message{Type: "stop"})
	p2.waitMsg(t, func(m protocol.Message) bool { return m.Phase == "stopping" })
	testutil.AwaitErr(t, done, 5*time.Second, "stop")
	check(t, proc.Signal(syscall.Signal(0)) != nil, "killed")

	// Bootstrap decode + fetch retry + trust polling + source Rebind + fork detection.
	v2Raw := `{"version":2,"projectId":"p1","controlUrl":"wss://kabiro.example/c","bootstrapToken":"tok","kabiroCA":"ca","workspaceFolder":"/var/lib/kabiro/source/project","connectorStateDir":"/var/lib/kabiro/control"}`
	v2, err := decodeSubstrateBootstrap(v2Raw)
	_, badV2 := decodeSubstrateBootstrap(strings.Replace(v2Raw, "wss://", "ws://", 1))
	ab := testutil.ValidAssignment()
	ab.ConnectorStateDir = procutil.BootstrapStateDirectory
	var calls atomic.Int32
	bSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			w.WriteHeader(409)
			return
		}
		_ = json.NewEncoder(w).Encode(runtimeBootstrapResponse{AttemptID: "a-1", Generation: 3, ParentToken: "ptok", Assignment: ab, Source: workspacefiles.Initialization{WorkspaceID: "ws-1"}})
	}))
	defer bSrv.Close()
	got, err2 := fetchRuntimeBootstrap(t.Context(), dynamicBootstrap{Version: 2, ProjectID: "p1", ControlURL: strings.Replace(bSrv.URL, "https://", "wss://", 1), BootstrapToken: "tok", WorkspaceFolder: "/var/lib/kabiro/source/project", ConnectorStateDir: procutil.BootstrapStateDirectory}, "10eea218-07af-4093-8d35-fb6b42ee0bed", bSrv.Client())
	owner := &nativeSourceOwner{workspaceID: "ws-old"}
	cCtx, cCancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	_, toErr := waitForNativeProjectTrust(cCtx, func() ([]byte, error) { return nil, errors.New("wait") })
	cCancel()
	check(t, err == nil && v2.ProjectID == "p1" && badV2 != nil && err2 == nil && got.ParentToken == "ptok" && toErr != nil && owner.Rebind("ws-new", 4) == nil && owner.Rebind("BAD", 5) != nil, "bootstrap")

	const uid1, uid2 = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	var curUID atomic.Value
	curUID.Store(uid1)
	fSrv, fPeers := startHelloPeerServer(t)
	fSrc := &nativeSourceOwner{workspaceID: "ws-1"}
	fSrc.ready.Store(true)
	a1 := testutil.ValidAssignment()
	a1.RuntimeAttemptID, a1.Generation, a1.ControlURL = "a-1", 1, testutil.WSURL(fSrv)
	a1.SetNativeSource(fSrc.Handle)
	a1.SetNativeActorUID(uid1)
	var forkCalls atomic.Int32
	fSrc.start = func(string, uint64) (protocol.SourceHandler, func(), error) {
		return func(_ context.Context, _ protocol.SourceRequest, w http.ResponseWriter) { w.WriteHeader(404) }, func() {}, nil
	}
	fCtx, fCancel := context.WithTimeout(t.Context(), 8*time.Second)
	fDone := make(chan error, 1)
	go func() {
		fDone <- runNativeControllerWithOptions(fCtx, a1, "pt-1", fSrc, nativeControllerOptions{
			readyzAddr: "127.0.0.1:0", readActorUID: func() (string, error) { return curUID.Load().(string), nil },
			onFork: func(_ context.Context, _ string) (runtimeBootstrapResponse, error) {
				forkCalls.Add(1)
				a2 := a1
				a2.RuntimeAttemptID, a2.Generation = "a-2", 2
				return runtimeBootstrapResponse{AttemptID: "a-2", Generation: 2, ParentToken: "pt-2", Assignment: a2, Source: workspacefiles.Initialization{WorkspaceID: "ws-2", ProjectID: a1.RepositoryIdentity, Revision: strings.Repeat("c", 40)}}, nil
			},
			reconcile: func(_ context.Context, _ string, _ workspacefiles.Initialization) error { return nil },
		})
	}()
	p1 := <-fPeers
	p1.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	curUID.Store(uid2)
	must(t, p1.conn.Close())
	fp2 := <-fPeers
	fp2.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" })
	check(t, forkCalls.Load() == 1 && fp2.token == "Bearer pt-2" && fp2.uid == uid2 && fp2.hello.AttemptID == "a-2", fp2)
	fCancel()
	_ = fp2.conn.Close()
	testutil.AwaitErr(t, fDone, 3*time.Second, "stop")
}
