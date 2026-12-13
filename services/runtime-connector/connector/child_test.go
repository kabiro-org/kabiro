package connector

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/commands"
	ctrlpkg "kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/sshserver"
	"kabiro.dev/services/runtime-connector/internal/terminal"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func b64(s string) string      { return base64.StdEncoding.EncodeToString([]byte(s)) }
func b64Bytes(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func waitFileContains(t testing.TB, path, want string) {
	t.Helper()
	testutil.WaitUntil(t, 5*time.Second, 15*time.Millisecond, func() bool {
		b, err := os.ReadFile(path)
		return err == nil && strings.Contains(string(b), want)
	}, "timed out waiting for "+want)
}

func startMessageCollector(t *testing.T, buf int) (*httptest.Server, chan protocol.Message) {
	t.Helper()
	msgs := make(chan protocol.Message, buf)
	srv := testutil.StartWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			var msg protocol.Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			msgs <- msg
		}
	})
	return srv, msgs
}

func newTestControl(t *testing.T, srv *httptest.Server) *ctrlpkg.Connection {
	t.Helper()
	a := testutil.ValidAssignment()
	a.ControlURL = testutil.WSURL(srv)
	ctrl, err := ctrlpkg.Dial(t.Context(), a, "child", "owned-test-control")
	testutil.Must(t, err)
	t.Cleanup(func() { ctrl.Close() })
	return ctrl
}

type httpStreamResult struct {
	first   protocol.Message
	status  int
	headers map[string]string
	cookies []string
	body    string
	errMsg  string
}

func readHTTPMessages(t testing.TB, msgs <-chan protocol.Message, streamID string) httpStreamResult {
	t.Helper()
	var res httpStreamResult
	var buf strings.Builder
	seenFirst := false
	for {
		msg := testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == streamID })
		if !seenFirst {
			res.first, seenFirst = msg, true
		}
		switch msg.Type {
		case "http-response":
			res.status, res.headers, res.cookies = msg.Status, msg.Headers, msg.Cookies
		case "stream-data":
			b, err := base64.StdEncoding.DecodeString(msg.Data)
			testutil.Must(t, err)
			buf.Write(b)
		case "stream-end":
			res.body = buf.String()
			return res
		case "stream-error":
			res.body, res.errMsg = buf.String(), msg.Error
			return res
		default:
			t.Fatalf("unexpected HTTP stream message: %#v", msg)
		}
	}
}

func newHTTPChildHarness(t *testing.T, ch protocol.Channel, handler http.HandlerFunc) (*childRuntime, chan protocol.Message) {
	t.Helper()
	app := httptest.NewServer(handler)
	t.Cleanup(app.Close)
	ch.Target = app.URL
	control, msgs := startMessageCollector(t, 16)
	return &childRuntime{
		assignment: protocol.Assignment{Channels: []protocol.Channel{ch}},
		control:    newTestControl(t, control),
		httpClient: app.Client(),
	}, msgs
}

func startReadLoopHarness(t *testing.T, ctx context.Context, a protocol.Assignment, token string, rt *childRuntime) *websocket.Conn {
	t.Helper()
	accepted := make(chan *websocket.Conn, 1)
	srv := testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if token == "" || r.Header.Get("Authorization") == "Bearer "+token {
			accepted <- conn
			<-ctx.Done()
		}
	})
	a.ControlURL = testutil.WSURL(srv)
	rt.assignment = a
	ctrlConn, err := ctrlpkg.Dial(ctx, a, "child", token)
	testutil.Must(t, err)
	rt.control = ctrlConn
	peer := <-accepted
	_ = peer.SetReadDeadline(time.Now().Add(4 * time.Second))
	finished := make(chan error, 1)
	go func() { finished <- rt.readLoop(ctx, ctrlConn) }()
	t.Cleanup(func() {
		ctrlConn.Close()
		peer.Close()
		select {
		case <-finished:
		case <-time.After(2 * time.Second):
			t.Error("Child control loop did not stop")
		}
	})
	return peer
}

type controlPeer struct {
	conn                      *websocket.Conn
	attempt, token, role, uid string
	hello                     protocol.Message
	msgs                      chan protocol.Message
}

func (p controlPeer) send(t *testing.T, msg protocol.Message) {
	t.Helper()
	testutil.Must(t, p.conn.WriteJSON(msg))
}

func (p controlPeer) waitMsg(t *testing.T, accept func(protocol.Message) bool) protocol.Message {
	t.Helper()
	return testutil.WaitForMessage(t, p.msgs, accept)
}

func (p controlPeer) httpRequest(t *testing.T, msg protocol.Message) httpStreamResult {
	t.Helper()
	msg.Type = "http-request"
	p.send(t, msg)
	return readHTTPMessages(t, p.msgs, msg.StreamID)
}

func (p controlPeer) sendOp(t *testing.T, opID, action, data string) protocol.Message {
	t.Helper()
	p.send(t, protocol.Message{Type: "operation-request", OperationID: opID, Action: action, Data: data})
	return p.waitMsg(t, func(m protocol.Message) bool { return m.Type == "operation-response" && m.OperationID == opID })
}

func startHelloPeerServer(t *testing.T) (*httptest.Server, chan controlPeer) {
	t.Helper()
	peers := make(chan controlPeer, 4)
	srv := testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		var hello protocol.Message
		for hello.Type != "hello" {
			if conn.ReadJSON(&hello) != nil {
				return
			}
		}
		msgs := make(chan protocol.Message, 128)
		defer close(msgs)
		peers <- controlPeer{
			conn: conn, attempt: r.Header.Get("X-Kabiro-Runtime-Attempt"),
			token: r.Header.Get("Authorization"), role: r.Header.Get("X-Kabiro-Connector-Role"),
			uid: r.Header.Get("X-Kabiro-Runtime-Actor-UID"), hello: hello, msgs: msgs,
		}
		for {
			var msg protocol.Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			select {
			case msgs <- msg:
			default:
			}
		}
	})
	return srv, peers
}

func startChildHarness(t *testing.T, a protocol.Assignment, token string, wantChannels int, timeout time.Duration) controlPeer {
	t.Helper()
	srv, peers := startHelloPeerServer(t)
	a.ControlURL = testutil.WSURL(srv)
	ctx, cancel := context.WithCancel(context.Background())
	res := startChild(t, ctx, a, token)
	t.Cleanup(func() { cancel(); testutil.AwaitErr(t, res, 5*time.Second, "child did not stop with its context") })
	select {
	case p := <-peers:
		testutil.Checkf(t, p.token == "Bearer "+token && p.role == "child" && p.hello.Type == "hello" && p.hello.Role == "child" && len(p.hello.Channels) == wantChannels, "unexpected Child hello/authority: %+v", p)
		return p
	case <-time.After(timeout):
		t.Fatal("child control hello timed out")
		return controlPeer{}
	}
}

func newProcessManager(t *testing.T, a protocol.Assignment) *processes.Manager {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	mgr := processes.NewManager(ctx, a)
	t.Cleanup(func() { mgr.StopAll(); cancel() })
	return mgr
}

type termHarness struct {
	t    *testing.T
	mgr  *terminal.Manager
	msgs chan protocol.Message
}

func newTermHarness(t *testing.T, buf int) *termHarness {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	a := testutil.ValidAssignment()
	a.WorkspaceFolder = t.TempDir()
	msgs := make(chan protocol.Message, buf)
	mgr := terminal.NewManager(ctx, a, func(m protocol.Message) error { msgs <- m; return nil })
	t.Cleanup(func() { mgr.CloseAll(); cancel() })
	return &termHarness{t: t, mgr: mgr, msgs: msgs}
}

func (h *termHarness) attachReady(stream, path string) {
	h.t.Helper()
	h.mgr.Attach(protocol.Message{StreamID: stream, Path: path})
	testutil.WaitForMessage(h.t, h.msgs, func(m protocol.Message) bool { return m.Type == "websocket-ready" && m.StreamID == stream })
}

func (h *termHarness) write(stream, cmd string) {
	h.t.Helper()
	handled, err := h.mgr.Write(protocol.Message{StreamID: stream, MessageType: websocket.BinaryMessage, Data: b64(cmd)})
	testutil.Checkf(h.t, err == nil && handled, "write terminal: handled=%v err=%v", handled, err)
}

func (h *termHarness) waitOutput(stream, sub string) {
	h.t.Helper()
	testutil.WaitForMessage(h.t, h.msgs, func(m protocol.Message) bool {
		c, _ := base64.StdEncoding.DecodeString(m.Data)
		return m.StreamID == stream && strings.Contains(string(c), sub)
	})
}

func readinessResponse(r *http.Request, status int) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("private health body")), Header: make(http.Header), Request: r}
}

