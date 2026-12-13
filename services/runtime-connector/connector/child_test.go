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
)

func b64(s string) string      { return base64.StdEncoding.EncodeToString([]byte(s)) }
func b64Bytes(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func statusServer(t *testing.T, status int) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
	t.Cleanup(srv.Close)
	return srv
}

func waitUntil(t testing.TB, timeout, interval time.Duration, cond func() bool, msg string) {
	t.Helper()
	for deadline := time.Now().Add(timeout); ; time.Sleep(interval) {
		if cond() {
			return
		}
		check(t, !time.Now().After(deadline), msg)
	}
}

func waitFileContains(t testing.TB, path, want string) {
	t.Helper()
	waitUntil(t, 5*time.Second, 15*time.Millisecond, func() bool {
		b, err := os.ReadFile(path)
		return err == nil && strings.Contains(string(b), want)
	}, "timed out waiting for "+want)
}

func startMessageCollector(t *testing.T, buf int) (*httptest.Server, chan protocol.Message) {
	t.Helper()
	msgs := make(chan protocol.Message, buf)
	srv := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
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
	ctrl := ctrlpkg.NewConnection(dialRawWS(t, srv))
	t.Cleanup(func() { ctrl.Close() })
	return ctrl
}

// runChildWithControl starts a child against a subprotocol control WS server, validates
// Bearer token + child role + hello framing, executes fn, then cancels and awaits exit.
func runChildWithControl(
	t *testing.T,
	a protocol.Assignment,
	token string,
	wantChannels int,
	timeout time.Duration,
	fn func(conn *websocket.Conn, hello protocol.Message) error,
) {
	t.Helper()
	completed := make(chan error, 1)
	control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			completed <- errors.New("wrong Child authority")
			return
		}
		conn.SetReadDeadline(time.Now().Add(timeout))
		var hello protocol.Message
		if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" || hello.Role != "child" || len(hello.Channels) != wantChannels {
			completed <- fmt.Errorf("unexpected Child hello: %#v %v", hello, err)
			return
		}
		completed <- fn(conn, hello)
	})
	a.ControlURL = wsURL(control)
	ctx, cancel := context.WithCancel(context.Background())
	res := startChild(t, ctx, a, token)
	defer func() { cancel(); awaitErr(t, res, 5*time.Second, "child did not stop with its context") }()
	awaitErr(t, completed, timeout, "child control exchange timed out")
}

type controlPeer struct {
	conn                *websocket.Conn
	attempt, token, uid string
	hello               protocol.Message
	msgs                chan protocol.Message
}

func (p controlPeer) sendOp(t *testing.T, opID, action, data string) protocol.Message {
	t.Helper()
	must(t, p.conn.WriteJSON(protocol.Message{Type: "operation-request", OperationID: opID, Action: action, Data: data}))
	deadline := time.After(5 * time.Second)
	for {
		select {
		case msg, ok := <-p.msgs:
			check(t, ok, "peer closed before operation-response "+opID)
			if msg.Type == "operation-response" && msg.OperationID == opID {
				return msg
			}
		case <-deadline:
			t.Fatalf("timed out waiting for operation-response %s", opID)
		}
	}
}

func startHelloPeerServer(t *testing.T) (*httptest.Server, chan controlPeer) {
	t.Helper()
	peers := make(chan controlPeer, 4)
	up := websocket.Upgrader{Subprotocols: []string{protocol.ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		var hello protocol.Message
		for {
			if err := conn.ReadJSON(&hello); err != nil {
				conn.Close()
				return
			}
			if hello.Type == "hello" {
				break
			}
		}
		msgs := make(chan protocol.Message, 64)
		peers <- controlPeer{
			conn: conn, attempt: r.Header.Get("X-Kabiro-Runtime-Attempt"),
			token: r.Header.Get("Authorization"), uid: r.Header.Get("X-Kabiro-Runtime-Actor-UID"),
			hello: hello, msgs: msgs,
		}
		for {
			var msg protocol.Message
			if err := conn.ReadJSON(&msg); err != nil {
				close(msgs)
				conn.Close()
				return
			}
			select {
			case msgs <- msg:
			default:
			}
		}
	}))
	t.Cleanup(srv.Close)
	return srv, peers
}

func newProcessManager(t *testing.T, a protocol.Assignment) *processes.Manager {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	mgr := processes.NewManager(ctx, a, io.Discard)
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
	a := validAssignment()
	a.WorkspaceFolder = t.TempDir()
	msgs := make(chan protocol.Message, buf)
	mgr := terminal.NewManager(ctx, a, func(m protocol.Message) error { msgs <- m; return nil })
	t.Cleanup(func() { mgr.CloseAll(); cancel() })
	return &termHarness{t: t, mgr: mgr, msgs: msgs}
}

func (h *termHarness) attachReady(stream, path string) {
	h.t.Helper()
	h.mgr.Attach(protocol.Message{StreamID: stream, Path: path})
	waitForMessage(h.t, h.msgs, func(m protocol.Message) bool { return m.Type == "websocket-ready" && m.StreamID == stream })
}

func (h *termHarness) write(stream, cmd string) {
	h.t.Helper()
	handled, err := h.mgr.Write(protocol.Message{StreamID: stream, MessageType: websocket.BinaryMessage, Data: b64(cmd)})
	checkf(h.t, err == nil && handled, "write terminal: handled=%v err=%v", handled, err)
}

func (h *termHarness) waitOutput(stream, sub string) {
	h.t.Helper()
	waitForMessage(h.t, h.msgs, func(m protocol.Message) bool {
		c, _ := base64.StdEncoding.DecodeString(m.Data)
		return m.StreamID == stream && strings.Contains(string(c), sub)
	})
}

func readHTTPStream(conn *websocket.Conn, streamID string) (status int, headers map[string]string, body string, err error) {
	var buf strings.Builder
	for {
		var msg protocol.Message
		if err = conn.ReadJSON(&msg); err != nil {
			return 0, nil, "", err
		}
		if msg.StreamID != streamID {
			continue
		}
		switch msg.Type {
		case "http-response":
			status, headers = msg.Status, msg.Headers
		case "stream-data":
			b, decErr := base64.StdEncoding.DecodeString(msg.Data)
			if decErr != nil {
				return 0, nil, "", decErr
			}
			buf.Write(b)
		case "stream-end":
			return status, headers, buf.String(), nil
		case "stream-error":
			return status, headers, buf.String(), errors.New(msg.Error)
		default:
			return 0, nil, "", fmt.Errorf("unexpected message: %#v", msg)
		}
	}
}

func readinessResponse(r *http.Request, status int) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("private health body")), Header: make(http.Header), Request: r}
}

func TestManagedAppProcesses(t *testing.T) {
	t.Run("graceful-stop", func(t *testing.T) {
		dir := t.TempDir()
		a := validAssignment()
		a.WorkspaceFolder = dir
		a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "trap 'touch terminated; exit 0' TERM INT; touch ready; while :; do sleep 0.1; done"}}}
		mgr := newProcessManager(t, a)
		must(t, mgr.Start("app"))
		waitUntil(t, 3*time.Second, 10*time.Millisecond, func() bool {
			_, err := os.Stat(filepath.Join(dir, "ready"))
			return err == nil
		}, "process never became ready")
		must(t, mgr.Stop("app"))
		_, err := os.Stat(filepath.Join(dir, "terminated"))
		must(t, err)
	})

	t.Run("real-exit-code", func(t *testing.T) {
		a := validAssignment()
		a.WorkspaceFolder = t.TempDir()
		a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "exit 7"}}}
		mgr := newProcessManager(t, a)
		must(t, mgr.Start("app"))
		_, _, done := mgr.State("app")
		awaitSig(t, done, 5*time.Second, "timed out waiting for managed App exit")
		state, code, _ := mgr.State("app")
		checkf(t, state == "failed" && code != nil && *code == 7, "expected failed exit 7, got state=%q exit=%v", state, code)
	})

	for _, failing := range []string{"app", "agent"} {
		t.Run("failed-command-does-not-block/"+failing, func(t *testing.T) {
			a := validAssignment()
			a.WorkspaceFolder = t.TempDir()
			if failing == "agent" {
				a.Channels = []protocol.Channel{{Name: "ide", Kind: "ide"}}
			}
			a.Processes = []protocol.Process{{Name: failing, Command: []string{"/kabiro-missing-command"}}, {Name: "ide", Command: []string{"sh", "-c", "sleep 30"}}}
			mgr := newProcessManager(t, a)
			must(t, mgr.StartAll())
			ideState, _, _ := mgr.State("ide")
			otherState, _, _ := mgr.State(failing)
			check(t, ideState == "running" && otherState == "failed", "independent process states were not retained")
		})
	}
}

