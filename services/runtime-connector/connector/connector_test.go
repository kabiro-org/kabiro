package connector

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/browser"
	ctrlpkg "kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/terminal"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	must     = testutil.Must
	check    = testutil.Check
	awaitSig = testutil.AwaitSig
	waitMsg  = testutil.WaitForMessage
)

type httpStreamResult struct {
	first        protocol.Message
	status       int
	cookies      []string
	body, errMsg string
}

func readHTTPMessages(t testing.TB, msgs <-chan protocol.Message, streamID string) (res httpStreamResult) {
	t.Helper()
	var buf strings.Builder
	for seen := false; ; {
		msg := waitMsg(t, msgs, func(m protocol.Message) bool { return m.StreamID == streamID })
		if !seen {
			res.first, seen = msg, true
		}
		switch msg.Type {
		case "http-response":
			res.status, res.cookies = msg.Status, msg.Cookies
		case "stream-data":
			b, err := msg.PayloadBytes()
			must(t, err)
			buf.Write(b)
		case "stream-end", "stream-error":
			res.body, res.errMsg = buf.String(), msg.Error
			return res
		}
	}
}

type controlPeer struct {
	conn                      *websocket.Conn
	attempt, token, role, uid string
	hello                     protocol.Message
	msgs                      chan protocol.Message
}

func (p controlPeer) send(t *testing.T, m protocol.Message) { t.Helper(); must(t, p.conn.WriteJSON(m)) }
func (p controlPeer) waitMsg(t *testing.T, fn func(protocol.Message) bool) protocol.Message {
	t.Helper()
	return waitMsg(t, p.msgs, fn)
}

func startHelloPeerServer(t *testing.T) (*httptest.Server, chan controlPeer) {
	t.Helper()
	peers := make(chan controlPeer, 4)
	return testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		var hello protocol.Message
		for hello.Type != "hello" {
			if conn.ReadJSON(&hello) != nil {
				return
			}
		}
		msgs := make(chan protocol.Message, 128)
		defer close(msgs)
		peers <- controlPeer{conn: conn, attempt: r.Header.Get("X-Kabiro-Runtime-Attempt"), token: r.Header.Get("Authorization"), role: r.Header.Get("X-Kabiro-Connector-Role"), uid: r.Header.Get("X-Kabiro-Runtime-Actor-UID"), hello: hello, msgs: msgs}
		for m := (protocol.Message{}); ctrlpkg.ReadMessage(conn, &m) == nil; m = (protocol.Message{}) {
			select {
			case msgs <- m:
			default:
			}
		}
	}), peers
}

func startCollectorControl(t *testing.T, buf int) (*ctrlpkg.Connection, chan protocol.Message) {
	t.Helper()
	msgs := make(chan protocol.Message, buf)
	a := testutil.ValidAssignment()
	a.ControlURL = testutil.WSURL(testutil.StartWSServer(t, true, func(c *websocket.Conn, _ *http.Request) {
		for m := (protocol.Message{}); ctrlpkg.ReadMessage(c, &m) == nil; m = (protocol.Message{}) {
			msgs <- m
		}
	}))
	ctrl, err := ctrlpkg.Dial(t.Context(), a, "owned-test")
	must(t, err)
	t.Cleanup(func() { ctrl.Close() })
	return ctrl, msgs
}