func TestManagedAppProcesses(t *testing.T) {
	t.Run("graceful-stop", func(t *testing.T) {
		dir := t.TempDir()
		a := testutil.ValidAssignment()
		a.WorkspaceFolder = dir
		a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "trap 'touch terminated; exit 0' TERM INT; touch ready; while :; do sleep 0.1; done"}}}
		mgr := newProcessManager(t, a)
		testutil.Must(t, mgr.Start("app"))
		testutil.WaitUntil(t, 3*time.Second, 10*time.Millisecond, func() bool { _, err := os.Stat(filepath.Join(dir, "ready")); return err == nil }, "process never became ready")
		testutil.Must(t, mgr.Stop("app"))
		_, err := os.Stat(filepath.Join(dir, "terminated"))
		testutil.Must(t, err)
	})

	t.Run("real-exit-code", func(t *testing.T) {
		a := testutil.ValidAssignment()
		a.WorkspaceFolder = t.TempDir()
		a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "exit 7"}}}
		mgr := newProcessManager(t, a)
		testutil.Must(t, mgr.Start("app"))
		_, _, done := mgr.State("app")
		testutil.AwaitSig(t, done, 5*time.Second, "timed out waiting for managed App exit")
		state, code, _ := mgr.State("app")
		testutil.Checkf(t, state == "failed" && code != nil && *code == 7, "expected failed exit 7, got state=%q exit=%v", state, code)
	})

	for _, failing := range []string{"app", "agent"} {
		t.Run("failed-command-does-not-block/"+failing, func(t *testing.T) {
			a := testutil.ValidAssignment()
			a.WorkspaceFolder = t.TempDir()
			if failing == "agent" {
				a.Channels = []protocol.Channel{{Name: "ide", Kind: "ide"}}
			}
			a.Processes = []protocol.Process{{Name: failing, Command: []string{"/kabiro-missing-command"}}, {Name: "ide", Command: []string{"sh", "-c", "sleep 30"}}}
			mgr := newProcessManager(t, a)
			testutil.Must(t, mgr.StartAll())
			ideState, _, _ := mgr.State("ide")
			otherState, _, _ := mgr.State(failing)
			testutil.Check(t, ideState == "running" && otherState == "failed", "independent process states were not retained")
		})
	}
}

func TestWaitForChannelsReadiness(t *testing.T) {
	ide := testutil.StatusServer(t, http.StatusOK)
	for _, tc := range []struct {
		name     string
		channels []protocol.Channel
		validate bool
		wantErr  bool
		timeout  time.Duration
	}{
		{"dev-app-unhealthy-does-not-block-ide", []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1", HealthPath: "/"}, {Name: "ide", Kind: "ide", Target: ide.URL, HealthPath: "/"}}, false, false, 300 * time.Millisecond},
		{"dev-agent-unhealthy-does-not-block-ide", []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}, {Name: "ide", Kind: "ide", Target: ide.URL, HealthPath: "/"}}, false, false, 300 * time.Millisecond},
		{"dev-no-runtime-editor", []protocol.Channel{{Name: "ide", Kind: "ide"}, {Name: "app", Kind: "app", Target: "http://127.0.0.1:1", HealthPath: "/"}}, true, false, 100 * time.Millisecond},
		{"verification-requires-declared-channel", []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}}, false, true, 100 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := testutil.ValidAssignment()
			a.Channels = tc.channels
			if tc.validate {
				testutil.Must(t, a.Validate())
			}
			ctx, cancel := context.WithTimeout(context.Background(), tc.timeout)
			defer cancel()
			testutil.Checkf(t, (waitForChannels(ctx, a, nil) != nil) == tc.wantErr, "waitForChannels wantErr=%v", tc.wantErr)
		})
	}

	t.Run("timeout-keeps-status-not-body", func(t *testing.T) {
		app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
			io.WriteString(w, "owned-private-health-body")
		}))
		defer app.Close()
		a := testutil.ValidAssignment()
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}}
		a.Processes = []protocol.Process{{Name: "app"}}
		a.RuntimeEnvironment = map[string]string{"APP_SECRET": "owned-startup-private-value"}
		mgr := processes.NewManager(context.Background(), a)
		mgr.WriteOutput("app", []byte("Error: missing Content configuration; APP_SECRET=owned-startup-private-value\n"))
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		err := waitForChannels(ctx, a, mgr)
		testutil.Checkf(t, errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), "HTTP 503") && strings.Contains(err.Error(), "missing Content configuration") && !strings.Contains(err.Error(), "owned-startup-private-value") && !strings.Contains(err.Error(), "owned-private-health-body") && !strings.Contains(err.Error(), app.URL), "readiness privacy/status mismatch: %v", err)
	})
}

func TestAppReadinessTiming(t *testing.T) {
	singleApp := []protocol.Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"}}
	for _, tc := range []struct {
		name     string
		channels []protocol.Channel
		probe    func(started time.Time, r *http.Request) (*http.Response, error)
		verify   func(t *testing.T, elapsed time.Duration, attempts int, err error)
	}{
		{"retries-every-100ms", singleApp,
			func(s time.Time, r *http.Request) (*http.Response, error) {
				if time.Since(s) < 50*time.Millisecond {
					return nil, errors.New("connection refused")
				}
				return readinessResponse(r, http.StatusOK), nil
			},
			func(t *testing.T, d time.Duration, n int, err error) {
				testutil.Checkf(t, err == nil && d == 100*time.Millisecond && n == 2, "elapsed=%v attempts=%d err=%v", d, n, err)
			}},
		{"fast-connection-refusals", singleApp,
			func(s time.Time, r *http.Request) (*http.Response, error) {
				if time.Since(s) < 45*time.Second {
					return nil, errors.New("connection refused")
				}
				return readinessResponse(r, http.StatusOK), nil
			},
			func(t *testing.T, d time.Duration, n int, err error) {
				testutil.Checkf(t, err == nil && d == 45*time.Second && n > 120, "elapsed=%v attempts=%d err=%v", d, n, err)
			}},
		{"shared-bounded-window",
			[]protocol.Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"}, {Name: "forms", Kind: "app", Target: "http://forms.invalid", HealthPath: "/ready"}},
			func(s time.Time, r *http.Request) (*http.Response, error) {
				if r.URL.Host == "app.invalid" && time.Since(s) >= 400*time.Second {
					return readinessResponse(r, http.StatusOK), nil
				}
				return readinessResponse(r, http.StatusServiceUnavailable), nil
			},
			func(t *testing.T, d time.Duration, _ int, err error) {
				testutil.Checkf(t, errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), `channel "forms"`) && strings.Contains(err.Error(), "HTTP 503") && d == 420*time.Second && !strings.Contains(err.Error(), "private health body") && !strings.Contains(err.Error(), ".invalid"), "elapsed=%v err=%v", d, err)
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				started, attempts := time.Now(), 0
				a := testutil.ValidAssignment()
				a.Channels = tc.channels
				client := &http.Client{Transport: testutil.RoundTripFunc(func(r *http.Request) (*http.Response, error) {
					attempts++
					return tc.probe(started, r)
				})}
				err := waitForChannelsWithClient(context.Background(), a, nil, client)
				tc.verify(t, time.Since(started), attempts, err)
			})
		})
	}
}

func TestOpenCodePasswordIsLimitedToDeclaredAgentChannel(t *testing.T) {
	a := testutil.ValidAssignment()
	a.Processes = []protocol.Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "owned-generation-password"}}}
	for _, kind := range []string{"agent", "app", "ide"} {
		t.Run(kind, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:4096/api/info", nil)
			req.Header.Set("Authorization", "Bearer browser-input")
			authorizeAgentRequest(req, protocol.Channel{Name: "agent", Kind: kind}, a)
			if kind == "agent" {
				u, p, ok := req.BasicAuth()
				testutil.Check(t, ok && u == "opencode" && p == "owned-generation-password", "declared Agent missing credential")
			} else {
				testutil.Check(t, req.Header.Get("Authorization") == "Bearer browser-input", "Agent credential escaped")
			}
		})
	}
}