func TestWaitForChannelsReadiness(t *testing.T) {
	ide := statusServer(t, http.StatusOK)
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
			a := validAssignment()
			a.Channels = tc.channels
			if tc.validate {
				must(t, a.Validate())
			}
			ctx, cancel := context.WithTimeout(context.Background(), tc.timeout)
			defer cancel()
			err := waitForChannels(ctx, a, nil)
			checkf(t, (err != nil) == tc.wantErr, "waitForChannels err=%v wantErr=%v", err, tc.wantErr)
		})
	}

	t.Run("timeout-keeps-status-not-body", func(t *testing.T) {
		app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
			io.WriteString(w, "owned-private-health-body")
		}))
		defer app.Close()
		a := validAssignment()
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}}
		a.Processes = []protocol.Process{{Name: "app"}}
		a.RuntimeEnvironment = map[string]string{"APP_SECRET": "owned-startup-private-value"}
		mgr := processes.NewManager(context.Background(), a, io.Discard)
		must(t, mgr.WriteOutput("app", []byte("Error: missing Content configuration; APP_SECRET=owned-startup-private-value\n")))
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		err := waitForChannels(ctx, a, mgr)
		checkf(t, errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), "HTTP 503") && strings.Contains(err.Error(), "missing Content configuration") && !strings.Contains(err.Error(), "owned-startup-private-value") && !strings.Contains(err.Error(), "owned-private-health-body") && !strings.Contains(err.Error(), app.URL), "readiness privacy/status mismatch: %v", err)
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
		{
			name: "retries-every-100ms", channels: singleApp,
			probe: func(started time.Time, r *http.Request) (*http.Response, error) {
				if time.Since(started) < 50*time.Millisecond {
					return nil, errors.New("connection refused")
				}
				return readinessResponse(r, http.StatusOK), nil
			},
			verify: func(t *testing.T, elapsed time.Duration, attempts int, err error) {
				must(t, err)
				checkf(t, elapsed == 100*time.Millisecond && attempts == 2, "elapsed=%v attempts=%d", elapsed, attempts)
			},
		},
		{
			name: "fast-connection-refusals", channels: singleApp,
			probe: func(started time.Time, r *http.Request) (*http.Response, error) {
				if time.Since(started) < 45*time.Second {
					return nil, errors.New("connection refused")
				}
				return readinessResponse(r, http.StatusOK), nil
			},
			verify: func(t *testing.T, elapsed time.Duration, attempts int, err error) {
				must(t, err)
				checkf(t, elapsed == 45*time.Second && attempts > 120, "elapsed=%v attempts=%d", elapsed, attempts)
			},
		},
		{
			name: "shared-bounded-window",
			channels: []protocol.Channel{
				{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"},
				{Name: "forms", Kind: "app", Target: "http://forms.invalid", HealthPath: "/ready"},
			},
			probe: func(started time.Time, r *http.Request) (*http.Response, error) {
				if r.URL.Host == "app.invalid" && time.Since(started) >= 400*time.Second {
					return readinessResponse(r, http.StatusOK), nil
				}
				return readinessResponse(r, http.StatusServiceUnavailable), nil
			},
			verify: func(t *testing.T, elapsed time.Duration, _ int, err error) {
				checkf(t, errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), `channel "forms"`) && strings.Contains(err.Error(), "HTTP 503") && elapsed == 420*time.Second && !strings.Contains(err.Error(), "private health body") && !strings.Contains(err.Error(), ".invalid"), "elapsed=%v err=%v", elapsed, err)
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				started, attempts := time.Now(), 0
				a := validAssignment()
				a.Channels = tc.channels
				client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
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
	a := validAssignment()
	a.Processes = []protocol.Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "owned-generation-password"}}}
	for _, kind := range []string{"agent", "app", "ide"} {
		t.Run(kind, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:4096/api/info", nil)
			req.Header.Set("Authorization", "Bearer browser-input")
			authorizeAgentRequest(req, protocol.Channel{Name: "agent", Kind: kind}, a)
			if kind == "agent" {
				u, p, ok := req.BasicAuth()
				check(t, ok && u == "opencode" && p == "owned-generation-password", "declared Agent missing credential")
			} else {
				check(t, req.Header.Get("Authorization") == "Bearer browser-input", "Agent credential escaped")
			}
		})
	}
}

func TestDevelopmentChildEarlyChannels(t *testing.T) {
	t.Run("serves-agent-while-preview-unhealthy", func(t *testing.T) {
		checkout := t.TempDir()
		ws := filepath.Join(checkout, "services", "api")
		must(t, os.MkdirAll(ws, 0700))
		preview := statusServer(t, http.StatusServiceUnavailable)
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

		a := validAssignment()
		a.WorkspaceFolder, a.CheckoutFolder = ws, checkout
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: preview.URL, HealthPath: "/"}, {Name: "agent", Kind: "agent", Target: agent.URL, HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
		a.Processes = []protocol.Process{{Name: "agent", Command: []string{"sh", "-c", "exec sleep 30"}, Env: map[string]string{"OPENCODE_PASSWORD": "owned-agent-readiness-password"}}}

		runChildWithControl(t, a, "owned-agent-before-preview", 3, 4*time.Second, func(conn *websocket.Conn, _ protocol.Message) error {
			if err := conn.WriteJSON(protocol.Message{Type: "operation-request", OperationID: "observed-context", Action: "file-context", Data: "{}"}); err != nil {
				return err
			}
			for {
				var msg protocol.Message
				if err := conn.ReadJSON(&msg); err != nil {
					return err
				}
				if msg.OperationID != "observed-context" {
					continue
				}
				var obs struct {
					WorkspaceFolder, CheckoutFolder string
					UserID                          int
				}
				if msg.Type != "operation-response" || msg.Action != "file-context" || msg.Error != "" || json.Unmarshal([]byte(msg.Data), &obs) != nil || obs.WorkspaceFolder != ws || obs.CheckoutFolder != checkout || obs.UserID != os.Geteuid() {
					return fmt.Errorf("Child context mismatch: %#v", msg)
				}
				break
			}
			if err := conn.WriteJSON(protocol.Message{Type: "http-request", StreamID: "agent-info", Channel: "agent", Method: http.MethodGet, Path: "/api/info"}); err != nil {
				return err
			}
			status, _, body, err := readHTTPStream(conn, "agent-info")
			if err != nil || status != http.StatusOK || body != `{"version":"2.3.2"}` {
				return fmt.Errorf("Agent response failed: status=%d body=%q err=%v", status, body, err)
			}
			return nil
		})
	})

	t.Run("accepts-terminal-before-agent-ready", func(t *testing.T) {
		t.Setenv("SHELL", "/bin/sh")
		a := validAssignment()
		a.WorkspaceFolder = t.TempDir()
		a.Channels = []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
		a.Processes = []protocol.Process{{Name: "agent", Command: []string{"/kabiro-missing-command"}}}

		runChildWithControl(t, a, "owned-terminal-token", 2, 5*time.Second, func(conn *websocket.Conn, hello protocol.Message) error {
			if hello.Generation != 1 {
				return fmt.Errorf("unexpected generation: %d", hello.Generation)
			}
			if err := conn.WriteJSON(protocol.Message{Type: "websocket-open", Channel: "terminal", StreamID: "owned-pty", Path: "/owned-terminal"}); err != nil {
				return err
			}
			var out strings.Builder
			for {
				var msg protocol.Message
				if err := conn.ReadJSON(&msg); err != nil {
					return err
				}
				if msg.StreamID != "owned-pty" {
					continue
				}
				switch msg.Type {
				case "websocket-ready":
					if err := conn.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "owned-pty", MessageType: websocket.BinaryMessage, Data: b64("printf 'child-pty-%s\\n' ready\n")}); err != nil {
						return err
					}
				case "websocket-message":
					b, err := base64.StdEncoding.DecodeString(msg.Data)
					if err != nil {
						return err
					}
					out.Write(b)
					if strings.Contains(out.String(), "child-pty-ready") {
						return nil
					}
				case "stream-error":
					return fmt.Errorf("Terminal failed: %s", msg.Error)
				}
			}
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

		a := validAssignment()
		a.WorkspaceFolder = t.TempDir()
		a.Channels[0].Target = app.URL
		runChildWithControl(t, a, "short-lived-token", 1, 10*time.Second, func(conn *websocket.Conn, _ protocol.Message) error {
			if err := conn.WriteJSON(protocol.Message{Type: "http-request", StreamID: "http-1", Channel: "app", Method: http.MethodGet, Path: "/content"}); err != nil {
				return err
			}
			if status, hdrs, body, err := readHTTPStream(conn, "http-1"); err != nil || status != http.StatusOK || hdrs["Content-Type"] != "text/plain" || body != "connector-http" {
				return fmt.Errorf("unexpected HTTP: status=%d hdrs=%v body=%q err=%v", status, hdrs, body, err)
			}
			if err := conn.WriteJSON(protocol.Message{
				Type: "websocket-open", StreamID: "ws-1", Channel: "app", Path: "/socket", Protocol: "vite-hmr",
				Headers: map[string]string{
					"cookie": "starter.session_token=owned-app", "x-forwarded-prefix": "/runtime/owned/app",
					"x-forwarded-host": "owned-app.runtime.localhost:58310", "x-forwarded-proto": "http",
					"origin": "http://owned-app.runtime.localhost:58310", "authorization": "Bearer must-not-forward",
					"sec-websocket-extensions": "permessage-deflate; client_max_window_bits",
				},
			}); err != nil {
				return err
			}
			var ready, echoed protocol.Message
			if err := conn.ReadJSON(&ready); err != nil || ready.Type != "websocket-ready" || ready.StreamID != "ws-1" || ready.Protocol != "vite-hmr" {
				return fmt.Errorf("unexpected WebSocket ready: %#v %v", ready, err)
			}
			if err := conn.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "ws-1", MessageType: websocket.TextMessage, Data: b64("ping")}); err != nil {
				return err
			}
			if err := conn.ReadJSON(&echoed); err != nil {
				return err
			}
			if b, err := base64.StdEncoding.DecodeString(echoed.Data); err != nil || echoed.Type != "websocket-message" || echoed.StreamID != "ws-1" || string(b) != "connector-ping" {
				return fmt.Errorf("unexpected WebSocket echo: %#v %v", echoed, err)
			}
			if err := conn.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "ws-1"}); err != nil {
				return err
			}
			if err := conn.WriteJSON(protocol.Message{Type: "http-request", StreamID: "http-progressive", Channel: "app", Method: http.MethodGet, Path: "/progressive"}); err != nil {
				return err
			}
			for {
				var msg protocol.Message
				if err := conn.ReadJSON(&msg); err != nil {
					return err
				}
				if msg.StreamID != "http-progressive" {
					continue
				}
				if msg.Type == "stream-data" {
					if data, _ := base64.StdEncoding.DecodeString(msg.Data); string(data) != "data: first\n\n" {
						return fmt.Errorf("unexpected progressive chunk: %s", data)
					}
					if err := conn.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "http-progressive"}); err != nil {
						return err
					}
					break
				}
				if msg.Type != "http-response" {
					return fmt.Errorf("unexpected progressive response: %s", msg.Type)
				}
			}
			select {
			case <-canceled:
				return nil
			case <-time.After(3 * time.Second):
				return errors.New("Kabiro cancellation did not reach upstream HTTP")
			}
		})
	})
}