func commitRepository(t *testing.T) (string, protocol.Message) {
	t.Helper()
	ws, err := os.MkdirTemp("", "kabiro-commit-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(ws) })
	git := func(args ...string) string { out, e := gitops.GitOutput(context.Background(), ws, args...); must(t, e); return out }
	for _, args := range [][]string{{"init", "--initial-branch=main"}, {"config", "user.name", "F"}, {"config", "user.email", "f@kabiro.local"}, {"config", "commit.gpgsign", "false"}} {
		git(args...)
	}
	p := filepath.Join(ws, "app.txt")
	must(t, os.WriteFile(p, []byte("base\n"), 0600))
	git("add", "-A")
	git("commit", "-m", "Base")
	return ws, protocol.Message{OperationID: "owned-op", ExpectedSHA: git("rev-parse", "HEAD"), CommitMessage: "Impl", AuthorName: "Kabiro", AuthorEmail: "kabiro@localhost", Branch: "kabiro/change"}
}

func browserInspectionFixture(t *testing.T) (protocol.Assignment, browser.RuntimeRequest, protocol.Message) {
	t.Helper()
	a := protocol.Assignment{RuntimeAttemptID: "owned-attempt", Generation: 7, Channels: []protocol.Channel{{Name: "web", Kind: "app"}, {Name: "source", Kind: "source"}}}
	scope := browser.RuntimeRequest{
		SessionID: "owned-session", TurnID: "owned-turn", AgentSessionID: "ses_owned",
		OwnerID: strings.Repeat("a", 64), ExpiresAt: time.Now().Add(20 * time.Second),
		Call: browser.ToolCall{Name: "browser-inspection", Arguments: json.RawMessage(`{"app":"web"}`)},
	}
	data, _ := json.Marshal(scope)
	return a, scope, protocol.Message{Type: "operation-request", Action: "browser-inspection", OperationID: "owned-obs", AttemptID: a.RuntimeAttemptID, Generation: a.Generation, Data: string(data)}
}

func TestChildReadinessForwardingStreamsAndTerminals(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	synctest.Test(t, func(t *testing.T) {
		started, as := time.Now(), testutil.ValidAssignment()
		as.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/h"}, {Name: "forms", Kind: "app", Target: "http://forms.invalid", HealthPath: "/r"}}
		client := &http.Client{Transport: testutil.RoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if time.Since(started) < 250*time.Millisecond {
				return nil, errors.New("refused")
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("ok")), Header: make(http.Header), Request: r}, nil
		})}
		check(t, waitForChannelsWithClient(context.Background(), as, nil, client) == nil && time.Since(started) == 270*time.Millisecond, "readiness")
	})

	// Dev child: agent BasicAuth forwarding, SSE cancel, PTY.
	canceled := make(chan struct{}, 1)
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sse" {
			w.WriteHeader(503)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		canceled <- struct{}{}
	}))
	defer app.Close()
	agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != "opencode" || p != "pw" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer agent.Close()

	srv, peers := startHelloPeerServer(t)
	a := testutil.ValidAssignment()
	a.WorkspaceFolder, a.ControlURL = t.TempDir(), testutil.WSURL(srv)
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/h"}, {Name: "agent", Kind: "agent", Target: agent.URL, HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
	a.Processes = []protocol.Process{{Name: "agent", Command: []string{"/kabiro-missing"}, Env: map[string]string{"OPENCODE_PASSWORD": "pw"}}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runConnector(ctx, a, "dev-tok", connectorOptions{}) }()
	t.Cleanup(func() { cancel(); testutil.AwaitErr(t, done, 5*time.Second, "stop") })
	p := <-peers
	p.send(t, protocol.Message{Type: "http-request", StreamID: "ag", Channel: "agent", Method: "GET", Path: "/api/info"})
	ag := readHTTPMessages(t, p.msgs, "ag")
	check(t, p.token == "Bearer dev-tok" && ag.status == 200 && ag.body == `{"ok":true}`, ag)

	p.send(t, protocol.Message{Type: "websocket-open", Channel: "terminal", StreamID: "pty", Path: "/t1"})
	check(t, p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "pty" }).Type == "websocket-ready", "pty")
	p.send(t, protocol.Message{Type: "websocket-message", StreamID: "pty", MessageType: websocket.BinaryMessage, Data: base64.StdEncoding.EncodeToString([]byte("printf 'pty-%s\\n' ok\n"))})
	var out strings.Builder
	p.waitMsg(t, func(m protocol.Message) bool {
		if m.StreamID == "pty" && m.Type == "websocket-message" {
			b, _ := m.PayloadBytes()
			out.Write(b)
		}
		return strings.Contains(out.String(), "pty-ok")
	})
	p.send(t, protocol.Message{Type: "http-request", StreamID: "sse", Channel: "app", Method: "GET", Path: "/sse"})
	cb, _ := p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "sse" && m.Type == "stream-data" }).PayloadBytes()
	p.send(t, protocol.Message{Type: "stream-close", StreamID: "sse"})
	awaitSig(t, canceled, 3*time.Second, "SSE cancel")
	check(t, string(cb) == "data: first\n\n", "sse")

	// HTTP app auth, cookies, response bounds, forwarded host, WS overflow & lazy start.
	var respCookies []string
	var respCT string
	var respBody []byte
	var lastReq *http.Request
	hSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastReq = r.Clone(context.Background())
		for _, c := range respCookies {
			w.Header().Add("Set-Cookie", c)
		}
		if respCT != "" {
			w.Header().Set("Content-Type", respCT)
		}
		if respBody != nil {
			_, _ = w.Write(respBody)
		} else {
			w.WriteHeader(204)
		}
	}))
	defer hSrv.Close()
	ctrl, msgs := startCollectorControl(t, 32)
	rt := &childRuntime{control: ctrl, httpClient: hSrv.Client(), streams: map[string]streamSink{}}
	doHTTP := func(kind string, m protocol.Message) httpStreamResult {
		lastReq, rt.assignment = nil, protocol.Assignment{Channels: []protocol.Channel{{Name: m.Channel, Kind: kind, Target: hSrv.URL}}}
		d := make(chan struct{})
		go func() { defer close(d); rt.handleHTTPRequest(t.Context(), m) }()
		r := readHTTPMessages(t, msgs, m.StreamID)
		<-d
		return r
	}
	for i, tc := range [][2]string{{"app", "Bearer iso"}, {"app", ""}, {"app", "Bearer a\r\nX: b"}, {"agent", "Bearer iso"}} {
		res := doHTTP(tc[0], protocol.Message{StreamID: fmt.Sprintf("h-%d", i), Channel: "app", Method: "GET", Path: "/", Headers: map[string]string{"cookie": "s=1", "authorization": "Bearer strip"}, AppAuthorization: tc[1]})
		check(t, (i >= 2 && res.first.Type == "stream-error" && lastReq == nil) || (i < 2 && res.status == 204 && lastReq.Header.Get("Authorization") == tc[1]), i)
	}
	respCookies, respBody = []string{"a=1; HttpOnly", "b=2"}, []byte("ok")
	check(t, reflect.DeepEqual(doHTTP("app", protocol.Message{StreamID: "c1", Channel: "app", Method: "GET", Path: "/"}).cookies, respCookies), "cookies")
	respCookies, respBody, respCT = nil, bytes.Repeat([]byte("x"), protocol.MaxResponseBytes+512), "text/event-stream"
	check(t, doHTTP("agent", protocol.Message{StreamID: "s1", Channel: "owned", Method: "GET", Path: "/api/event"}).errMsg == "" && doHTTP("app", protocol.Message{StreamID: "s2", Channel: "owned", Method: "GET", Path: "/api/event"}).errMsg != "", "bounds")
	respBody, respCT = nil, ""
	_ = doHTTP("app", protocol.Message{StreamID: "p1", Channel: "app", Method: "GET", Path: "/", Headers: map[string]string{"x-forwarded-host": "app.test", "x-forwarded-proto": "https"}})
	check(t, lastReq.Host == "app.test", lastReq.Host)

	// Terminal reattach + WS overflow.
	tCtx, tCancel := context.WithCancel(context.Background())
	tMsgs := make(chan protocol.Message, 128)
	tMgr := terminal.NewManager(tCtx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(m protocol.Message) error { tMsgs <- m; return nil }, func(_, _ byte, id string, d []byte) error {
		tMsgs <- protocol.Message{Type: "websocket-message", StreamID: id, MessageType: websocket.BinaryMessage, RawData: append([]byte(nil), d...)}
		return nil
	})
	t.Cleanup(func() { tMgr.CloseAll(); tCancel() })
	tMgr.Attach(protocol.Message{StreamID: "s1", Path: "/term-a"})
	waitMsg(t, tMsgs, func(m protocol.Message) bool { return m.Type == "websocket-ready" && m.StreamID == "s1" })
	_, _ = tMgr.Write(protocol.Message{StreamID: "s1", MessageType: websocket.BinaryMessage, RawData: []byte("printf 'rep-%s\\n' 1\n")})
	waitMsg(t, tMsgs, func(m protocol.Message) bool { return m.StreamID == "s1" && strings.Contains(string(m.RawData), "rep-1") })
	check(t, tMgr.Detach("s1") && *tMgr.Observation().TerminalCount == 1, "detach")
	tMgr.CloseAll()

	// Lazy start end-to-end.
	appOK, falseVal := testutil.StatusServer(t, 200), false
	aLazy := testutil.ValidAssignment()
	aLazy.WorkspaceFolder = t.TempDir()
	aLazy.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: appOK.URL, HealthPath: "/h"}, {Name: "app-lazy", Kind: "app", Target: appOK.URL, HealthPath: "/h"}}
	aLazy.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "sleep 30"}}, {Name: "app-lazy", Command: []string{"sh", "-c", "sleep 30"}, AutoStart: &falseVal}}
	lMgr := processes.NewManager(t.Context(), aLazy)
	t.Cleanup(lMgr.StopAll)
	must(t, lMgr.StartAll())
	lCtrl, lMsgs := startCollectorControl(t, 16)
	(&childRuntime{ctx: t.Context(), assignment: aLazy, managers: childManagers{processes: lMgr}, control: lCtrl, httpClient: appOK.Client()}).handleHTTPRequest(t.Context(), protocol.Message{Type: "http-request", StreamID: "l1", Channel: "app-lazy", Method: "GET", Path: "/"})
	check(t, readHTTPMessages(t, lMsgs, "l1").status == 200, "lazy")
}