func TestDevelopmentChildEarlyChannels(t *testing.T) {
	t.Run("serves-agent-while-preview-unhealthy", func(t *testing.T) {
		checkout := t.TempDir()
		ws := filepath.Join(checkout, "services", "api")
		testutil.Must(t, os.MkdirAll(ws, 0700))
		preview := testutil.StatusServer(t, http.StatusServiceUnavailable)
		agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if u, p, ok := r.BasicAuth(); !ok || u != "opencode" || p != "owned-agent-readiness-password" {
				http.Error(w, "wrong Agent authority", http.StatusUnauthorized)
				return
			}
			if r.URL.Path != "/api/info" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"version":"2.3.2"}`)
		}))
		defer agent.Close()

		a := testutil.ValidAssignment()
		a.WorkspaceFolder, a.CheckoutFolder = ws, checkout
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: preview.URL, HealthPath: "/"}, {Name: "agent", Kind: "agent", Target: agent.URL, HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
		a.Processes = []protocol.Process{{Name: "agent", Command: []string{"sh", "-c", "exec sleep 30"}, Env: map[string]string{"OPENCODE_PASSWORD": "owned-agent-readiness-password"}}}

		p := startChildHarness(t, a, "owned-agent-before-preview", 3, 4*time.Second)
		op := p.sendOp(t, "observed-context", "file-context", "{}")
		var obs struct {
			WorkspaceFolder, CheckoutFolder string
			UserID                          int
		}
		testutil.Checkf(t, op.Action == "file-context" && op.Error == "" && json.Unmarshal([]byte(op.Data), &obs) == nil && obs.WorkspaceFolder == ws && obs.CheckoutFolder == checkout && obs.UserID == os.Geteuid(), "Child context mismatch: %#v", op)
		res := p.httpRequest(t, protocol.Message{StreamID: "agent-info", Channel: "agent", Method: http.MethodGet, Path: "/api/info"})
		testutil.Checkf(t, res.errMsg == "" && res.status == http.StatusOK && res.body == `{"version":"2.3.2"}`, "Agent response failed: %+v", res)
	})

	t.Run("accepts-terminal-before-agent-ready", func(t *testing.T) {
		t.Setenv("SHELL", "/bin/sh")
		a := testutil.ValidAssignment()
		a.WorkspaceFolder = t.TempDir()
		a.Channels = []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
		a.Processes = []protocol.Process{{Name: "agent", Command: []string{"/kabiro-missing-command"}}}

		p := startChildHarness(t, a, "owned-terminal-token", 2, 5*time.Second)
		testutil.Checkf(t, p.hello.Generation == 1, "unexpected generation: %d", p.hello.Generation)
		p.send(t, protocol.Message{Type: "websocket-open", Channel: "terminal", StreamID: "owned-pty", Path: "/owned-terminal"})
		ready := p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "owned-pty" })
		testutil.Checkf(t, ready.Type == "websocket-ready", "expected websocket-ready: %#v", ready)
		p.send(t, protocol.Message{Type: "websocket-message", StreamID: "owned-pty", MessageType: websocket.BinaryMessage, Data: b64("printf 'child-pty-%s\\n' ready\n")})
		var out strings.Builder
		p.waitMsg(t, func(m protocol.Message) bool {
			if m.StreamID != "owned-pty" {
				return false
			}
			testutil.Checkf(t, m.Type != "stream-error", "Terminal failed: %s", m.Error)
			if m.Type == "websocket-message" {
				b, err := base64.StdEncoding.DecodeString(m.Data)
				testutil.Must(t, err)
				out.Write(b)
			}
			return strings.Contains(out.String(), "child-pty-ready")
		})
	})

	t.Run("forwards-http-and-websocket", func(t *testing.T) {
		appUp := websocket.Upgrader{Subprotocols: []string{"vite-hmr"}}
		canceled := make(chan struct{}, 1)
		app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.WriteHeader(http.StatusNoContent)
			case "/content":
				w.Header().Set("Content-Type", "text/plain")
				fmt.Fprint(w, "connector-http")
			case "/progressive":
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: first\n\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				canceled <- struct{}{}
			case "/socket":
				if r.Host != "owned-app.runtime.localhost:58310" || r.Header.Get("Origin") != "http://owned-app.runtime.localhost:58310" ||
					r.Header.Get("Cookie") != "starter.session_token=owned-app" || r.Header.Get("X-Forwarded-Prefix") != "/runtime/owned/app" || r.Header.Get("Authorization") != "" {
					http.Error(w, "App context missing", http.StatusForbidden)
					return
				}
				if conn, err := appUp.Upgrade(w, r, nil); err == nil {
					defer conn.Close()
					if mt, data, err := conn.ReadMessage(); err == nil {
						conn.WriteMessage(mt, append([]byte("connector-"), data...))
					}
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer app.Close()

		a := testutil.ValidAssignment()
		a.WorkspaceFolder, a.Channels[0].Target = t.TempDir(), app.URL
		p := startChildHarness(t, a, "short-lived-token", 1, 10*time.Second)

		res := p.httpRequest(t, protocol.Message{StreamID: "http-1", Channel: "app", Method: http.MethodGet, Path: "/content"})
		testutil.Checkf(t, res.errMsg == "" && res.status == http.StatusOK && res.headers["Content-Type"] == "text/plain" && res.body == "connector-http", "unexpected HTTP: %+v", res)

		p.send(t, protocol.Message{
			Type: "websocket-open", StreamID: "ws-1", Channel: "app", Path: "/socket", Protocol: "vite-hmr",
			Headers: map[string]string{
				"cookie": "starter.session_token=owned-app", "x-forwarded-prefix": "/runtime/owned/app",
				"x-forwarded-host": "owned-app.runtime.localhost:58310", "x-forwarded-proto": "http",
				"origin": "http://owned-app.runtime.localhost:58310", "authorization": "Bearer must-not-forward",
				"sec-websocket-extensions": "permessage-deflate; client_max_window_bits",
			},
		})
		ready := p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "ws-1" })
		testutil.Checkf(t, ready.Type == "websocket-ready" && ready.Protocol == "vite-hmr", "unexpected WebSocket ready: %#v", ready)
		p.send(t, protocol.Message{Type: "websocket-message", StreamID: "ws-1", MessageType: websocket.TextMessage, Data: b64("ping")})
		echoed := p.waitMsg(t, func(m protocol.Message) bool { return m.StreamID == "ws-1" })
		b, err := base64.StdEncoding.DecodeString(echoed.Data)
		testutil.Checkf(t, err == nil && echoed.Type == "websocket-message" && string(b) == "connector-ping", "unexpected WebSocket echo: %#v %v", echoed, err)
		p.send(t, protocol.Message{Type: "stream-close", StreamID: "ws-1"})

		p.send(t, protocol.Message{Type: "http-request", StreamID: "http-progressive", Channel: "app", Method: http.MethodGet, Path: "/progressive"})
		chunk := p.waitMsg(t, func(m protocol.Message) bool {
			if m.StreamID != "http-progressive" {
				return false
			}
			testutil.Checkf(t, m.Type == "http-response" || m.Type == "stream-data", "unexpected progressive response: %s", m.Type)
			return m.Type == "stream-data"
		})
		data, _ := base64.StdEncoding.DecodeString(chunk.Data)
		testutil.Checkf(t, string(data) == "data: first\n\n", "unexpected progressive chunk: %s", data)
		p.send(t, protocol.Message{Type: "stream-close", StreamID: "http-progressive"})
		testutil.AwaitSig(t, canceled, 3*time.Second, "Kabiro cancellation did not reach upstream HTTP")
	})
}

func TestTerminalSessions(t *testing.T) {
	t.Run("survives-browser-detach", func(t *testing.T) {
		h := newTermHarness(t, 32)
		h.mgr.Attach(protocol.Message{StreamID: "stream-1", Path: "/terminal-a"})
		first := h.mgr.Observation()
		testutil.Check(t, first.TerminalCount != nil && *first.TerminalCount == 1 && first.TerminalRevision != nil, "created PTY has no observation")
		testutil.WaitForMessage(t, h.msgs, func(m protocol.Message) bool { return m.Type == "websocket-ready" && m.StreamID == "stream-1" })
		h.write("stream-1", "export KABIRO_REATTACH_PROOF=original; printf 'terminal-replay-%s\\n' ok\n")
		h.waitOutput("stream-1", "terminal-replay-ok")
		testutil.Check(t, h.mgr.Detach("stream-1") && *h.mgr.Observation().TerminalCount == 1, "detach failed or reported idle PTY")
		h.attachReady("stream-2", "/terminal-a")
		h.waitOutput("stream-2", "terminal-replay-ok")
		h.write("stream-2", "printf 'after-reattach=%s\\n' \"$KABIRO_REATTACH_PROOF\"\n")
		h.waitOutput("stream-2", "after-reattach=original")
		testutil.Must(t, h.mgr.Close("terminal-a"))
		closed := h.mgr.Observation()
		testutil.Check(t, closed.TerminalCount != nil && *closed.TerminalCount == 0 && closed.TerminalRevision != nil && *closed.TerminalRevision > *first.TerminalRevision, "PTY close did not advance observation")
		h.attachReady("stream-3", "/terminal-b")
		h.mgr.CloseAll()
		testutil.Check(t, *h.mgr.Observation().TerminalCount == 0, "expected workspace stop to close every terminal")
	})

	t.Run("limit-rejects-ninth-and-close-frees-capacity", func(t *testing.T) {
		t.Setenv("SHELL", "/bin/sh")
		h := newTermHarness(t, 256)
		for i := range 8 {
			h.attachReady(fmt.Sprintf("limit-stream-%d", i), fmt.Sprintf("/limit-terminal-%d", i))
		}
		h.mgr.Attach(protocol.Message{StreamID: "ninth", Path: "/ninth"})
		testutil.WaitForMessage(t, h.msgs, func(m protocol.Message) bool { return m.Type == "stream-error" && m.StreamID == "ninth" && m.Error == "terminal session limit reached" })
		testutil.Check(t, !h.mgr.Detach("ninth") && *h.mgr.Observation().TerminalCount == 8, "terminal limit created extra work")
		testutil.Must(t, h.mgr.Close("limit-terminal-0"))
		h.attachReady("replacement", "/replacement")
	})
}

type appAuthCase struct {
	name, channel, kind, auth string
	undeclared, invalid       bool
}

var commonAppAuthValueCases = []appAuthCase{
	{"isolated-app", "app", "app", "Bearer isolated-app", false, false},
	{"generic-authorization-stays-stripped", "app", "app", "", false, false},
	{"byte-limit", "app", "app", "Bearer " + strings.Repeat("x", protocol.MaxAppAuthorizationBytes-7), false, false},
	{"multibyte-limit", "app", "app", "Basic " + strings.Repeat("é", (protocol.MaxAppAuthorizationBytes-6)/2), false, false},
	{"oversized", "app", "app", "Bearer " + strings.Repeat("x", protocol.MaxAppAuthorizationBytes-6), false, true},
	{"multibyte-oversized", "app", "app", "Basic " + strings.Repeat("é", protocol.MaxAppAuthorizationBytes/2), false, true},
	{"CR", "app", "app", "Bearer isolated-app\rX-Injected: owned", false, true},
	{"LF", "app", "app", "Bearer isolated-app\nX-Injected: owned", false, true},
	{"CRLF", "app", "app", "Bearer isolated-app\r\nX-Injected: owned", false, true},
	{"NUL", "app", "app", "Bearer isolated-app\x00", false, true},
	{"tab", "app", "app", "Bearer isolated\tapp", false, true},
	{"control", "app", "app", "Bearer isolated-app\x1f", false, true},
	{"DEL", "app", "app", "Bearer isolated-app\x7f", false, true},
	{"non-byte", "app", "app", "Bearer isolated-app\u0100", false, true},
	{"agent", "agent", "agent", "Bearer isolated-app", false, true},
	{"ide", "ide", "ide", "Bearer isolated-app", false, true},
}

var wsAppAuthHeaders = map[string]string{
	"Authorization": "Bearer kabiro-must-not-forward", "aUtHoRiZaTiOn": "Bearer alternate-must-not-forward",
	"Proxy-Authorization": "Bearer parent-must-not-forward", "Proxy-Connection": "keep-alive",
	"X-Kabiro-Parent-Token": "parent-only-capability", "X-Kabiro-Connector-Role": "parent",
	"ATE-Target-Actor": "foreign/actor", "Host": "foreign.test", "cookie": "app_session=owned",
	"X-App": "ordinary", "origin": "http://app.kabiro.invalid",
}

func TestChildWebSocketAppAuthorization(t *testing.T) {
	cases := append(append([]appAuthCase{}, commonAppAuthValueCases...),
		appAuthCase{"additional-app", "app-forms", "app", "Bearer isolated-app", false, false},
		appAuthCase{"verification", "verification", "verification", "Bearer isolated-app", false, true},
		appAuthCase{"app-name-is-not-app-kind", "app", "agent", "Bearer isolated-app", false, true},
		appAuthCase{"undeclared", "app", "app", "Bearer isolated-app", true, true},
		appAuthCase{"terminal", "terminal", "ide", "Bearer isolated-app", false, true},
		appAuthCase{"terminal-cannot-alias-app", "terminal", "app", "Bearer isolated-app", false, true},
		appAuthCase{"language", "language", "ide", "Bearer isolated-app", false, true},
		appAuthCase{"language-cannot-alias-app", "language", "app", "Bearer isolated-app", false, true},
	)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var upstreamConns atomic.Int32
			observed, appDone := make(chan *http.Request, 1), make(chan struct{})
			appUp := websocket.Upgrader{Subprotocols: []string{"owned-hmr"}, CheckOrigin: func(*http.Request) bool { return true }}
			app := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(appDone)
				observed <- r.Clone(ctx)
				conn, err := appUp.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				defer context.AfterFunc(ctx, func() { conn.Close() })()
				for {
					if k, d, err := conn.ReadMessage(); err != nil || conn.WriteMessage(k, d) != nil {
						return
					}
				}
			}))
			app.Config.ConnState = func(_ net.Conn, s http.ConnState) {
				if s == http.StateNew {
					upstreamConns.Add(1)
				}
			}
			app.Start()
			defer app.Close()

			a := protocol.Assignment{WorkspaceFolder: t.TempDir(), Channels: []protocol.Channel{{Name: tc.channel, Kind: tc.kind, Target: app.URL}}, Processes: []protocol.Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "agent-only-password"}}}}
			if tc.undeclared {
				a.Channels[0].Name = "another-app"
			}
			rt := &childRuntime{streams: make(map[string]*wsStream)}
			rt.managers.terminals = terminal.NewManager(ctx, a, rt.send)
			t.Cleanup(func() { cancel(); rt.closeStream("owned-auth"); rt.managers.terminals.CloseAll() })
			remote := startReadLoopHarness(t, ctx, a, "child-control-only", rt)

			testutil.Must(t, remote.WriteJSON(protocol.Message{
				Type: "websocket-open", StreamID: "owned-auth", Channel: tc.channel, Path: "/hmr?q=original",
				Protocol: "owned-hmr", AppAuthorization: tc.auth, Headers: wsAppAuthHeaders,
			}))
			var first protocol.Message
			testutil.Must(t, remote.ReadJSON(&first))
			if tc.invalid {
				testutil.Check(t, first.Type == "stream-error" && first.StreamID == "owned-auth" && first.Error == "invalid App authorization" && upstreamConns.Load() == 0 && *rt.managers.terminals.Observation().TerminalCount == 0, "invalid App authorization was not rejected cleanly")
				return
			}
			testutil.Check(t, first.Type == "websocket-ready" && first.StreamID == "owned-auth" && first.Protocol == "owned-hmr", "declared App WebSocket was not confirmed")
			req := <-observed
			wantAuth := 0
			if tc.auth != "" {
				wantAuth = 1
			}
			testutil.Check(t, req.URL.RequestURI() == "/hmr?q=original" && req.Host == strings.TrimPrefix(app.URL, "http://") && req.Header.Get("Authorization") == tc.auth && len(req.Header.Values("Authorization")) == wantAuth && req.Header.Get("Cookie") == "app_session=owned" && req.Header.Get("X-App") == "ordinary", "Child changed App headers")
			for _, name := range []string{"Proxy-Authorization", "Proxy-Connection", "X-Kabiro-Parent-Token", "X-Kabiro-Connector-Role", "ATE-Target-Actor"} {
				testutil.Check(t, req.Header.Get(name) == "", "foreign capability header reached App", name)
			}
			for _, frame := range []struct {
				kind int
				data []byte
			}{{websocket.TextMessage, []byte("owned text")}, {websocket.BinaryMessage, []byte{0, 255, 7}}} {
				enc := b64Bytes(frame.data)
				testutil.Must(t, remote.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "owned-auth", MessageType: frame.kind, Data: enc}))
				var echoed protocol.Message
				testutil.Must(t, remote.ReadJSON(&echoed))
				testutil.Check(t, echoed.Type == "websocket-message" && echoed.MessageType == frame.kind && echoed.Data == enc, "App WebSocket changed frame")
			}
			testutil.Must(t, remote.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "owned-auth"}))
			testutil.AwaitSig(t, appDone, 4*time.Second, "authenticated App WebSocket did not close")
			testutil.Check(t, upstreamConns.Load() == 1, "App handshake was replayed")
		})
	}
}

func TestChildWebSocketWriteOverflowClosesStalledStreamWithoutBlocking(t *testing.T) {
	serverClosed := make(chan struct{})
	up := testutil.StartWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
		defer close(serverClosed)
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	stream := newWSStream(testutil.DialRawWS(t, up))
	rt := &childRuntime{streams: map[string]*wsStream{"stalled": stream}, managers: childManagers{terminals: terminal.NewManager(context.Background(), testutil.ValidAssignment(), func(protocol.Message) error { return nil })}}
	defer rt.managers.terminals.CloseAll()
	msg := protocol.Message{StreamID: "stalled", MessageType: websocket.TextMessage, Data: b64("frame")}
	for range childWSWriteQueueSize {
		rt.writeWebSocket(msg)
	}
	done := make(chan struct{})
	go func() { defer close(done); rt.writeWebSocket(msg) }()
	testutil.AwaitSig(t, done, time.Second, "writeWebSocket blocked on full queue")
	rt.streamLock.Lock()
	_, reg := rt.streams["stalled"]
	rt.streamLock.Unlock()
	testutil.Check(t, !reg, "overflowed WebSocket stream remained registered")
	testutil.AwaitSig(t, stream.done, time.Millisecond, "overflowed WebSocket stream was not closed")
	testutil.AwaitSig(t, serverClosed, 2*time.Second, "overflowed WebSocket connection did not close cleanly")
}

type repeatedByteReader struct{}

func (*repeatedByteReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	return len(p), nil
}

func TestChildBoundsFiniteResponsesWithoutTruncatingNativeEventStreams(t *testing.T) {
	for _, tc := range []struct {
		name, kind, method, path, contentType string
		streaming                             bool
	}{
		{"events", "agent", "GET", "/api/event", "text/event-stream; charset=utf-8", true},
		{"following-log", "agent", "GET", "/api/session/ses_owned/log?follow=true", "text/event-stream", true},
		{"finite-log", "agent", "GET", "/api/session/ses_owned/log?follow=false", "text/event-stream", false},
		{"app", "app", "GET", "/api/event", "text/event-stream", false},
		{"wrong-type", "agent", "GET", "/api/event", "application/json", false},
		{"other-path", "agent", "GET", "/api/info", "text/event-stream", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payloadSize := protocol.MaxResponseBytes + 1024
			rt, msgs := newHTTPChildHarness(t, protocol.Channel{Name: "owned", Kind: tc.kind}, func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				io.CopyN(w, &repeatedByteReader{}, int64(payloadSize))
			})
			done := make(chan struct{})
			go func() {
				defer close(done)
				rt.handleHTTPRequest(context.Background(), protocol.Message{StreamID: "owned", Channel: "owned", Method: tc.method, Path: tc.path})
			}()
			res := readHTTPMessages(t, msgs, "owned")
			<-done
			if tc.streaming {
				testutil.Checkf(t, res.errMsg == "" && len(res.body) == payloadSize, "native stream truncated after %d bytes: %s", len(res.body), res.errMsg)
			} else {
				testutil.Checkf(t, res.errMsg != "" && len(res.body) <= protocol.MaxResponseBytes, "finite response lost its bound: %d bytes, err=%q", len(res.body), res.errMsg)
			}
		})
	}
}

func TestRunChildLifecycleAndNilSafety(t *testing.T) {
	t.Run("reconnect-abort-with-nil-control", func(t *testing.T) {
		srv, peers := startHelloPeerServer(t)
		a := testutil.ValidAssignment()
		a.WorkspaceFolder, a.ControlURL, a.Channels = t.TempDir(), testutil.WSURL(srv), []protocol.Channel{{Name: "ide", Kind: "ide"}}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := startChild(t, ctx, a, "owned-reconnect-abort-token")
		<-peers
		srv.Close()
		time.Sleep(350 * time.Millisecond)
		cancel()
		testutil.AwaitErr(t, done, 5*time.Second, "RunChild did not exit after reconnect abort")
	})

	t.Run("close-resources-with-nil-managers", func(t *testing.T) {
		rt := &childRuntime{streams: make(map[string]*wsStream)}
		rt.stopManagers(false, true)
		rt.disconnectStreams()
		rt.writeWebSocket(protocol.Message{StreamID: "s1", Data: ""})
		rt.openWebSocket(context.Background(), protocol.Message{StreamID: "s1", Channel: "terminal"})
	})

	t.Run("waits-for-kabiro-before-initial-connection", func(t *testing.T) {
		a := testutil.ValidAssignment()
		a.WorkspaceFolder, a.Channels = t.TempDir(), nil
		observed := make(chan protocol.Message, 1)
		var requests atomic.Int32
		up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Kabiro-Runtime-Attempt") != a.RuntimeAttemptID || r.Header.Get("X-Kabiro-Runtime-Generation") != "1" || r.Header.Get("Authorization") != "Bearer owned-test-capability" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
				t.Error("Child retry changed admitted capability or identity")
			}
			if requests.Add(1) == 1 {
				http.Error(w, "Kabiro restarting", http.StatusServiceUnavailable)
				return
			}
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			var hello protocol.Message
			if conn.ReadJSON(&hello) != nil {
				return
			}
			observed <- hello
			for conn.ReadJSON(&hello) == nil {
			}
		}))
		defer srv.Close()
		a.ControlURL = testutil.WSURL(srv)
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		completed := startChild(t, ctx, a, "owned-test-capability")
		select {
		case err := <-completed:
			t.Fatalf("Initial Kabiro downtime killed admitted child: %v", err)
		case hello := <-observed:
			testutil.Checkf(t, hello.Type == "hello" && hello.Role == "child" && hello.AttemptID == a.RuntimeAttemptID && hello.Generation == a.Generation, "Child changed identity: %#v", hello)
		case <-ctx.Done():
			t.Fatal("Child did not recover initial connection")
		}
		cancel()
		testutil.AwaitErr(t, completed, time.Second, "Child ignored cancellation")
	})
}

func TestChildHTTPAppAuthorization(t *testing.T) {
	cases := append(append([]appAuthCase{}, commonAppAuthValueCases...),
		appAuthCase{"source-denied", "app", "source", "Bearer isolated-app", false, true},
	)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			observed := make(chan http.Header, 1)
			rt, msgs := newHTTPChildHarness(t, protocol.Channel{Name: "app", Kind: tc.kind}, func(w http.ResponseWriter, r *http.Request) {
				observed <- r.Header.Clone()
				w.WriteHeader(http.StatusNoContent)
			})
			wire, err := json.Marshal(map[string]any{
				"type": "http-request", "streamId": "owned", "channel": "app", "method": "GET", "path": "/",
				"headers": map[string]string{"cookie": "app_session=owned", "authorization": "Bearer must-not-forward"}, "appAuthorization": tc.auth,
			})
			testutil.Must(t, err)
			var msg protocol.Message
			testutil.Must(t, json.Unmarshal(wire, &msg))
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			rt.handleHTTPRequest(ctx, msg)
			res := readHTTPMessages(t, msgs, "owned")
			if tc.invalid {
				testutil.Check(t, res.first.Type == "stream-error" && res.errMsg == "invalid App authorization" && len(observed) == 0, "invalid App authorization did not fail cleanly")
				return
			}
			testutil.Check(t, res.first.Type == "http-response" && res.status == http.StatusNoContent && res.errMsg == "", "App authorization response failed")
			h := <-observed
			testutil.Check(t, h.Get("Authorization") == tc.auth && h.Get("Cookie") == "app_session=owned", "App auth or Cookie mismatch")
		})
	}
}

func TestChildHTTPResponseCookies(t *testing.T) {
	atCountLimit := make([]string, 128)
	for i := range atCountLimit {
		atCountLimit[i] = fmt.Sprintf("session%d=owned", i)
	}
	for _, tc := range []struct {
		name    string
		cookies []string
		invalid bool
	}{
		{"absent", nil, false},
		{"separate-with-expiry", []string{"session=owned; Path=/private; HttpOnly", "theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/", "session=; Max-Age=0; Path=/old"}, false},
		{"count-limit", atCountLimit, false},
		{"count-exceeded", append(append([]string{}, atCountLimit...), "extra=owned"), true},
		{"byte-limit", []string{"large=" + strings.Repeat("x", (64<<10)-6)}, false},
		{"byte-limit-exceeded", []string{"large=" + strings.Repeat("x", (64<<10)-5)}, true},
		{"aggregate-byte-limit", []string{"first=" + strings.Repeat("x", (32<<10)-6), "other=" + strings.Repeat("x", (32<<10)-6)}, false},
		{"aggregate-byte-limit-exceeded", []string{"first=" + strings.Repeat("x", (32<<10)-6), "other=" + strings.Repeat("x", (32<<10)-5)}, true},
		{"multibyte-limit", []string{"large=" + strings.Repeat("é", ((64<<10)-6)/2)}, false},
		{"multibyte-limit-exceeded", []string{"large=" + strings.Repeat("é", (64<<10)/2)}, true},
		{"empty-header", []string{""}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reqCookies := make(chan string, 1)
			rt, msgs := newHTTPChildHarness(t, protocol.Channel{Name: "app", Kind: "app"}, func(w http.ResponseWriter, r *http.Request) {
				reqCookies <- r.Header.Get("Cookie")
				for _, c := range tc.cookies {
					w.Header().Add("Set-Cookie", c)
				}
				w.Header().Set("Content-Type", "text/plain")
				fmt.Fprint(w, "App")
			})
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			rt.handleHTTPRequest(ctx, protocol.Message{StreamID: "owned", Channel: "app", Method: http.MethodGet, Path: "/", Cookies: []string{"response_only=must-not-forward"}})
			testutil.Check(t, len(reqCookies) == 1 && <-reqCookies == "", "response-only cookies were forwarded or request missed target")
			res := readHTTPMessages(t, msgs, "owned")
			if tc.invalid {
				testutil.Checkf(t, res.first.Type == "stream-error" && res.errMsg == "invalid channel response cookies" && len(res.first.Cookies) == 0 && len(res.first.Headers) == 0, "invalid cookies did not fail before headers: %#v", res.first)
				return
			}
			testutil.Checkf(t, res.errMsg == "" && res.first.Type == "http-response" && res.status == http.StatusOK && res.headers["Content-Type"] == "text/plain" && reflect.DeepEqual(res.cookies, tc.cookies), "HTTP response lost separate cookies: %+v", res)
			for name := range res.headers {
				testutil.Check(t, !strings.EqualFold(name, "Set-Cookie"), "HTTP response duplicated a flattened cookie")
			}
		})
	}
}

func TestFailedAppPublishesStartupOutputAndFailsWithoutWaitingForHealthTimeout(t *testing.T) {
	app := testutil.StatusServer(t, http.StatusServiceUnavailable)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	observed := make(chan []protocol.Message, 1)
	control := testutil.StartWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owned-startup-token" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			return
		}
		d, _ := ctx.Deadline()
		conn.SetReadDeadline(d.Add(time.Second))
		var msgs []protocol.Message
		for {
			var msg protocol.Message
			if conn.ReadJSON(&msg) != nil {
				break
			}
			msgs = append(msgs, msg)
			if msg.Type == "status" && msg.Phase == "failed" {
				break
			}
		}
		observed <- msgs
	})
	a := testutil.ValidAssignment()
	ver := uint64(1)
	a.WorkspaceFolder, a.ControlURL, a.EnvironmentVersion = t.TempDir(), testutil.WSURL(control), &ver
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}}
	a.Processes = []protocol.Process{{Name: "app", Label: "Owned website", Command: []string{"sh", "-c", "printf 'error: missing API_KEY=owned-startup-secret\\n'; exit 7"}}}
	a.RuntimeEnvironment = map[string]string{"API_KEY": "owned-startup-secret"}
	err := runChild(ctx, a, "owned-startup-token", childOptions{})
	var out strings.Builder
	var failedState, ready bool
	for _, msg := range <-observed {
		ready = ready || msg.Type == "hello"
		if msg.Type == "process-output" && msg.Process == "app" {
			b, decErr := base64.StdEncoding.DecodeString(msg.Data)
			testutil.Must(t, decErr)
			out.Write(b)
		}
		if msg.Type == "process-state" && msg.Process == "app" && msg.ProcessState == "failed" && msg.ExitCode != nil && *msg.ExitCode == 7 {
			failedState = true
		}
		testutil.Check(t, !(msg.Type == "status" && strings.Contains(msg.Error, "owned-startup-secret")), "startup failure persisted secret")
	}
	testutil.Checkf(t, strings.Contains(out.String(), "error: missing API_KEY=") && failedState && !ready, "visibility mismatch: out=%q failed=%v ready=%v", out.String(), failedState, ready)
	testutil.Checkf(t, ctx.Err() == nil && err != nil && strings.Contains(err.Error(), `process "app"`) && strings.Contains(err.Error(), "7") && strings.Contains(err.Error(), "missing") && !strings.Contains(err.Error(), "owned-startup-secret"), "sanitized cause mismatch: %v", err)
}

func TestChildAppProxyAuthorityAndSSH(t *testing.T) {
	t.Run("preserves-authenticated-browser-host", func(t *testing.T) {
		for _, kind := range []string{"app", "agent"} {
			for _, auth := range []struct{ host, proto string }{{"owned-app.runtime.localhost:58310", "http"}, {"owned-app.preview.example.test", "https"}, {"[::1]:58310", "http"}} {
				t.Run(kind+"/"+auth.host, func(t *testing.T) {
					origin, observed := auth.proto+"://"+auth.host, make(chan *http.Request, 1)
					app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { observed <- r; w.WriteHeader(http.StatusNoContent) }))
					defer app.Close()
					rt := childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "owned", Kind: kind, Target: app.URL}}}, httpClient: app.Client()}
					rt.handleHTTPRequest(context.Background(), protocol.Message{StreamID: "owned", Channel: "owned", Method: http.MethodOptions, Path: "/admin/auth/config", Headers: map[string]string{"origin": origin, "x-forwarded-host": auth.host, "x-forwarded-proto": auth.proto, "host": "must-not-use-client-host.invalid"}})
					req := <-observed
					wantHost := strings.TrimPrefix(app.URL, "http://")
					if kind == "app" {
						wantHost = auth.host
					}
					testutil.Checkf(t, req.Host == wantHost && req.Header.Get("Origin") == origin, "Host=%q Origin=%q want=%q", req.Host, req.Header.Get("Origin"), wantHost)
				})
			}
		}
	})

	t.Run("rejects-malformed-proxy-authority", func(t *testing.T) {
		for _, headers := range []map[string]string{
			{"x-forwarded-host": "user@other.invalid", "x-forwarded-proto": "http"},
			{"x-forwarded-host": "app.invalid/path", "x-forwarded-proto": "http"},
			{"x-forwarded-host": "app.invalid?target=other", "x-forwarded-proto": "http"},
			{"x-forwarded-host": "app.invalid#other", "x-forwarded-proto": "http"},
			{"x-forwarded-host": "app.invalid\r\ninjected: value", "x-forwarded-proto": "http"},
			{"x-forwarded-host": "app.invalid", "x-forwarded-proto": "file"},
			{"x-forwarded-host": "app.invalid"}, {"x-forwarded-proto": "http"},
		} {
			t.Run(headers["x-forwarded-host"]+"/"+headers["x-forwarded-proto"], func(t *testing.T) {
				requests := 0
				rt := childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}}, httpClient: &http.Client{Transport: testutil.RoundTripFunc(func(*http.Request) (*http.Response, error) {
					requests++
					return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
				})}}
				rt.handleHTTPRequest(context.Background(), protocol.Message{StreamID: "owned", Channel: "app", Method: http.MethodOptions, Path: "/", Headers: headers})
				testutil.Check(t, requests == 0, "malformed App proxy authority reached upstream")
			})
		}
	})

	t.Run("ssh-rejects-app-auth-and-non-dev", func(t *testing.T) {
		ctx := context.Background()
		sshMgr, err := sshserver.NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(protocol.Message) error { return nil })
		testutil.Must(t, err)
		defer sshMgr.CloseAll()
		ch := []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}
		devRt := childRuntime{assignment: protocol.Assignment{Channels: ch}, managers: childManagers{ssh: sshMgr}}
		devRt.openWebSocket(ctx, protocol.Message{StreamID: "ssh-app-auth", Channel: "ssh", AppAuthorization: "Bearer app-only"})
		testutil.Check(t, !sshMgr.Detach("ssh-app-auth"), "AppAuthorization opened SSH stream")
		prodRt := childRuntime{assignment: protocol.Assignment{Channels: ch}}
		prodRt.openWebSocket(ctx, protocol.Message{StreamID: "ssh-non-dev", Channel: "ssh"})
		testutil.Check(t, len(prodRt.streams) == 0, "non-development runtime opened SSH stream")
	})
}

type blockedLanguageInput struct {
	pipe                 *io.PipeWriter
	started, closed      chan struct{}
	writeOnce, closeOnce sync.Once
}

func (i *blockedLanguageInput) Write(v []byte) (int, error) {
	i.writeOnce.Do(func() { close(i.started) })
	return i.pipe.Write(v)
}
func (i *blockedLanguageInput) Close() error {
	i.closeOnce.Do(func() { close(i.closed) })
	return i.pipe.Close()
}

func TestLanguageBackpressureCannotBlockControlClose(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader, writer := io.Pipe()
	defer reader.Close()
	input := &blockedLanguageInput{pipe: writer, started: make(chan struct{}), closed: make(chan struct{})}
	mgr := language.NewManager(ctx, testutil.ValidAssignment(), func(protocol.Message) error { return nil })
	mgr.RegisterSession("owned-language", "workspace-a", "/workspace", exec.Command("unused"), input)
	defer mgr.CloseAll()
	rt := &childRuntime{managers: childManagers{languages: mgr}}
	peer := startReadLoopHarness(t, ctx, testutil.ValidAssignment(), "owned-test-control", rt)
	body := `{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"kabiro-workspace://workspace-a/main.ts","languageId":"typescript","version":1,"text":"const n = 1;"}}}`
	testutil.Must(t, peer.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "owned-language", MessageType: 1, Data: b64(body)}))
	testutil.AwaitSig(t, input.started, time.Second, "language write did not reach pipe")
	testutil.Must(t, peer.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "owned-language"}))
	select {
	case <-input.closed:
	case <-time.After(time.Second):
		mgr.Close("owned-language")
		t.Fatal("language stdin backpressure blocked stream-close")
	}
}

func reloadOp(id, data string) protocol.Message {
	return protocol.Message{Type: "operation-request", OperationID: id, Action: "runtime-reload", Data: data}
}

func newReloadRuntime(t *testing.T, ws, attempt string, gen uint64, appURL, cmd string, prep *nativeProjectPreparation) (context.Context, *childRuntime) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	a := testutil.ValidAssignment()
	a.RuntimeAttemptID, a.Generation, a.WorkspaceFolder = attempt, gen, ws
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: appURL, HealthPath: "/health"}}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", cmd}}}
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	mgr := newProcessManager(t, a)
	testutil.Must(t, mgr.StartAll())
	return ctx, &childRuntime{ctx: ctx, assignment: a, preparation: prep, managers: childManagers{processes: mgr}}
}

func TestPreparationAndRuntimeReload(t *testing.T) {
	t.Run("preparation-hash-skip-rerun-and-failure", func(t *testing.T) {
		home, ws := t.TempDir(), t.TempDir()
		t.Setenv("HOME", home)
		lockFile, runsFile := filepath.Join(ws, "bun.lock"), filepath.Join(ws, "prep-runs")
		testutil.Must(t, os.WriteFile(lockFile, []byte("lock-v1"), 0644))
		a := testutil.ValidAssignment()
		a.WorkspaceFolder = ws
		prep := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'run\\n' >> " + runsFile}}
		countRuns := func() int { b, err := os.ReadFile(runsFile); testutil.Must(t, err); return strings.Count(string(b), "run\n") }

		skipped, err := runPreparationIfNeeded(t.Context(), a, prep, "")
		testutil.Must(t, err)
		saved, err := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
		testutil.Check(t, !skipped && err == nil && len(strings.TrimSpace(string(saved))) == 64, "initial preparation/hash mismatch")

		skipped, err = runPreparationIfNeeded(t.Context(), a, prep, "")
		testutil.Check(t, err == nil && skipped && countRuns() == 1, "unchanged lockfile did not skip preparation")

		testutil.Must(t, os.WriteFile(lockFile, []byte("lock-v2"), 0644))
		skipped, err = runPreparationIfNeeded(t.Context(), a, prep, "")
		testutil.Check(t, err == nil && !skipped && countRuns() == 2, "changed lockfile did not re-run preparation")

		prevHash, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
		_, err = runPreparationIfNeeded(t.Context(), a, &nativeProjectPreparation{Command: []string{"sh", "-c", "exit 1"}}, "")
		afterFailHash, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
		testutil.Check(t, err != nil && string(prevHash) == string(afterFailHash), "failed preparation succeeded or overwrote saved hash")
	})

	t.Run("reload-skips-or-runs-preparation-and-restarts-app", func(t *testing.T) {
		ws := t.TempDir()
		lockFile, prepRuns, appStarts := filepath.Join(ws, "package-lock.json"), filepath.Join(ws, "prep-runs"), filepath.Join(ws, "app-starts")
		testutil.Must(t, os.WriteFile(lockFile, []byte(`{"v":1}`), 0644))
		prep := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'prep\\n' >> " + prepRuns}}
		ctx, rt := newReloadRuntime(t, ws, "runtime-test", 1, testutil.StatusServer(t, http.StatusOK).URL, "printf 'v1\\n' >> "+appStarts+"; while :; do sleep 0.1; done", prep)
		skipped, err := runPreparationIfNeeded(t.Context(), rt.assignment, prep, "")
		testutil.Check(t, err == nil && !skipped, "initial prep should run")
		waitFileContains(t, appStarts, "v1\n")

		res, err := rt.handleRuntimeReload(ctx, reloadOp("reload-1", fmt.Sprintf(`{"processes":[{"name":"app","command":["sh","-c","printf 'v2\\n' >> %s; while :; do sleep 0.1; done"]}]}`, appStarts)))
		testutil.Must(t, err)
		prepData, _ := os.ReadFile(prepRuns)
		testutil.Check(t, res["reloaded"] == true && res["preparationSkipped"] == true && strings.Count(string(prepData), "prep\n") == 1, "reload-1 should skip preparation")
		waitFileContains(t, appStarts, "v2\n")

		testutil.Must(t, os.WriteFile(lockFile, []byte(`{"v":2}`), 0644))
		res, err = rt.handleRuntimeReload(ctx, reloadOp("reload-2", `{}`))
		testutil.Must(t, err)
		prepData, _ = os.ReadFile(prepRuns)
		testutil.Check(t, res["reloaded"] == true && res["preparationSkipped"] == false && strings.Count(string(prepData), "prep\n") == 2, "reload-2 should re-run preparation")
	})

	t.Run("reload-sends-hello-and-respects-timeout", func(t *testing.T) {
		testutil.Check(t, procutil.RuntimeReloadTimeout == 180*time.Second, "unexpected procutil.RuntimeReloadTimeout")
		appSrv1, appSrv2 := testutil.StatusServer(t, http.StatusOK), testutil.StatusServer(t, http.StatusOK)
		ctx, rt := newReloadRuntime(t, t.TempDir(), "attempt-reload", 3, appSrv1.URL, "while :; do sleep 0.1; done", nil)
		rt.managers.terminals = terminal.NewManager(ctx, rt.assignment, func(protocol.Message) error { return nil })
		rt.managers.commands = commands.NewManager(ctx, rt.assignment, func(protocol.Message) error { return nil })
		defer rt.stopManagers(false, true)

		srv, received := startMessageCollector(t, 32)
		ctrl := newTestControl(t, srv)
		rt.setControl(ctrl)
		rt.managers.processes.Connect(ctrl)

		rt.handleOperation(reloadOp("reload-hello-1", fmt.Sprintf(
			`{"processes":[{"name":"app","command":["sh","-c","while :; do sleep 0.1; done"]}],"channels":[{"name":"app","kind":"app","target":%q,"healthPath":"/health"}]}`,
			appSrv2.URL,
		)))
		var gotHello *protocol.Message
		gotResp := testutil.WaitForMessage(t, received, func(m protocol.Message) bool {
			if m.Type == "hello" {
				copied := m
				gotHello = &copied
			}
			return m.Type == "operation-response" && m.OperationID == "reload-hello-1"
		})
		testutil.Checkf(t, gotResp.Error == "" && gotHello != nil && gotHello.Role == "child" && gotHello.AttemptID == "attempt-reload" && gotHello.Generation == 3 && len(gotHello.Channels) == 1 && gotHello.Channels[0].Target == appSrv2.URL, "reload hello/resp mismatch: resp=%+v hello=%+v", gotResp, gotHello)

		rt.preparation = &nativeProjectPreparation{Command: []string{"sh", "-c", "sleep 30"}}
		shortCtx, shortCancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer shortCancel()
		start := time.Now()
		_, err := rt.handleRuntimeReload(shortCtx, reloadOp("reload-timeout", `{}`))
		testutil.Checkf(t, err != nil && time.Since(start) < 2*time.Second, "runtime-reload timeout mismatch: err=%v elapsed=%v", err, time.Since(start))
	})
}

func forkTestAssignment(ws, attempt string, gen uint64, uid, controlURL, appURL string, includeIDE bool, env map[string]string, cmd string) protocol.Assignment {
	a := testutil.ValidAssignment()
	a.RuntimeAttemptID, a.Generation, a.WorkspaceFolder, a.ControlURL, a.RuntimeEnvironment = attempt, gen, ws, controlURL, env
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: appURL, HealthPath: "/health"}}
	if includeIDE {
		a.Channels = append([]protocol.Channel{{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"}}, a.Channels...)
	}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", cmd}}}
	if uid != "" {
		a.SetNativeActorUID(uid)
	}
	return a
}

func waitCommandView(t *testing.T, p controlPeer, action, id string, done func(protocol.CommandView) bool, timeoutMsg string) protocol.CommandView {
	t.Helper()
	var last protocol.CommandView
	testutil.WaitUntil(t, 5*time.Second, 25*time.Millisecond, func() bool {
		r := p.sendOp(t, fmt.Sprintf("op-%s-%d", action, time.Now().UnixNano()), action, fmt.Sprintf(`{"id":%q}`, id))
		testutil.Checkf(t, r.Error == "", "%s failed: %s", action, r.Error)
		testutil.Must(t, json.Unmarshal([]byte(r.Data), &last))
		return done(last)
	}, timeoutMsg)
	return last
}

func startForkChild(t *testing.T, timeout time.Duration, a1 protocol.Assignment, currentUID *atomic.Value, onFork func(context.Context, string) (protocol.Assignment, string, error)) func(*websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	done := make(chan error, 1)
	go func() {
		done <- runChild(ctx, a1, "token-1", childOptions{
			readActorUID: func() (string, error) { return currentUID.Load().(string), nil },
			onFork:       onFork,
		})
	}()
	stopped := false
	stop := func(c *websocket.Conn) {
		if stopped {
			return
		}
		stopped = true
		cancel()
		if c != nil {
			_ = c.Close()
		}
		testutil.AwaitErr(t, done, 5*time.Second, "runChild did not stop after cancel")
	}
	t.Cleanup(func() { stop(nil) })
	return stop
}

func TestChildActorForkAndReconcile(t *testing.T) {
	const (
		uid1 = "11111111-1111-4111-8111-111111111111"
		uid2 = "22222222-2222-4222-8222-222222222222"
	)
	appSrv1, appSrv2 := testutil.StatusServer(t, http.StatusOK), testutil.StatusServer(t, http.StatusOK)

	t.Run("reconnect-detects-fork-and-preserves-same-actor-resume", func(t *testing.T) {
		var currentUID atomic.Value
		currentUID.Store(uid1)
		srv, peers := startHelloPeerServer(t)
		a1 := forkTestAssignment(t.TempDir(), "attempt-1", 1, uid1, testutil.WSURL(srv), appSrv1.URL, false, nil, "while :; do sleep 0.1; done")

		var forkCalls atomic.Int32
		stop := startForkChild(t, 10*time.Second, a1, &currentUID, func(_ context.Context, newUID string) (protocol.Assignment, string, error) {
			forkCalls.Add(1)
			a2 := a1
			a2.RuntimeAttemptID, a2.Generation = "attempt-2", 2
			a2.SetNativeActorUID(newUID)
			return a2, "token-2", nil
		})

		p1 := <-peers
		testutil.Checkf(t, p1.attempt == "attempt-1" && p1.token == "Bearer token-1" && p1.uid == uid1 && p1.hello.AttemptID == "attempt-1", "initial connect mismatch: %+v", p1)
		testutil.Must(t, p1.conn.Close())
		p2 := <-peers
		testutil.Checkf(t, forkCalls.Load() == 0 && p2.attempt == "attempt-1" && p2.token == "Bearer token-1" && p2.uid == uid1, "same-actor resume triggered fork: %+v", p2)
		currentUID.Store(uid2)
		testutil.Must(t, p2.conn.Close())
		p3 := <-peers
		testutil.Checkf(t, forkCalls.Load() == 1 && p3.attempt == "attempt-2" && p3.token == "Bearer token-2" && p3.uid == uid2 && p3.hello.AttemptID == "attempt-2" && p3.hello.Generation == 2, "fork reconnect mismatch: %+v", p3)
		stop(p3.conn)
	})

	t.Run("direct-manager-refresh", func(t *testing.T) {
		ws := t.TempDir()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		a1 := forkTestAssignment(ws, "attempt-src", 1, "", "", appSrv1.URL, true, map[string]string{"KABIRO_FORK_ENV": "source-actor"}, "while :; do sleep 0.1; done")
		procs := newProcessManager(t, a1)
		rt := &childRuntime{ctx: ctx, assignment: a1, managers: childManagers{processes: procs}}
		var sweepDone chan struct{}
		testutil.Must(t, rt.applyAssignmentManagers(ctx, a1, &sweepDone))
		defer func() {
			cancel()
			if sweepDone != nil {
				<-sweepDone
			}
			rt.stopManagers(false, true)
		}()

		_, _, oldMgrs := rt.snapshot()
		_, err := oldMgrs.commands.Start(protocol.CommandRequest{ID: "10000000-0000-4000-8000-000000000001", Command: "sleep 30", Cwd: ws})
		testutil.Must(t, err)
		_, err = oldMgrs.terminals.OpenCommand(protocol.CommandRequest{ID: "20000000-0000-4000-8000-000000000001"})
		testutil.Must(t, err)
		reader, writer := io.Pipe()
		defer reader.Close()
		langInput := &blockedLanguageInput{pipe: writer, started: make(chan struct{}), closed: make(chan struct{})}
		oldMgrs.languages.RegisterSession("lang-src", "ws-1", ws, exec.Command("unused"), langInput)

		rt.stopManagers(true, false)
		testutil.Check(t, oldMgrs.commands.ActiveCount() == 0 && *oldMgrs.terminals.Observation().TerminalCount == 0, "stopManagers did not clear active commands/terminals")
		testutil.AwaitSig(t, langInput.closed, time.Second, "stopManagers did not close active language sessions")

		a2 := forkTestAssignment(ws, "attempt-forked", 2, "", "", appSrv2.URL, true, map[string]string{"KABIRO_FORK_ENV": "forked-actor"}, "while :; do sleep 0.1; done")
		procs.Reconfigure(a2)
		testutil.Must(t, rt.applyAssignmentManagers(ctx, a2, &sweepDone))
		got, _, newMgrs := rt.snapshot()
		ch, ok := got.Channel("app")
		testutil.Checkf(t, newMgrs.commands != oldMgrs.commands && newMgrs.terminals != oldMgrs.terminals && newMgrs.languages != oldMgrs.languages && got.RuntimeAttemptID == "attempt-forked" && got.RuntimeEnvironment["KABIRO_FORK_ENV"] == "forked-actor" && ok && ch.Target == appSrv2.URL, "fork manager refresh mismatch: %+v", got)
	})

	t.Run("runChild-fork-end-to-end", func(t *testing.T) {
		ws := t.TempDir()
		var currentUID atomic.Value
		currentUID.Store(uid1)
		procEnvLog := filepath.Join(ws, "proc-env.log")
		srv, peers := startHelloPeerServer(t)
		cmd := "printf '%s\\n' \"$KABIRO_FORK_ENV\" >> " + procEnvLog + "; while :; do sleep 0.1; done"
		a1 := forkTestAssignment(ws, "attempt-1", 1, uid1, testutil.WSURL(srv), appSrv1.URL, true, map[string]string{"KABIRO_FORK_ENV": "source-actor"}, cmd)

		stop := startForkChild(t, 15*time.Second, a1, &currentUID, func(_ context.Context, newUID string) (protocol.Assignment, string, error) {
			return forkTestAssignment(ws, "attempt-2", 2, newUID, testutil.WSURL(srv), appSrv2.URL, true, map[string]string{"KABIRO_FORK_ENV": "forked-actor"}, cmd), "token-2", nil
		})

		const (
			cmdBeforeID = "10000000-0000-4000-8000-000000000011"
			cmdAfterID  = "10000000-0000-4000-8000-000000000012"
			ptyBeforeID = "20000000-0000-4000-8000-000000000011"
			ptyAfterID  = "20000000-0000-4000-8000-000000000012"
		)
		p1 := <-peers
		testutil.Check(t, p1.sendOp(t, "op-cmd-1", "command-start", fmt.Sprintf(`{"id":%q,"command":"sleep 30","cwd":%q}`, cmdBeforeID, ws)).Error == "", "command-start before fork failed")
		testutil.Check(t, p1.sendOp(t, "op-pty-1", "pty-open", fmt.Sprintf(`{"id":%q}`, ptyBeforeID)).Error == "", "pty-open before fork failed")

		currentUID.Store(uid2)
		testutil.Must(t, p1.conn.Close())
		p2 := <-peers
		appCh, hasApp := (protocol.Assignment{Channels: p2.hello.Channels}).Channel("app")
		testutil.Checkf(t, p2.hello.AttemptID == "attempt-2" && p2.hello.Generation == 2 && p2.hello.TerminalCount != nil && *p2.hello.TerminalCount == 0 && p2.hello.CommandCount != nil && *p2.hello.CommandCount == 0 && hasApp && appCh.Target == appSrv2.URL, "forked hello mismatch: %+v", p2.hello)
		testutil.Check(t, p2.sendOp(t, "op-old-read", "command-read", fmt.Sprintf(`{"id":%q}`, cmdBeforeID)).Error != "", "forked commands manager retained pre-fork command history")

		testutil.Check(t, p2.sendOp(t, "op-cmd-2", "command-start", fmt.Sprintf(`{"id":%q,"command":"printf '%%s' \"$KABIRO_FORK_ENV\"","cwd":%q}`, cmdAfterID, ws)).Error == "", "command-start after fork failed")
		cmdView := waitCommandView(t, p2, "command-read", cmdAfterID, func(v protocol.CommandView) bool { return v.State == "exited" }, "timed out waiting for forked command to exit")
		testutil.Checkf(t, string(cmdView.Stdout) == "forked-actor", "forked command saw wrong env: %q", string(cmdView.Stdout))

		testutil.Check(t, p2.sendOp(t, "op-pty-2", "pty-open", fmt.Sprintf(`{"id":%q}`, ptyAfterID)).Error == "", "pty-open after fork failed")
		inputPayload, _ := json.Marshal(terminal.CommandInput{ID: ptyAfterID, Input: []byte("printf 'PTY=%s\\n' \"$KABIRO_FORK_ENV\"\n")})
		testutil.Check(t, p2.sendOp(t, "op-pty-in", "pty-input", string(inputPayload)).Error == "", "pty-input after fork failed")
		waitCommandView(t, p2, "pty-read", ptyAfterID, func(v protocol.CommandView) bool { return strings.Contains(string(v.Stdout), "PTY=forked-actor") }, "forked PTY did not observe forked env")

		waitFileContains(t, procEnvLog, "forked-actor\n")
		stop(p2.conn)
	})
}

func TestAutoStartFalseChannelSkippedOnReadinessAndStartedOnIncomingHTTP(t *testing.T) {
	dir := t.TempDir()
	marker, falseVal := filepath.Join(dir, "lazy-ready"), false
	primary := testutil.StatusServer(t, http.StatusOK)
	lazy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := os.Stat(marker); err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		fmt.Fprint(w, "lazy-app-ready")
	}))
	defer lazy.Close()

	a := testutil.ValidAssignment()
	a.WorkspaceFolder = dir
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: primary.URL, HealthPath: "/health"}, {Name: "app-lazy", Kind: "app", Target: lazy.URL, HealthPath: "/health"}}
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "sleep 30"}}, {Name: "app-lazy", Command: []string{"sh", "-c", "sleep 0.05; touch " + marker + "; exec sleep 30"}, AutoStart: &falseVal}}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	mgr := newProcessManager(t, a)
	testutil.Must(t, mgr.StartAll())
	testutil.Must(t, waitForChannels(ctx, a, mgr))
	lazyState, _, _ := mgr.State("app-lazy")
	testutil.Check(t, lazyState == "stopped", "lazy process started before incoming HTTP request")

	control, msgs := startMessageCollector(t, 32)
	rt := &childRuntime{ctx: ctx, assignment: a, managers: childManagers{processes: mgr}, control: newTestControl(t, control), httpClient: lazy.Client()}
	var wg sync.WaitGroup
	for _, id := range []string{"lazy-1", "lazy-2"} {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			rt.handleHTTPRequest(ctx, protocol.Message{Type: "http-request", StreamID: id, Channel: "app-lazy", Method: http.MethodGet, Path: "/page"})
		}(id)
	}
	wg.Wait()
	seen, statuses := map[string]string{}, map[string]int{}
	for doneCount := 0; doneCount < 2; {
		msg := testutil.WaitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "lazy-1" || m.StreamID == "lazy-2" })
		switch msg.Type {
		case "http-response":
			statuses[msg.StreamID] = msg.Status
		case "stream-data":
			b, decErr := base64.StdEncoding.DecodeString(msg.Data)
			testutil.Must(t, decErr)
			seen[msg.StreamID] += string(b)
		case "stream-end":
			testutil.Checkf(t, statuses[msg.StreamID] == http.StatusOK && seen[msg.StreamID] == "lazy-app-ready", "lazy stream %s mismatch", msg.StreamID)
			doneCount++
		case "stream-error":
			t.Fatalf("lazy stream %s error: %s", msg.StreamID, msg.Error)
		}
	}
	lazyState, _, _ = mgr.State("app-lazy")
	testutil.Check(t, lazyState == "running", "lazy process was not running after HTTP request")
}