func TestTerminalSessions(t *testing.T) {
	t.Run("survives-browser-detach", func(t *testing.T) {
		h := newTermHarness(t, 32)
		h.mgr.Attach(protocol.Message{StreamID: "stream-1", Path: "/terminal-a"})
		first := h.mgr.Observation()
		check(t, first.TerminalCount != nil && *first.TerminalCount == 1 && first.TerminalRevision != nil, "created PTY has no observation")
		waitForMessage(t, h.msgs, func(m protocol.Message) bool { return m.Type == "websocket-ready" && m.StreamID == "stream-1" })
		h.write("stream-1", "export KABIRO_REATTACH_PROOF=original; printf 'terminal-replay-%s\\n' ok\n")
		h.waitOutput("stream-1", "terminal-replay-ok")
		check(t, h.mgr.Detach("stream-1"), "expected terminal stream to detach")
		d := h.mgr.Observation()
		check(t, d.TerminalCount != nil && *d.TerminalCount == 1, "detach reported idle PTY")
		h.attachReady("stream-2", "/terminal-a")
		h.waitOutput("stream-2", "terminal-replay-ok")
		h.write("stream-2", "printf 'after-reattach=%s\\n' \"$KABIRO_REATTACH_PROOF\"\n")
		h.waitOutput("stream-2", "after-reattach=original")
		must(t, h.mgr.Close("terminal-a"))
		check(t, h.mgr.SessionCount() == 0, "expected terminal session to close")
		closed := h.mgr.Observation()
		check(t, closed.TerminalCount != nil && *closed.TerminalCount == 0 && closed.TerminalRevision != nil && *closed.TerminalRevision > *first.TerminalRevision, "PTY close did not advance observation")
		h.attachReady("stream-3", "/terminal-b")
		h.mgr.CloseAll()
		check(t, h.mgr.SessionCount() == 0, "expected workspace stop to close every terminal")
	})

	t.Run("limit-rejects-ninth-and-close-frees-capacity", func(t *testing.T) {
		t.Setenv("SHELL", "/bin/sh")
		h := newTermHarness(t, 256)
		for i := range 8 {
			h.attachReady(fmt.Sprintf("limit-stream-%d", i), fmt.Sprintf("/limit-terminal-%d", i))
		}
		h.mgr.Attach(protocol.Message{StreamID: "ninth", Path: "/ninth"})
		waitForMessage(t, h.msgs, func(m protocol.Message) bool { return m.Type == "stream-error" && m.StreamID == "ninth" && m.Error == "terminal session limit reached" })
		check(t, !h.mgr.HasSession("ninth") && h.mgr.SessionCount() == 8, "terminal limit created extra work")
		must(t, h.mgr.Close("limit-terminal-0"))
		h.attachReady("replacement", "/replacement")
	})
}

var wsAppAuthHeaders = map[string]string{
	"Authorization": "Bearer kabiro-must-not-forward", "aUtHoRiZaTiOn": "Bearer alternate-must-not-forward",
	"Proxy-Authorization": "Bearer parent-must-not-forward", "Proxy-Connection": "keep-alive",
	"X-Kabiro-Parent-Token": "parent-only-capability", "X-Kabiro-Connector-Role": "parent",
	"ATE-Target-Actor": "foreign/actor", "Host": "foreign.test", "cookie": "app_session=owned",
	"X-App": "ordinary", "origin": "http://app.kabiro.invalid",
}