func TestNativeProjectParentOpsAndBrowserInspection(t *testing.T) {
	workRaw := `{"version":2,"projectId":"p1","container":"work","controlUrl":"wss://kabiro.example/c","entryToken":"tok","kabiroCA":"ca","workspaceFolder":"/workspace/project","preparation":{"command":["sh","-c","true"]}}`
	workEntry, eW := decodeNativeProject(workRaw)
	_, eBad := decodeNativeProject(`{"version":1,"projectId":"p1","container":"work","controlUrl":"ws://k/c","entryToken":"t","workspaceFolder":"/w"}`)
	check(t, eW == nil && workEntry.Preparation != nil && eBad != nil, eW)

	const actorUID = "4b7c2d91-3e8a-4f5b-9c1d-2a6e8f0b1c3d"
	envVer := uint64(3)
	wa := testutil.ValidAssignment()
	wa.EnvironmentVersion, wa.WorkspaceFolder = &envVer, "/workspace/project"
	var calls atomic.Int32
	v2Srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			w.WriteHeader(409)
			return
		}
		_ = json.NewEncoder(w).Encode(runtimeBootstrapResponse{
			Environment: procutil.RuntimeEnvironment{Version: envVer, Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{{Name: "APP_ENV", Value: "preview", Runtime: true}}}},
			Assignment:  wa, Token: "dyn-tok", Source: json.RawMessage(`{"workspaceId":"ws-1"}`),
		})
	}))
	defer v2Srv.Close()
	workEntry.ControlURL = strings.Replace(v2Srv.URL, "https://", "wss://", 1)
	got, err := fetchRuntimeBootstrap(t.Context(), workEntry, actorUID, v2Srv.Client())
	check(t, err == nil && calls.Load() == 2 && got.Token == "dyn-tok" && runPreparation(t.Context(), protocol.Assignment{WorkspaceFolder: t.TempDir()}, workEntry.Preparation) == nil, err)

	ws, msg := commitRepository(t)
	must(t, os.WriteFile(filepath.Join(ws, "app.txt"), []byte("impl\n"), 0600))
	first, err := gitops.PrepareCommit(context.Background(), ws, msg)
	must(t, err)
	msg.Action = "git-prepare-commit"
	r := handleSourceOperation(context.Background(), protocol.Assignment{WorkspaceFolder: ws}, msg)
	a, scope, bMsg := browserInspectionFixture(t)
	obs, appName, err2 := browser.DecodeInspectionRequest(bMsg, a)
	a.WorkspaceFolder = ws
	ctxDirty, err3 := readBrowserCheckoutContext(t.Context(), a, scope, "web")
	check(t, r.Error == "" && r.CommitSHA == first && err2 == nil && appName == "web" && obs.SessionID == scope.SessionID && err3 == nil && ctxDirty.HeadCommit == first, r)

	// Unified connector serves source HTTP stream (including streaming body) + stop on the single WebSocket.
	srcCancelled := make(chan struct{})
	var gotBody string
	srv, peers := startHelloPeerServer(t)
	sa := testutil.ValidAssignment()
	sa.WorkspaceFolder, sa.ControlURL = ws, testutil.WSURL(srv)
	sa.Channels = []protocol.Channel{{Name: "ide", Kind: "ide"}}
	sa.SetNativeSource(func(c context.Context, req protocol.SourceRequest, w http.ResponseWriter) {
		if req.Method == http.MethodPost {
			b, _ := io.ReadAll(req.Body)
			gotBody = string(b)
			w.WriteHeader(200)
			_, _ = w.Write([]byte("saved"))
			return
		}
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		<-c.Done()
		close(srcCancelled)
	})
	sCtx, sCancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer sCancel()
	sDone := make(chan error, 1)
	go func() { sDone <- runConnector(sCtx, sa, "single-tok", connectorOptions{}) }()
	peer := <-peers
	peer.send(t, protocol.Message{Type: "http-request", StreamID: "src-w", Channel: "source", Method: "POST", Path: "/v1/workspaces/owned/write", BodyStream: true})
	binChunk, _ := protocol.EncodeBinaryFrame(protocol.BinaryOpStreamData, 0, "src-w", []byte("hello-stream"))
	must(t, peer.conn.WriteMessage(websocket.BinaryMessage, binChunk))
	peer.send(t, protocol.Message{Type: "stream-end", StreamID: "src-w"})
	wRes := readHTTPMessages(t, peer.msgs, "src-w")
	check(t, wRes.status == 200 && wRes.body == "saved" && gotBody == "hello-stream", wRes, gotBody)
	peer.send(t, protocol.Message{Type: "http-request", StreamID: "src-ev", Channel: "source", Method: "GET", Path: "/v1/workspaces/owned/events"})
	check(t, peer.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "src-ev" }).Status == 200, "watch")
	peer.send(t, protocol.Message{Type: "stream-close", StreamID: "src-ev"})
	awaitSig(t, srcCancelled, 2*time.Second, "src-cancel")
	peer.send(t, protocol.Message{Type: "stop"})
	peer.waitMsg(t, func(m protocol.Message) bool { return m.Type == "status" && m.Phase == "stopping" })
	testutil.AwaitErr(t, sDone, 5*time.Second, "stop")
}