func TestChildWebSocketAppAuthorization(t *testing.T) {
	for _, tc := range []struct {
		name, channel, kind, auth string
		undeclared, invalid       bool
	}{
		{"isolated-app", "app", "app", "Bearer isolated-app", false, false},
		{"additional-app", "app-forms", "app", "Bearer isolated-app", false, false},
		{"generic-authorization-stays-stripped", "app", "app", "", false, false},
		{"byte-limit", "app", "app", "Bearer " + strings.Repeat("x", protocol.MaxAppAuthorizationBytes-7), false, false},
		{"multibyte-limit", "app", "app", "Basic " + strings.Repeat("é", (protocol.MaxAppAuthorizationBytes-6)/2), false, false},
		{"oversized", "app", "app", strings.Repeat("x", protocol.MaxAppAuthorizationBytes+1), false, true},
		{"multibyte-oversized", "app", "app", "Basic " + strings.Repeat("é", protocol.MaxAppAuthorizationBytes/2), false, true},
		{"CR", "app", "app", "Bearer isolated-app\rX-Injected: owned", false, true},
		{"LF", "app", "app", "Bearer isolated-app\nX-Injected: owned", false, true},
		{"NUL", "app", "app", "Bearer isolated-app\x00", false, true},
		{"tab", "app", "app", "Bearer isolated\tapp", false, true},
		{"DEL", "app", "app", "Bearer isolated-app\x7f", false, true},
		{"non-byte", "app", "app", "Bearer isolated-app\u0100", false, true},
		{"agent", "agent", "agent", "Bearer isolated-app", false, true},
		{"ide", "ide", "ide", "Bearer isolated-app", false, true},
		{"verification", "verification", "verification", "Bearer isolated-app", false, true},
		{"app-name-is-not-app-kind", "app", "agent", "Bearer isolated-app", false, true},
		{"undeclared", "app", "app", "Bearer isolated-app", true, true},
		{"terminal", "terminal", "ide", "Bearer isolated-app", false, true},
		{"terminal-cannot-alias-app", "terminal", "app", "Bearer isolated-app", false, true},
		{"language", "language", "ide", "Bearer isolated-app", false, true},
		{"language-cannot-alias-app", "language", "app", "Bearer isolated-app", false, true},
	} {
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
			accepted := make(chan *websocket.Conn, 1)
			control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
				if r.Header.Get("Authorization") == "Bearer child-control-only" {
					accepted <- conn
					<-ctx.Done()
				}
			})
			child, resp, err := (&websocket.Dialer{Subprotocols: []string{protocol.ConnectorProtocol}}).DialContext(ctx, wsURL(control), http.Header{"Authorization": {"Bearer child-control-only"}})
			if resp != nil {
				resp.Body.Close()
			}
			must(t, err)
			remote := <-accepted
			_ = remote.SetReadDeadline(time.Now().Add(4 * time.Second))
			defer remote.Close()
			a := protocol.Assignment{WorkspaceFolder: t.TempDir(), Channels: []protocol.Channel{{Name: tc.channel, Kind: tc.kind, Target: app.URL}}, Processes: []protocol.Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "agent-only-password"}}}}
			if tc.undeclared {
				a.Channels[0].Name = "another-app"
			}
			rt := &childRuntime{assignment: a, streams: make(map[string]*wsStream), control: ctrlpkg.NewConnection(child)}
			rt.terminals = terminal.NewManager(ctx, a, rt.send)
			finished := make(chan error, 1)
			go func() { finished <- rt.readLoop(ctx, rt.control) }()
			t.Cleanup(func() {
				cancel()
				rt.closeStream("owned-auth")
				rt.terminals.CloseAll()
				rt.control.Close()
				select {
				case <-finished:
				case <-time.After(2 * time.Second):
					t.Error("Child control loop did not stop")
				}
				<-rt.control.ReaderDone()
			})
			must(t, remote.WriteJSON(protocol.Message{
				Type: "websocket-open", StreamID: "owned-auth", Channel: tc.channel, Path: "/hmr?q=original",
				Protocol: "owned-hmr", AppAuthorization: tc.auth, Headers: wsAppAuthHeaders,
			}))
			var first protocol.Message
			must(t, remote.ReadJSON(&first))
			if tc.invalid {
				check(t, first.Type == "stream-error" && first.StreamID == "owned-auth" && first.Error == "invalid App authorization" && upstreamConns.Load() == 0 && rt.terminals.SessionCount() == 0, "invalid App authorization was not rejected cleanly")
				return
			}
			check(t, first.Type == "websocket-ready" && first.StreamID == "owned-auth" && first.Protocol == "owned-hmr", "declared App WebSocket was not confirmed")
			req := <-observed
			wantAuth := 0
			if tc.auth != "" {
				wantAuth = 1
			}
			check(t, req.URL.RequestURI() == "/hmr?q=original" && req.Host == strings.TrimPrefix(app.URL, "http://") && req.Header.Get("Authorization") == tc.auth && len(req.Header.Values("Authorization")) == wantAuth && req.Header.Get("Cookie") == "app_session=owned" && req.Header.Get("X-App") == "ordinary", "Child changed App headers")
			for _, name := range []string{"Proxy-Authorization", "Proxy-Connection", "X-Kabiro-Parent-Token", "X-Kabiro-Connector-Role", "ATE-Target-Actor"} {
				check(t, req.Header.Get(name) == "", "foreign capability header reached App", name)
			}
			for _, frame := range []struct {
				kind int
				data []byte
			}{{websocket.TextMessage, []byte("owned text")}, {websocket.BinaryMessage, []byte{0, 255, 7}}} {
				enc := b64Bytes(frame.data)
				must(t, remote.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "owned-auth", MessageType: frame.kind, Data: enc}))
				var echoed protocol.Message
				must(t, remote.ReadJSON(&echoed))
				check(t, echoed.Type == "websocket-message" && echoed.MessageType == frame.kind && echoed.Data == enc, "App WebSocket changed frame")
			}
			must(t, remote.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "owned-auth"}))
			awaitSig(t, appDone, 4*time.Second, "authenticated App WebSocket did not close")
			check(t, upstreamConns.Load() == 1, "App handshake was replayed")
		})
	}
}

func TestChildWebSocketWriteOverflowClosesStalledStreamWithoutBlocking(t *testing.T) {
	serverClosed := make(chan struct{})
	up := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
		defer close(serverClosed)
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	stream := newWSStream(dialRawWS(t, up))
	rt := &childRuntime{streams: map[string]*wsStream{"stalled": stream}, terminals: terminal.NewManager(context.Background(), validAssignment(), func(protocol.Message) error { return nil })}
	defer rt.terminals.CloseAll()
	msg := protocol.Message{StreamID: "stalled", MessageType: websocket.TextMessage, Data: b64("frame")}
	for range childWSWriteQueueSize {
		rt.writeWebSocket(msg)
	}
	done := make(chan struct{})
	go func() { defer close(done); rt.writeWebSocket(msg) }()
	awaitSig(t, done, time.Second, "writeWebSocket blocked on full queue")
	rt.streamLock.Lock()
	_, reg := rt.streams["stalled"]
	rt.streamLock.Unlock()
	check(t, !reg, "overflowed WebSocket stream remained registered")
	awaitSig(t, stream.done, time.Millisecond, "overflowed WebSocket stream was not closed")
	awaitSig(t, serverClosed, 2*time.Second, "overflowed WebSocket connection did not close cleanly")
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
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				io.CopyN(w, &repeatedByteReader{}, int64(payloadSize))
			}))
			defer app.Close()
			res := make(chan error, 1)
			control := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
				_, _, body, err := readHTTPStream(conn, "owned")
				if tc.streaming {
					if err != nil || len(body) != payloadSize {
						res <- fmt.Errorf("native stream truncated after %d bytes: %v", len(body), err)
						return
					}
				} else if err == nil || len(body) > protocol.MaxResponseBytes {
					res <- fmt.Errorf("finite response lost its bound: %d bytes, err=%v", len(body), err)
					return
				}
				res <- nil
			})
			rt := childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "owned", Kind: tc.kind, Target: app.URL}}}, control: newTestControl(t, control), httpClient: app.Client()}
			rt.handleHTTPRequest(context.Background(), protocol.Message{StreamID: "owned", Channel: "owned", Method: tc.method, Path: tc.path})
			awaitErr(t, res, 5*time.Second, "stream did not settle")
		})
	}
}

func TestRunChildLifecycleAndNilSafety(t *testing.T) {
	t.Run("reconnect-abort-with-nil-control", func(t *testing.T) {
		helloSeen := make(chan struct{}, 1)
		srv := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
			var hello protocol.Message
			_ = conn.ReadJSON(&hello)
			select {
			case helloSeen <- struct{}{}:
			default:
			}
		})
		a := validAssignment()
		a.WorkspaceFolder, a.ControlURL, a.Channels = t.TempDir(), wsURL(srv), []protocol.Channel{{Name: "ide", Kind: "ide"}}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := startChild(t, ctx, a, "owned-reconnect-abort-token")
		awaitSig(t, helloSeen, 5*time.Second, "Child did not complete initial connect")
		srv.Close()
		time.Sleep(350 * time.Millisecond)
		cancel()
		awaitErr(t, done, 5*time.Second, "RunChild did not exit after reconnect abort")
	})

	t.Run("close-resources-with-nil-managers", func(t *testing.T) {
		rt := &childRuntime{streams: make(map[string]*wsStream)}
		rt.closeResources()
		rt.disconnectStreams()
		rt.writeWebSocket(protocol.Message{StreamID: "s1", Data: ""})
		rt.openWebSocket(context.Background(), protocol.Message{StreamID: "s1", Channel: "terminal"})
	})

	t.Run("waits-for-kabiro-before-initial-connection", func(t *testing.T) {
		a := validAssignment()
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
			if conn, err := up.Upgrade(w, r, nil); err == nil {
				defer conn.Close()
				var hello protocol.Message
				if conn.ReadJSON(&hello) == nil {
					observed <- hello
					for {
						if _, _, err := conn.ReadMessage(); err != nil {
							return
						}
					}
				}
			}
		}))
		defer srv.Close()
		a.ControlURL = wsURL(srv)
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		completed := startChild(t, ctx, a, "owned-test-capability")
		select {
		case err := <-completed:
			t.Fatalf("Initial Kabiro downtime killed admitted child: %v", err)
		case hello := <-observed:
			checkf(t, hello.Type == "hello" && hello.Role == "child" && hello.AttemptID == a.RuntimeAttemptID && hello.Generation == a.Generation, "Child changed identity: %#v", hello)
		case <-ctx.Done():
			t.Fatal("Child did not recover initial connection")
		}
		cancel()
		awaitErr(t, completed, time.Second, "Child ignored cancellation")
	})
}