func TestConnectorRebindsOnActorUIDFork(t *testing.T) {
	// shouldReconcileCheckout handles cold boot, warm-base fork (missing uidFile), UID change, and same-Actor resume.
	parent := t.TempDir()
	checkout := filepath.Join(parent, "project")
	uidFile := filepath.Join(parent, activeActorUIDFilename)
	const (
		oldUID = "10eea218-07af-4093-8d35-fb6b42ee0bed"
		newUID = "20eea218-07af-4093-8d35-fb6b42ee0bee"
	)
	check(t, !shouldReconcileCheckout(checkout, uidFile, oldUID), "missing checkout")
	must(t, os.Mkdir(checkout, 0755))
	check(t, shouldReconcileCheckout(checkout, uidFile, oldUID), "warm-base without active-actor-uid")
	must(t, os.WriteFile(uidFile, []byte(oldUID+"\n"), 0600))
	check(t, !shouldReconcileCheckout(checkout, uidFile, oldUID), "same-actor resume")
	check(t, shouldReconcileCheckout(checkout, uidFile, newUID), "changed-actor fork")

	app := testutil.StatusServer(t, 200)
	srv, peers := startHelloPeerServer(t)
	wsDir := t.TempDir()
	var currentUID atomic.Value
	currentUID.Store(oldUID)

	a1 := testutil.ValidAssignment()
	a1.RuntimeAttemptID, a1.WorkspaceFolder, a1.ControlURL = "attempt-base", wsDir, testutil.WSURL(srv)
	a1.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/h"}, {Name: "ide", Kind: "ide"}}
	a1.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "sleep 30"}}}
	a1.SetNativeActorUID(oldUID)

	var forkCalls atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- runConnector(ctx, a1, "base-tok", connectorOptions{
			readActorUID: func() (string, error) { return currentUID.Load().(string), nil },
			onFork: func(_ context.Context, uid string) (protocol.Assignment, string, error) {
				forkCalls.Add(1)
				a2 := a1
				a2.RuntimeAttemptID = "attempt-fork"
				a2.SetNativeActorUID(uid)
				return a2, "fork-tok", nil
			},
		})
	}()
	t.Cleanup(func() { cancel(); testutil.AwaitErr(t, done, 5*time.Second, "connector-fork-stop") })

	p1 := <-peers
	check(t, p1.token == "Bearer base-tok" && p1.uid == oldUID && p1.hello.AttemptID == "attempt-base", p1.token, p1.uid, p1.hello)

	currentUID.Store(newUID)
	must(t, p1.conn.Close())

	p2 := <-peers
	check(t, forkCalls.Load() == 1 && p2.token == "Bearer fork-tok" && p2.uid == newUID && p2.hello.AttemptID == "attempt-fork", p2.token, p2.uid, p2.hello)

	// Initial dialControl also breaks out on Actor UID transition (never deadlocking on first connect).
	var initUID atomic.Value
	initUID.Store(oldUID)
	var rejected atomic.Int32
	initPeers := make(chan controlPeer, 2)
	initSrv := testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("X-Kabiro-Runtime-Actor-UID") == oldUID {
			if rejected.Add(1) == 1 {
				initUID.Store(newUID)
			}
			_ = conn.Close()
			return
		}
		var hello protocol.Message
		if conn.ReadJSON(&hello) != nil {
			return
		}
		initPeers <- controlPeer{conn: conn, token: r.Header.Get("Authorization"), uid: r.Header.Get("X-Kabiro-Runtime-Actor-UID"), hello: hello}
		<-r.Context().Done()
	})
	aInit := a1
	aInit.ControlURL = testutil.WSURL(initSrv)
	aInit.SetNativeActorUID(oldUID)
	initCtx, initCancel := context.WithCancel(context.Background())
	initDone := make(chan error, 1)
	go func() {
		initDone <- runConnector(initCtx, aInit, "base-tok", connectorOptions{
			readActorUID: func() (string, error) { return initUID.Load().(string), nil },
			onFork: func(_ context.Context, uid string) (protocol.Assignment, string, error) {
				next := aInit
				next.RuntimeAttemptID = "attempt-init-fork"
				next.SetNativeActorUID(uid)
				return next, "init-fork-tok", nil
			},
		})
	}()
	t.Cleanup(func() { initCancel(); testutil.AwaitErr(t, initDone, 5*time.Second, "init-fork-stop") })
	pInit := <-initPeers
	check(t, pInit.uid == newUID && pInit.token == "Bearer init-fork-tok" && pInit.hello.AttemptID == "attempt-init-fork", pInit)

	// reportPreChildFailure includes X-Kabiro-Runtime-Actor-UID so Kabiro hub authorizes the status frame.
	failCh := make(chan controlPeer, 1)
	failSrv := testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		var msg protocol.Message
		if conn.ReadJSON(&msg) == nil {
			failCh <- controlPeer{uid: r.Header.Get("X-Kabiro-Runtime-Actor-UID"), hello: msg}
		}
	})
	aFail := testutil.ValidAssignment()
	aFail.ControlURL = testutil.WSURL(failSrv)
	aFail.SetNativeActorUID(newUID)
	reportPreChildFailure(t.Context(), aFail, "fail-tok", errors.New("prep boom"))
	gotFail := <-failCh
	check(t, gotFail.uid == newUID && gotFail.hello.Type == "status" && gotFail.hello.Phase == "failed" && gotFail.hello.Error == "prep boom", gotFail)
}