func TestChildHTTPAppAuthorization(t *testing.T) {
	for _, tc := range []struct {
		name, kind, auth string
		invalid          bool
	}{
		{"app", "app", "Bearer browser-app", false},
		{"ordinary-app-authorization-stays-stripped", "app", "", false},
		{"agent-denied", "agent", "Bearer browser-app", true},
		{"source-denied", "source", "Bearer browser-app", true},
		{"ide-denied", "ide", "Bearer browser-app", true},
		{"byte-limit", "app", "Bearer " + strings.Repeat("x", (16<<10)-7), false},
		{"byte-limit-exceeded", "app", "Bearer " + strings.Repeat("x", (16<<10)-6), true},
		{"multibyte-limit", "app", "Basic " + strings.Repeat("é", ((16<<10)-6)/2), false},
		{"multibyte-limit-exceeded", "app", "Basic " + strings.Repeat("é", 8<<10), true},
		{"CRLF", "app", "Bearer browser-app\r\nX-Injected: owned", true},
		{"NUL", "app", "Bearer browser-app\x00", true},
		{"tab", "app", "Bearer browser\tapp", true},
		{"control", "app", "Bearer browser-app\x1f", true},
		{"DEL", "app", "Bearer browser-app\x7f", true},
		{"non-byte", "app", "Bearer browser-app\u0100", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			observed := make(chan http.Header, 1)
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				observed <- r.Header.Clone()
				w.WriteHeader(http.StatusNoContent)
			}))
			defer app.Close()
			control, msgs := startMessageCollector(t, 4)
			rt := childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "app", Kind: tc.kind, Target: app.URL}}}, control: newTestControl(t, control), httpClient: app.Client()}
			wire, err := json.Marshal(map[string]any{
				"type": "http-request", "streamId": "owned", "channel": "app", "method": "GET", "path": "/",
				"headers": map[string]string{"cookie": "app_session=owned", "authorization": "Bearer must-not-forward"}, "appAuthorization": tc.auth,
			})
			must(t, err)
			var msg protocol.Message
			must(t, json.Unmarshal(wire, &msg))
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			rt.handleHTTPRequest(ctx, msg)
			select {
			case resp := <-msgs:
				if tc.invalid {
					check(t, resp.Type == "stream-error" && resp.Error == "invalid App authorization", "invalid App authorization did not fail")
					select {
					case <-observed:
						t.Error("invalid App authorization reached upstream")
					default:
					}
					return
				}
				check(t, resp.Type == "http-response" && resp.Status == http.StatusNoContent, "App authorization response failed")
			case <-ctx.Done():
				t.Fatal("App authorization response did not settle")
			}
			select {
			case h := <-observed:
				check(t, h.Get("Authorization") == tc.auth && h.Get("Cookie") == "app_session=owned", "App auth or Cookie mismatch")
			case <-ctx.Done():
				t.Fatal("App authorization request did not reach target")
			}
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
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reqCookies <- r.Header.Get("Cookie")
				for _, c := range tc.cookies {
					w.Header().Add("Set-Cookie", c)
				}
				w.Header().Set("Content-Type", "text/plain")
				fmt.Fprint(w, "App")
			}))
			defer app.Close()
			control, msgs := startMessageCollector(t, 8)
			rt := childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL}}}, control: newTestControl(t, control), httpClient: app.Client()}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			rt.handleHTTPRequest(ctx, protocol.Message{StreamID: "owned", Channel: "app", Method: http.MethodGet, Path: "/", Cookies: []string{"response_only=must-not-forward"}})
			select {
			case c := <-reqCookies:
				check(t, c == "", "response-only cookies were forwarded")
			default:
				t.Error("App request did not reach target")
			}
			first := waitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "owned" })
			if tc.invalid {
				checkf(t, first.Type == "stream-error" && first.Error == "invalid channel response cookies" && len(first.Cookies) == 0 && len(first.Headers) == 0, "invalid cookies did not fail before headers: %#v", first)
				return
			}
			checkf(t, first.Type == "http-response" && first.Status == http.StatusOK && first.Headers["Content-Type"] == "text/plain" && reflect.DeepEqual(first.Cookies, tc.cookies), "HTTP response lost separate cookies: %#v", first)
			for name := range first.Headers {
				check(t, !strings.EqualFold(name, "Set-Cookie"), "HTTP response duplicated a flattened cookie")
			}
			for {
				m := waitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "owned" })
				check(t, m.Type != "stream-error", "unexpected stream error", m.Error)
				if m.Type == "stream-end" {
					break
				}
			}
		})
	}
}

func TestUncertainAgentMutationAllowsRecoveryReadsAndRejectsFurtherMutations(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var reachedMu sync.Mutex
	var reached []string
	agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reachedMu.Lock()
		reached = append(reached, r.Method+" "+r.URL.Path)
		reachedMu.Unlock()
		switch r.URL.Path {
		case "/api/session/owned/prompt":
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				conn.Close()
			}
		case "/api/session/owned/inbox":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"data":[{"id":"owned"}]}`)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer agent.Close()
	control, msgs := startMessageCollector(t, 16)
	rt := &childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "agent", Kind: "agent", Target: agent.URL}}}, control: newTestControl(t, control), httpClient: agent.Client(), agentRequests: make(chan func(), 16)}
	workerDone := make(chan struct{})
	go func() { defer close(workerDone); rt.forwardAgentRequests(ctx) }()
	defer func() { cancel(); <-workerDone }()
	rt.startHTTPRequest(ctx, protocol.Message{StreamID: "m1", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/prompt"})
	check(t, waitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "m1" }).Type == "stream-error", "expected initial stream-error")
	rt.startHTTPRequest(ctx, protocol.Message{StreamID: "r1", Channel: "agent", Method: http.MethodGet, Path: "/api/session/owned/inbox"})
	gotStatus := 0
	for {
		m := waitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "r1" })
		checkf(t, m.Type != "stream-error", "uncertain mutation blocked recovery read: %s", m.Error)
		if m.Type == "http-response" {
			gotStatus = m.Status
		}
		if m.Type == "stream-end" {
			break
		}
	}
	checkf(t, gotStatus == http.StatusOK, "expected recovery GET 200, got %d", gotStatus)
	rt.startHTTPRequest(ctx, protocol.Message{StreamID: "m2", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"})
	m2 := waitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "m2" })
	checkf(t, m2.Type == "stream-error" && strings.Contains(m2.Error, "uncertain"), "expected uncertain rejection: %+v", m2)
	reachedMu.Lock()
	gotReached := append([]string(nil), reached...)
	reachedMu.Unlock()
	checkf(t, reflect.DeepEqual(gotReached, []string{"POST /api/session/owned/prompt", "GET /api/session/owned/inbox"}), "upstream mismatch: %v", gotReached)
}

func TestFailedAppPublishesStartupOutputAndFailsWithoutWaitingForHealthTimeout(t *testing.T) {
	app := statusServer(t, http.StatusServiceUnavailable)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	observed := make(chan []protocol.Message, 1)
	control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owned-startup-token" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			return
		}
		d, _ := ctx.Deadline()
		conn.SetReadDeadline(d.Add(time.Second))
		var msgs []protocol.Message
		for {
			var msg protocol.Message
			if conn.ReadJSON(&msg) != nil {
				observed <- msgs
				return
			}
			msgs = append(msgs, msg)
			if msg.Type == "status" && msg.Phase == "failed" {
				observed <- msgs
				return
			}
		}
	})
	a := validAssignment()
	ver := uint64(1)
	a.WorkspaceFolder, a.ControlURL, a.EnvironmentVersion = t.TempDir(), wsURL(control), &ver
	a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}}
	a.Processes = []protocol.Process{{Name: "app", Label: "Owned website", Command: []string{"sh", "-c", "printf 'error: missing API_KEY=owned-startup-secret\\n'; exit 7"}}}
	a.RuntimeEnvironment = map[string]string{"API_KEY": "owned-startup-secret"}
	err := RunChild(ctx, a, "owned-startup-token")
	var out strings.Builder
	var failedState, ready bool
	for _, msg := range <-observed {
		ready = ready || msg.Type == "hello"
		if msg.Type == "process-output" && msg.Process == "app" {
			b, decErr := base64.StdEncoding.DecodeString(msg.Data)
			must(t, decErr)
			out.Write(b)
		}
		if msg.Type == "process-state" && msg.Process == "app" && msg.ProcessState == "failed" && msg.ExitCode != nil && *msg.ExitCode == 7 {
			failedState = true
		}
		check(t, !(msg.Type == "status" && strings.Contains(msg.Error, "owned-startup-secret")), "startup failure persisted secret")
	}
	checkf(t, strings.Contains(out.String(), "error: missing API_KEY=") && failedState && !ready, "visibility mismatch: out=%q failed=%v ready=%v", out.String(), failedState, ready)
	checkf(t, ctx.Err() == nil && err != nil && strings.Contains(err.Error(), `process "app"`) && strings.Contains(err.Error(), "7") && strings.Contains(err.Error(), "missing") && !strings.Contains(err.Error(), "owned-startup-secret"), "sanitized cause mismatch: %v", err)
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
					checkf(t, req.Host == wantHost && req.Header.Get("Origin") == origin, "Host=%q Origin=%q want=%q", req.Host, req.Header.Get("Origin"), wantHost)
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
				rt := childRuntime{assignment: protocol.Assignment{Channels: []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}}, httpClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
					requests++
					return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
				})}}
				rt.handleHTTPRequest(context.Background(), protocol.Message{StreamID: "owned", Channel: "app", Method: http.MethodOptions, Path: "/", Headers: headers})
				check(t, requests == 0, "malformed App proxy authority reached upstream")
			})
		}
	})

	t.Run("ssh-rejects-app-auth-and-non-dev", func(t *testing.T) {
		ctx := context.Background()
		sshMgr, err := sshserver.NewManager(ctx, protocol.Assignment{WorkspaceFolder: t.TempDir()}, func(protocol.Message) error { return nil })
		must(t, err)
		defer sshMgr.CloseAll()
		ch := []protocol.Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}
		devRt := childRuntime{assignment: protocol.Assignment{Channels: ch}, ssh: sshMgr}
		devRt.openWebSocket(ctx, protocol.Message{StreamID: "ssh-app-auth", Channel: "ssh", AppAuthorization: "Bearer app-only"})
		check(t, sshMgr.ActiveCount() == 0, "AppAuthorization opened SSH stream")
		prodRt := childRuntime{assignment: protocol.Assignment{Channels: ch}}
		prodRt.openWebSocket(ctx, protocol.Message{StreamID: "ssh-non-dev", Channel: "ssh"})
		check(t, len(prodRt.streams) == 0, "non-development runtime opened SSH stream")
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
	conns := make(chan *websocket.Conn, 1)
	srv := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) { conns <- conn; <-ctx.Done() })
	client := dialRawWS(t, srv)
	peer := <-conns
	reader, writer := io.Pipe()
	defer reader.Close()
	input := &blockedLanguageInput{pipe: writer, started: make(chan struct{}), closed: make(chan struct{})}
	mgr := language.NewManager(ctx, validAssignment(), func(protocol.Message) error { return nil })
	mgr.RegisterSession("owned-language", "workspace-a", "/workspace", exec.Command("unused"), input)
	defer mgr.CloseAll()
	rt := &childRuntime{languages: mgr}
	finished := make(chan error, 1)
	go func() { finished <- rt.readLoop(ctx, ctrlpkg.NewConnection(client)) }()
	defer func() { client.Close(); <-finished }()
	body := `{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"kabiro-workspace://workspace-a/main.ts","languageId":"typescript","version":1,"text":"const n = 1;"}}}`
	must(t, peer.WriteJSON(protocol.Message{Type: "websocket-message", StreamID: "owned-language", MessageType: 1, Data: b64(body)}))
	awaitSig(t, input.started, time.Second, "language write did not reach pipe")
	must(t, peer.WriteJSON(protocol.Message{Type: "stream-close", StreamID: "owned-language"}))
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

func TestPreparationAndRuntimeReload(t *testing.T) {
	t.Run("preparation-hash-skip-rerun-and-failure", func(t *testing.T) {
		home, ws := t.TempDir(), t.TempDir()
		t.Setenv("HOME", home)
		lockFile, runsFile := filepath.Join(ws, "bun.lock"), filepath.Join(ws, "prep-runs")
		must(t, os.WriteFile(lockFile, []byte("lock-v1"), 0644))
		a := validAssignment()
		a.WorkspaceFolder = ws
		prep := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'run\\n' >> " + runsFile}}
		countRuns := func() int { b, err := os.ReadFile(runsFile); must(t, err); return strings.Count(string(b), "run\n") }

		skipped, err := runPreparationIfNeeded(t.Context(), a, prep, "")
		must(t, err)
		check(t, !skipped, "initial preparation unexpectedly skipped")
		saved, err := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
		must(t, err)
		check(t, len(strings.TrimSpace(string(saved))) == 64, "prep hash was not written")

		skipped, err = runPreparationIfNeeded(t.Context(), a, prep, "")
		must(t, err)
		check(t, skipped && countRuns() == 1, "unchanged lockfile did not skip preparation")

		must(t, os.WriteFile(lockFile, []byte("lock-v2"), 0644))
		skipped, err = runPreparationIfNeeded(t.Context(), a, prep, "")
		must(t, err)
		check(t, !skipped && countRuns() == 2, "changed lockfile did not re-run preparation")

		prevHash, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
		_, err = runPreparationIfNeeded(t.Context(), a, &nativeProjectPreparation{Command: []string{"sh", "-c", "exit 1"}}, "")
		check(t, err != nil, "failed preparation succeeded")
		afterFailHash, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
		check(t, string(prevHash) == string(afterFailHash), "failed preparation overwrote saved hash")
	})

	t.Run("reload-skips-or-runs-preparation-and-restarts-app", func(t *testing.T) {
		ws := t.TempDir()
		t.Setenv("HOME", t.TempDir())
		lockFile, prepRuns, appStarts := filepath.Join(ws, "package-lock.json"), filepath.Join(ws, "prep-runs"), filepath.Join(ws, "app-starts")
		must(t, os.WriteFile(lockFile, []byte(`{"v":1}`), 0644))
		appSrv := statusServer(t, http.StatusOK)
		a := validAssignment()
		a.WorkspaceFolder = ws
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: appSrv.URL, HealthPath: "/health"}}
		a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "printf 'v1\\n' >> " + appStarts + "; while :; do sleep 0.1; done"}}}
		prep := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'prep\\n' >> " + prepRuns}}
		skipped, err := runPreparationIfNeeded(t.Context(), a, prep, "")
		must(t, err)
		check(t, !skipped, "initial prep should run")

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		mgr := processes.NewManager(ctx, a, io.Discard)
		defer mgr.StopAll()
		must(t, mgr.StartAll())
		waitFileContains(t, appStarts, "v1\n")

		rt := &childRuntime{ctx: ctx, assignment: a, preparation: prep, processes: mgr}
		res, err := rt.handleRuntimeReload(ctx, reloadOp("reload-1", fmt.Sprintf(`{"processes":[{"name":"app","command":["sh","-c","printf 'v2\\n' >> %s; while :; do sleep 0.1; done"]}]}`, appStarts)))
		must(t, err)
		prepData, _ := os.ReadFile(prepRuns)
		check(t, res["reloaded"] == true && res["preparationSkipped"] == true && strings.Count(string(prepData), "prep\n") == 1, "reload-1 should skip preparation")
		waitFileContains(t, appStarts, "v2\n")

		must(t, os.WriteFile(lockFile, []byte(`{"v":2}`), 0644))
		res, err = rt.handleRuntimeReload(ctx, reloadOp("reload-2", `{}`))
		must(t, err)
		prepData, _ = os.ReadFile(prepRuns)
		check(t, res["reloaded"] == true && res["preparationSkipped"] == false && strings.Count(string(prepData), "prep\n") == 2, "reload-2 should re-run preparation")
	})

	t.Run("reload-sends-hello-and-respects-timeout", func(t *testing.T) {
		check(t, procutil.RuntimeReloadTimeout == 180*time.Second, "unexpected procutil.RuntimeReloadTimeout")
		t.Setenv("HOME", t.TempDir())
		ws := t.TempDir()
		appSrv1, appSrv2 := statusServer(t, http.StatusOK), statusServer(t, http.StatusOK)
		a := validAssignment()
		a.RuntimeAttemptID, a.Generation, a.WorkspaceFolder = "attempt-reload", 3, ws
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: appSrv1.URL, HealthPath: "/health"}}
		a.Processes = []protocol.Process{{Name: "app", Command: []string{"sh", "-c", "while :; do sleep 0.1; done"}}}

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		mgr := processes.NewManager(ctx, a, io.Discard)
		defer mgr.StopAll()
		must(t, mgr.StartAll())

		srv, received := startMessageCollector(t, 32)
		ctrl := newTestControl(t, srv)
		rt := &childRuntime{
			ctx: ctx, assignment: a, processes: mgr,
			terminals: terminal.NewManager(ctx, a, func(protocol.Message) error { return nil }),
			commands:  commands.NewManager(ctx, a, func(protocol.Message) error { return nil }),
		}
		defer rt.closeResources()
		rt.setControl(ctrl)
		mgr.Connect(ctrl)

		rt.handleOperation(reloadOp("reload-hello-1", fmt.Sprintf(
			`{"processes":[{"name":"app","command":["sh","-c","while :; do sleep 0.1; done"]}],"channels":[{"name":"app","kind":"app","target":%q,"healthPath":"/health"}]}`,
			appSrv2.URL,
		)))
		var gotHello, gotResp *protocol.Message
		helloBeforeResp := false
		deadline := time.After(5 * time.Second)
		for gotResp == nil {
			select {
			case msg := <-received:
				switch msg.Type {
				case "hello":
					copied := msg
					gotHello = &copied
					helloBeforeResp = true
				case "operation-response":
					if msg.OperationID == "reload-hello-1" {
						copied := msg
						gotResp = &copied
					}
				}
			case <-deadline:
				t.Fatal("timed out waiting for hello and operation-response after runtime-reload")
			}
		}
		checkf(t, gotResp.Error == "", "runtime-reload failed: %s", gotResp.Error)
		check(t, gotHello != nil && helloBeforeResp, "refreshed hello frame missing or after operation-response")
		checkf(t, gotHello.Role == "child" && gotHello.AttemptID == "attempt-reload" && gotHello.Generation == 3, "unexpected hello identity: %+v", gotHello)
		checkf(t, len(gotHello.Channels) == 1 && gotHello.Channels[0].Target == appSrv2.URL, "hello did not carry updated channels: %+v", gotHello.Channels)

		rt.preparation = &nativeProjectPreparation{Command: []string{"sh", "-c", "sleep 30"}}
		shortCtx, shortCancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer shortCancel()
		start := time.Now()
		_, err := rt.handleRuntimeReload(shortCtx, reloadOp("reload-timeout", `{}`))
		check(t, err != nil, "timed-out runtime-reload unexpectedly succeeded")
		checkf(t, time.Since(start) < 2*time.Second, "runtime-reload did not abort promptly on deadline: %v", time.Since(start))
	})
}

func forkTestAssignment(ws, attempt string, gen uint64, uid, controlURL, appURL string, includeIDE bool, env map[string]string, cmd string) protocol.Assignment {
	a := validAssignment()
	a.RuntimeAttemptID, a.Generation = attempt, gen
	a.WorkspaceFolder, a.ControlURL = ws, controlURL
	a.RuntimeEnvironment = env
	if includeIDE {
		a.Channels = []protocol.Channel{
			{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"},
			{Name: "app", Kind: "app", Target: appURL, HealthPath: "/health"},
		}
	} else {
		a.Channels = []protocol.Channel{{Name: "app", Kind: "app", Target: appURL, HealthPath: "/health"}}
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
	waitUntil(t, 5*time.Second, 25*time.Millisecond, func() bool {
		r := p.sendOp(t, fmt.Sprintf("op-%s-%d", action, time.Now().UnixNano()), action, fmt.Sprintf(`{"id":%q}`, id))
		checkf(t, r.Error == "", "%s failed: %s", action, r.Error)
		must(t, json.Unmarshal([]byte(r.Data), &last))
		return done(last)
	}, timeoutMsg)
	return last
}

func startForkChild(
	t *testing.T,
	timeout time.Duration,
	a1 protocol.Assignment,
	currentUID *atomic.Value,
	onFork func(context.Context, string) (protocol.Assignment, string, error),
) (context.CancelFunc, <-chan error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	t.Cleanup(cancel)
	done := make(chan error, 1)
	go func() {
		done <- runChild(ctx, a1, "token-1", childOptions{
			readActorUID: func() (string, error) { return currentUID.Load().(string), nil },
			onFork:       onFork,
		})
	}()
	return cancel, done
}

func TestChildActorForkAndReconcile(t *testing.T) {
	const (
		uid1 = "11111111-1111-4111-8111-111111111111"
		uid2 = "22222222-2222-4222-8222-222222222222"
	)
	appSrv1, appSrv2 := statusServer(t, http.StatusOK), statusServer(t, http.StatusOK)

	t.Run("reconnect-detects-fork-and-preserves-same-actor-resume", func(t *testing.T) {
		var currentUID atomic.Value
		currentUID.Store(uid1)
		srv, peers := startHelloPeerServer(t)
		a1 := forkTestAssignment(t.TempDir(), "attempt-1", 1, uid1, wsURL(srv), appSrv1.URL, false, nil, "while :; do sleep 0.1; done")

		var forkCalls atomic.Int32
		cancel, done := startForkChild(t, 10*time.Second, a1, &currentUID, func(_ context.Context, newUID string) (protocol.Assignment, string, error) {
			forkCalls.Add(1)
			a2 := a1
			a2.RuntimeAttemptID, a2.Generation = "attempt-2", 2
			a2.SetNativeActorUID(newUID)
			return a2, "token-2", nil
		})

		p1 := <-peers
		checkf(t, p1.attempt == "attempt-1" && p1.token == "Bearer token-1" && p1.uid == uid1 && p1.hello.AttemptID == "attempt-1", "initial connect mismatch: %+v", p1)

		must(t, p1.conn.Close())
		p2 := <-peers
		checkf(t, forkCalls.Load() == 0 && p2.attempt == "attempt-1" && p2.token == "Bearer token-1" && p2.uid == uid1, "same-actor resume triggered fork or changed identity: %+v", p2)

		currentUID.Store(uid2)
		must(t, p2.conn.Close())
		p3 := <-peers
		checkf(t, forkCalls.Load() == 1 && p3.attempt == "attempt-2" && p3.token == "Bearer token-2" && p3.uid == uid2 && p3.hello.AttemptID == "attempt-2" && p3.hello.Generation == 2, "fork reconnect mismatch: %+v", p3)

		cancel()
		_ = p3.conn.Close()
		awaitErr(t, done, 5*time.Second, "runChild did not stop after cancel")
	})

	t.Run("direct-manager-refresh", func(t *testing.T) {
		ws := t.TempDir()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		a1 := forkTestAssignment(ws, "attempt-src", 1, "", "", appSrv1.URL, true, map[string]string{"KABIRO_FORK_ENV": "source-actor"}, "while :; do sleep 0.1; done")
		procs := processes.NewManager(ctx, a1, io.Discard)
		defer procs.StopAll()
		rt := &childRuntime{ctx: ctx, assignment: a1, processes: procs}
		var sweepDone chan struct{}
		must(t, rt.applyAssignmentManagers(ctx, a1, &sweepDone))
		defer func() {
			cancel()
			if sweepDone != nil {
				<-sweepDone
			}
			rt.closeResources()
		}()

		_, err := rt.currentCommands().Start(protocol.CommandRequest{ID: "10000000-0000-4000-8000-000000000001", Command: "sleep 30", Cwd: ws})
		must(t, err)
		_, err = rt.currentTerminals().OpenCommand(protocol.CommandRequest{ID: "20000000-0000-4000-8000-000000000001"})
		must(t, err)
		reader, writer := io.Pipe()
		defer reader.Close()
		langInput := &blockedLanguageInput{pipe: writer, started: make(chan struct{}), closed: make(chan struct{})}
		rt.currentLanguages().RegisterSession("lang-src", "ws-1", ws, exec.Command("unused"), langInput)

		oldCmds, oldTerms, oldLangs := rt.currentCommands(), rt.currentTerminals(), rt.currentLanguages()
		rt.stopActiveManagers()
		check(t, oldCmds.ActiveCount() == 0, "stopActiveManagers did not cancel active commands")
		check(t, oldTerms.SessionCount() == 0, "stopActiveManagers did not close active terminals")
		awaitSig(t, langInput.closed, time.Second, "stopActiveManagers did not close active language sessions")

		a2 := forkTestAssignment(ws, "attempt-forked", 2, "", "", appSrv2.URL, true, map[string]string{"KABIRO_FORK_ENV": "forked-actor"}, "while :; do sleep 0.1; done")
		procs.Reconfigure(a2)
		must(t, rt.applyAssignmentManagers(ctx, a2, &sweepDone))
		check(t, rt.currentCommands() != oldCmds && rt.currentTerminals() != oldTerms && rt.currentLanguages() != oldLangs, "managers were not rebuilt on fork")
		for name, got := range map[string]protocol.Assignment{
			"commands":  rt.currentCommands().Assignment(),
			"terminals": rt.currentTerminals().Assignment(),
			"languages": rt.currentLanguages().Assignment(),
		} {
			ch, ok := got.Channel("app")
			checkf(t, got.RuntimeAttemptID == "attempt-forked" && got.RuntimeEnvironment["KABIRO_FORK_ENV"] == "forked-actor" && ok && ch.Target == appSrv2.URL, "%s retained old assignment: %+v", name, got)
		}
	})

	t.Run("runChild-fork-end-to-end", func(t *testing.T) {
		ws := t.TempDir()
		var currentUID atomic.Value
		currentUID.Store(uid1)
		procEnvLog := filepath.Join(ws, "proc-env.log")
		srv, peers := startHelloPeerServer(t)
		cmd := "printf '%s\\n' \"$KABIRO_FORK_ENV\" >> " + procEnvLog + "; while :; do sleep 0.1; done"
		a1 := forkTestAssignment(ws, "attempt-1", 1, uid1, wsURL(srv), appSrv1.URL, true, map[string]string{"KABIRO_FORK_ENV": "source-actor"}, cmd)

		cancel, done := startForkChild(t, 15*time.Second, a1, &currentUID, func(_ context.Context, newUID string) (protocol.Assignment, string, error) {
			return forkTestAssignment(ws, "attempt-2", 2, newUID, wsURL(srv), appSrv2.URL, true, map[string]string{"KABIRO_FORK_ENV": "forked-actor"}, cmd), "token-2", nil
		})

		const (
			cmdBeforeID = "10000000-0000-4000-8000-000000000011"
			cmdAfterID  = "10000000-0000-4000-8000-000000000012"
			ptyBeforeID = "20000000-0000-4000-8000-000000000011"
			ptyAfterID  = "20000000-0000-4000-8000-000000000012"
		)
		p1 := <-peers
		checkf(t, p1.sendOp(t, "op-cmd-1", "command-start", fmt.Sprintf(`{"id":%q,"command":"sleep 30","cwd":%q}`, cmdBeforeID, ws)).Error == "", "command-start before fork failed")
		checkf(t, p1.sendOp(t, "op-pty-1", "pty-open", fmt.Sprintf(`{"id":%q}`, ptyBeforeID)).Error == "", "pty-open before fork failed")

		currentUID.Store(uid2)
		must(t, p1.conn.Close())
		p2 := <-peers
		appCh, hasApp := (protocol.Assignment{Channels: p2.hello.Channels}).Channel("app")
		checkf(t, p2.hello.AttemptID == "attempt-2" && p2.hello.Generation == 2 && p2.hello.TerminalCount != nil && *p2.hello.TerminalCount == 0 && p2.hello.CommandCount != nil && *p2.hello.CommandCount == 0 && hasApp && appCh.Target == appSrv2.URL, "forked hello mismatch: %+v", p2.hello)
		check(t, p2.sendOp(t, "op-old-read", "command-read", fmt.Sprintf(`{"id":%q}`, cmdBeforeID)).Error != "", "forked commands manager retained pre-fork command history")

		checkf(t, p2.sendOp(t, "op-cmd-2", "command-start", fmt.Sprintf(`{"id":%q,"command":"printf '%%s' \"$KABIRO_FORK_ENV\"","cwd":%q}`, cmdAfterID, ws)).Error == "", "command-start after fork failed")
		cmdView := waitCommandView(t, p2, "command-read", cmdAfterID, func(v protocol.CommandView) bool { return v.State == "exited" }, "timed out waiting for forked command to exit")
		checkf(t, string(cmdView.Stdout) == "forked-actor", "forked command saw wrong env: %q", string(cmdView.Stdout))

		checkf(t, p2.sendOp(t, "op-pty-2", "pty-open", fmt.Sprintf(`{"id":%q}`, ptyAfterID)).Error == "", "pty-open after fork failed")
		inputPayload, _ := json.Marshal(terminal.CommandInput{ID: ptyAfterID, Input: []byte("printf 'PTY=%s\\n' \"$KABIRO_FORK_ENV\"\n")})
		checkf(t, p2.sendOp(t, "op-pty-in", "pty-input", string(inputPayload)).Error == "", "pty-input after fork failed")
		waitCommandView(t, p2, "pty-read", ptyAfterID, func(v protocol.CommandView) bool { return strings.Contains(string(v.Stdout), "PTY=forked-actor") }, "forked PTY did not observe forked env")

		waitFileContains(t, procEnvLog, "forked-actor\n")
		cancel()
		_ = p2.conn.Close()
		awaitErr(t, done, 5*time.Second, "runChild did not stop after cancel")
	})
}

func TestAutoStartFalseChannelSkippedOnReadinessAndStartedOnIncomingHTTP(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "lazy-ready")
	falseVal := false
	primary := statusServer(t, http.StatusOK)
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

	a := validAssignment()
	a.WorkspaceFolder = dir
	a.Channels = []protocol.Channel{
		{Name: "app", Kind: "app", Target: primary.URL, HealthPath: "/health"},
		{Name: "app-lazy", Kind: "app", Target: lazy.URL, HealthPath: "/health"},
	}
	a.Processes = []protocol.Process{
		{Name: "app", Command: []string{"sh", "-c", "sleep 30"}},
		{Name: "app-lazy", Command: []string{"sh", "-c", "sleep 0.05; touch " + marker + "; exec sleep 30"}, AutoStart: &falseVal},
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	mgr := processes.NewManager(ctx, a, io.Discard)
	defer mgr.StopAll()
	must(t, mgr.StartAll())
	must(t, waitForChannels(ctx, a, mgr))
	lazyState, _, _ := mgr.State("app-lazy")
	check(t, lazyState == "stopped", "lazy process started before incoming HTTP request")

	control, msgs := startMessageCollector(t, 32)
	rt := &childRuntime{ctx: ctx, assignment: a, processes: mgr, control: newTestControl(t, control), httpClient: lazy.Client()}
	var wg sync.WaitGroup
	for _, streamID := range []string{"lazy-1", "lazy-2"} {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			rt.handleHTTPRequest(ctx, protocol.Message{Type: "http-request", StreamID: id, Channel: "app-lazy", Method: http.MethodGet, Path: "/page"})
		}(streamID)
	}
	wg.Wait()
	seen, statuses, doneCount := map[string]string{}, map[string]int{}, 0
	for doneCount < 2 {
		msg := waitForMessage(t, msgs, func(m protocol.Message) bool { return m.StreamID == "lazy-1" || m.StreamID == "lazy-2" })
		switch msg.Type {
		case "http-response":
			statuses[msg.StreamID] = msg.Status
		case "stream-data":
			b, decErr := base64.StdEncoding.DecodeString(msg.Data)
			must(t, decErr)
			seen[msg.StreamID] += string(b)
		case "stream-end":
			checkf(t, statuses[msg.StreamID] == http.StatusOK && seen[msg.StreamID] == "lazy-app-ready", "lazy stream %s mismatch: status=%d body=%q", msg.StreamID, statuses[msg.StreamID], seen[msg.StreamID])
			doneCount++
		case "stream-error":
			t.Fatalf("lazy stream %s error: %s", msg.StreamID, msg.Error)
		}
	}
	lazyState, _, _ = mgr.State("app-lazy")
	check(t, lazyState == "running", "lazy process was not running after HTTP request")
}
