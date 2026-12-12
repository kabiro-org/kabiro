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
)

func readHTTPStream(conn *websocket.Conn, streamID string) (status int, headers map[string]string, body string, err error) {
	var buf strings.Builder
	for {
		var msg Message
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

func TestManagedAppReceivesGracefulStop(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dir := t.TempDir()
	a := validAssignment()
	a.WorkspaceFolder = dir
	a.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "trap 'touch terminated; exit 0' TERM INT; touch ready; while :; do sleep 0.1; done"}}}
	mgr := newProcessManager(ctx, a, io.Discard)
	defer mgr.StopAll()
	must(t, mgr.Start("app"))
	for d := time.Now().Add(3 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
			break
		}
		check(t, !time.Now().After(d), "process never became ready")
	}
	must(t, mgr.Stop("app"))
	_, err := os.Stat(filepath.Join(dir, "terminated"))
	must(t, err)
}

func TestDevelopmentAppHealthDoesNotBlockIDE(t *testing.T) {
	ide := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }))
	defer ide.Close()
	for _, blocked := range []Channel{
		{Name: "app", Kind: "app", Target: "http://127.0.0.1:1", HealthPath: "/"},
		{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"},
	} {
		a := validAssignment()
		a.Channels = []Channel{blocked, {Name: "ide", Kind: "ide", Target: ide.URL, HealthPath: "/"}}
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		err := waitForChannels(ctx, a, nil)
		cancel()
		must(t, err)
	}
}

func TestOpenCodePasswordIsLimitedToDeclaredAgentChannel(t *testing.T) {
	a := validAssignment()
	a.Processes = []Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "owned-generation-password"}}}
	for _, kind := range []string{"agent", "app", "ide"} {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:4096/api/info", nil)
		req.Header.Set("Authorization", "Bearer browser-input")
		authorizeAgentRequest(req, Channel{Name: "agent", Kind: kind}, a)
		if kind == "agent" {
			u, p, ok := req.BasicAuth()
			check(t, ok && u == "opencode" && p == "owned-generation-password", "declared Agent missing credential")
		} else {
			check(t, req.Header.Get("Authorization") == "Bearer browser-input", "Agent credential escaped")
		}
	}
}

func TestDevelopmentReadinessNeedsNoRuntimeEditor(t *testing.T) {
	a := validAssignment()
	a.Channels = []Channel{{Name: "ide", Kind: "ide"}, {Name: "app", Kind: "app", Target: "http://127.0.0.1:1", HealthPath: "/"}}
	must(t, a.Validate())
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	must(t, waitForChannels(ctx, a, nil))
}

func TestDevelopmentChildServesAgentWhilePreviewIsUnhealthy(t *testing.T) {
	checkout := t.TempDir()
	ws := filepath.Join(checkout, "services", "api")
	must(t, os.MkdirAll(ws, 0700))
	preview := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	defer preview.Close()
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
	completed := make(chan error, 1)
	control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owned-agent-before-preview" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			completed <- errors.New("wrong Child authority")
			return
		}
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		var hello Message
		if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" || hello.Role != "child" || len(hello.Channels) != 3 {
			completed <- fmt.Errorf("unexpected Child admission: %#v %v", hello, err)
			return
		}
		if err := conn.WriteJSON(Message{Type: "operation-request", OperationID: "observed-context", Action: "file-context", Data: "{}"}); err != nil {
			completed <- err
			return
		}
		for {
			var msg Message
			if err := conn.ReadJSON(&msg); err != nil {
				completed <- err
				return
			}
			if msg.OperationID != "observed-context" {
				continue
			}
			var obs struct {
				WorkspaceFolder, CheckoutFolder string
				UserID                          int
			}
			if msg.Type != "operation-response" || msg.Action != "file-context" || msg.Error != "" || json.Unmarshal([]byte(msg.Data), &obs) != nil || obs.WorkspaceFolder != ws || obs.CheckoutFolder != checkout || obs.UserID != os.Geteuid() {
				completed <- fmt.Errorf("Child context mismatch: %#v", msg)
				return
			}
			break
		}
		if err := conn.WriteJSON(Message{Type: "http-request", StreamID: "agent-info", Channel: "agent", Method: http.MethodGet, Path: "/api/info"}); err != nil {
			completed <- err
			return
		}
		status, _, body, err := readHTTPStream(conn, "agent-info")
		if err != nil || status != http.StatusOK || body != `{"version":"2.3.2"}` {
			completed <- fmt.Errorf("Agent response failed: status=%d body=%q err=%v", status, body, err)
			return
		}
		completed <- nil
	})
	a := validAssignment()
	a.WorkspaceFolder, a.RemoteWorkspaceFolder, a.CheckoutFolder, a.ControlURL = ws, ws, checkout, wsURL(control)
	a.Channels = []Channel{{Name: "app", Kind: "app", Target: preview.URL, HealthPath: "/"}, {Name: "agent", Kind: "agent", Target: agent.URL, HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
	a.Processes = []Process{{Name: "agent", Command: []string{"sh", "-c", "exec sleep 30"}, Env: map[string]string{"OPENCODE_PASSWORD": "owned-agent-readiness-password"}}}
	ctx, cancel := context.WithCancel(context.Background())
	res := startChild(t, ctx, a, "owned-agent-before-preview")
	defer func() { cancel(); awaitErr(t, res, 3*time.Second, "Child survived cancellation") }()
	awaitErr(t, completed, 4*time.Second, "Agent blocked while Preview unhealthy")
}

func TestFailedDevelopmentCommandDoesNotBlockOtherProcesses(t *testing.T) {
	for _, failing := range []string{"app", "agent"} {
		t.Run(failing, func(t *testing.T) {
			a := validAssignment()
			a.WorkspaceFolder = t.TempDir()
			if failing == "agent" {
				a.Channels = []Channel{{Name: "ide", Kind: "ide"}}
			}
			a.Processes = []Process{{Name: failing, Command: []string{"/kabiro-missing-command"}}, {Name: "ide", Command: []string{"sh", "-c", "sleep 30"}}}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			mgr := newProcessManager(ctx, a, io.Discard)
			defer mgr.StopAll()
			must(t, mgr.StartAll())
			ideState, _, _ := mgr.State("ide")
			otherState, _, _ := mgr.State(failing)
			check(t, ideState == "running" && otherState == "failed", "independent process states were not retained")
		})
	}
}

func TestVerificationStillRequiresDeclaredChannels(t *testing.T) {
	a := validAssignment()
	a.Channels = []Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	check(t, waitForChannels(ctx, a, nil) != nil, "non-development readiness ignored a required channel")
}

func TestDevelopmentChildAcceptsTerminalBeforeAgentReady(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	completed := make(chan error, 1)
	control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owned-terminal-token" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			completed <- errors.New("unauthorized")
			return
		}
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		var hello Message
		if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" || hello.Role != "child" || hello.Generation != 1 || len(hello.Channels) != 2 {
			completed <- fmt.Errorf("unexpected development hello: %#v %v", hello, err)
			return
		}
		if err := conn.WriteJSON(Message{Type: "websocket-open", Channel: "terminal", StreamID: "owned-pty", Path: "/owned-terminal"}); err != nil {
			completed <- err
			return
		}
		var out strings.Builder
		for {
			var msg Message
			if err := conn.ReadJSON(&msg); err != nil {
				completed <- err
				return
			}
			if msg.StreamID != "owned-pty" {
				continue
			}
			switch msg.Type {
			case "websocket-ready":
				if err := conn.WriteJSON(Message{Type: "websocket-message", StreamID: "owned-pty", MessageType: websocket.BinaryMessage, Data: base64.StdEncoding.EncodeToString([]byte("printf 'child-pty-%s\\n' ready\n"))}); err != nil {
					completed <- err
					return
				}
			case "websocket-message":
				b, err := base64.StdEncoding.DecodeString(msg.Data)
				if err != nil {
					completed <- err
					return
				}
				out.Write(b)
				if strings.Contains(out.String(), "child-pty-ready") {
					completed <- nil
					return
				}
			case "stream-error":
				completed <- fmt.Errorf("Terminal failed: %s", msg.Error)
				return
			}
		}
	})
	a := validAssignment()
	a.WorkspaceFolder, a.ControlURL = t.TempDir(), wsURL(control)
	a.Channels = []Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/api/info"}, {Name: "ide", Kind: "ide"}}
	a.Processes = []Process{{Name: "agent", Command: []string{"/kabiro-missing-command"}}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runRes := startChild(t, ctx, a, "owned-terminal-token")
	awaitErr(t, completed, 5*time.Second, "Terminal blocked behind OpenCode")
	cancel()
	awaitErr(t, runRes, 3*time.Second, "development child did not stop")
}

func TestTerminalSessionSurvivesBrowserDetach(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := validAssignment()
	a.WorkspaceFolder = t.TempDir()
	msgs := make(chan Message, 32)
	mgr := newTerminalManager(ctx, a, func(m Message) error { msgs <- m; return nil })
	defer mgr.CloseAll()
	mgr.Attach(Message{StreamID: "stream-1", Path: "/terminal-a"})
	first := mgr.Observation()
	check(t, first.TerminalCount != nil && *first.TerminalCount == 1 && first.TerminalRevision != nil, "created PTY has no observation")
	waitForMessage(t, msgs, func(m Message) bool { return m.Type == "websocket-ready" && m.StreamID == "stream-1" })
	writeTerm := func(stream, cmd string) {
		t.Helper()
		handled, err := mgr.Write(Message{StreamID: stream, MessageType: websocket.BinaryMessage, Data: base64.StdEncoding.EncodeToString([]byte(cmd))})
		checkf(t, err == nil && handled, "write terminal: handled=%v err=%v", handled, err)
	}
	waitTerm := func(stream, sub string) {
		t.Helper()
		waitForMessage(t, msgs, func(m Message) bool {
			c, _ := base64.StdEncoding.DecodeString(m.Data)
			return m.StreamID == stream && strings.Contains(string(c), sub)
		})
	}
	writeTerm("stream-1", "export KABIRO_REATTACH_PROOF=original; printf 'terminal-replay-%s\\n' ok\n")
	waitTerm("stream-1", "terminal-replay-ok")
	check(t, mgr.Detach("stream-1"), "expected terminal stream to detach")
	d := mgr.Observation()
	check(t, d.TerminalCount != nil && *d.TerminalCount == 1, "detach reported idle PTY")
	mgr.Attach(Message{StreamID: "stream-2", Path: "/terminal-a"})
	waitForMessage(t, msgs, func(m Message) bool { return m.Type == "websocket-ready" && m.StreamID == "stream-2" })
	waitTerm("stream-2", "terminal-replay-ok")
	writeTerm("stream-2", "printf 'after-reattach=%s\\n' \"$KABIRO_REATTACH_PROOF\"\n")
	waitTerm("stream-2", "after-reattach=original")
	must(t, mgr.Close("terminal-a"))
	check(t, mgr.SessionCount() == 0, "expected terminal session to close")
	closed := mgr.Observation()
	check(t, closed.TerminalCount != nil && *closed.TerminalCount == 0 && closed.TerminalRevision != nil && *closed.TerminalRevision > *first.TerminalRevision, "PTY close did not advance observation")
	mgr.Attach(Message{StreamID: "stream-3", Path: "/terminal-b"})
	waitForMessage(t, msgs, func(m Message) bool { return m.Type == "websocket-ready" && m.StreamID == "stream-3" })
	mgr.CloseAll()
	check(t, mgr.SessionCount() == 0, "expected workspace stop to close every terminal")
}

func TestTerminalLimitRejectsNinthSessionAndCloseFreesCapacity(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := validAssignment()
	a.WorkspaceFolder = t.TempDir()
	msgs := make(chan Message, 256)
	mgr := newTerminalManager(ctx, a, func(m Message) error { msgs <- m; return nil })
	defer mgr.CloseAll()
	for i := range 8 {
		s := fmt.Sprintf("limit-stream-%d", i)
		mgr.Attach(Message{StreamID: s, Path: fmt.Sprintf("/limit-terminal-%d", i)})
		waitForMessage(t, msgs, func(m Message) bool { return m.Type == "websocket-ready" && m.StreamID == s })
	}
	mgr.Attach(Message{StreamID: "ninth", Path: "/ninth"})
	waitForMessage(t, msgs, func(m Message) bool { return m.Type == "stream-error" && m.StreamID == "ninth" && m.Error == "terminal session limit reached" })
	check(t, !mgr.HasSession("ninth") && mgr.SessionCount() == 8, "terminal limit created extra work")
	must(t, mgr.Close("limit-terminal-0"))
	mgr.Attach(Message{StreamID: "replacement", Path: "/replacement"})
	waitForMessage(t, msgs, func(m Message) bool { return m.Type == "websocket-ready" && m.StreamID == "replacement" })
}

func TestManagedAppReportsItsRealExitCode(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := validAssignment()
	a.WorkspaceFolder = t.TempDir()
	a.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "exit 7"}}}
	mgr := newProcessManager(ctx, a, io.Discard)
	must(t, mgr.Start("app"))
	_, _, done := mgr.State("app")
	awaitSig(t, done, 5*time.Second, "timed out waiting for managed App exit")
	state, code, _ := mgr.State("app")
	checkf(t, state == "failed" && code != nil && *code == 7, "expected failed exit 7, got state=%q exit=%v", state, code)
}

func TestChildWebSocketAppAuthorization(t *testing.T) {
	for _, tc := range []struct {
		name, channel, kind, auth string
		undeclared, invalid       bool
	}{
		{"isolated-app", "app", "app", "Bearer isolated-app", false, false},
		{"additional-app", "app-forms", "app", "Bearer isolated-app", false, false},
		{"generic-authorization-stays-stripped", "app", "app", "", false, false},
		{"byte-limit", "app", "app", "Bearer " + strings.Repeat("x", maxAppAuthorizationBytes-7), false, false},
		{"multibyte-limit", "app", "app", "Basic " + strings.Repeat("é", (maxAppAuthorizationBytes-6)/2), false, false},
		{"oversized", "app", "app", strings.Repeat("x", maxAppAuthorizationBytes+1), false, true},
		{"multibyte-oversized", "app", "app", "Basic " + strings.Repeat("é", maxAppAuthorizationBytes/2), false, true},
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
					k, d, err := conn.ReadMessage()
					if err != nil || conn.WriteMessage(k, d) != nil {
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
				if r.Header.Get("Authorization") != "Bearer child-control-only" {
					return
				}
				accepted <- conn
				<-ctx.Done()
			})
			child, resp, err := (&websocket.Dialer{Subprotocols: []string{ConnectorProtocol}}).DialContext(ctx, wsURL(control), http.Header{"Authorization": {"Bearer child-control-only"}})
			if resp != nil {
				resp.Body.Close()
			}
			must(t, err)
			remote := <-accepted
			_ = remote.SetReadDeadline(time.Now().Add(4 * time.Second))
			defer remote.Close()
			a := Assignment{WorkspaceFolder: t.TempDir(), Channels: []Channel{{Name: tc.channel, Kind: tc.kind, Target: app.URL}}, Processes: []Process{{Name: "agent", Env: map[string]string{"OPENCODE_PASSWORD": "agent-only-password"}}}}
			if tc.undeclared {
				a.Channels[0].Name = "another-app"
			}
			rt := &childRuntime{assignment: a, streams: make(map[string]*wsStream), control: newControlConnection(child)}
			rt.terminals = newTerminalManager(ctx, a, rt.send)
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
			must(t, remote.WriteJSON(Message{
				Type: "websocket-open", StreamID: "owned-auth", Channel: tc.channel, Path: "/hmr?q=original",
				Protocol: "owned-hmr", AppAuthorization: tc.auth,
				Headers: map[string]string{
					"Authorization": "Bearer kabiro-must-not-forward", "aUtHoRiZaTiOn": "Bearer alternate-must-not-forward",
					"Proxy-Authorization": "Bearer parent-must-not-forward", "Proxy-Connection": "keep-alive",
					"X-Kabiro-Parent-Token": "parent-only-capability", "X-Kabiro-Connector-Role": "parent",
					"ATE-Target-Actor": "foreign/actor", "Host": "foreign.test", "cookie": "app_session=owned",
					"X-App": "ordinary", "origin": "http://app.kabiro.invalid",
				},
			}))
			var first Message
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
			for _, kind := range []int{websocket.TextMessage, websocket.BinaryMessage} {
				payload := []byte("owned text")
				if kind == websocket.BinaryMessage {
					payload = []byte{0, 255, 7}
				}
				enc := base64.StdEncoding.EncodeToString(payload)
				must(t, remote.WriteJSON(Message{Type: "websocket-message", StreamID: "owned-auth", MessageType: kind, Data: enc}))
				var echoed Message
				must(t, remote.ReadJSON(&echoed))
				check(t, echoed.Type == "websocket-message" && echoed.MessageType == kind && echoed.Data == enc, "App WebSocket changed frame")
			}
			must(t, remote.WriteJSON(Message{Type: "stream-close", StreamID: "owned-auth"}))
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
	rt := &childRuntime{streams: map[string]*wsStream{"stalled": stream}, terminals: newTerminalManager(context.Background(), validAssignment(), func(Message) error { return nil })}
	defer rt.terminals.CloseAll()
	payload := base64.StdEncoding.EncodeToString([]byte("frame"))
	for range childWSWriteQueueSize {
		rt.writeWebSocket(Message{StreamID: "stalled", MessageType: websocket.TextMessage, Data: payload})
	}
	done := make(chan struct{})
	go func() { defer close(done); rt.writeWebSocket(Message{StreamID: "stalled", MessageType: websocket.TextMessage, Data: payload}) }()
	awaitSig(t, done, time.Second, "writeWebSocket blocked on full queue")
	rt.streamLock.Lock()
	_, reg := rt.streams["stalled"]
	rt.streamLock.Unlock()
	check(t, !reg, "overflowed WebSocket stream remained registered")
	awaitSig(t, stream.done, time.Millisecond, "overflowed WebSocket stream was not closed")
	awaitSig(t, serverClosed, 2*time.Second, "overflowed WebSocket connection did not close cleanly")
}

func TestChildForwardsHTTPAndWebSocket(t *testing.T) {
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
	completed := make(chan error, 1)
	control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer short-lived-token" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			completed <- errors.New("unauthorized")
			return
		}
		if err := exerciseChildControl(conn); err != nil {
			completed <- err
			return
		}
		select {
		case <-canceled:
			completed <- nil
		case <-time.After(3 * time.Second):
			completed <- errors.New("Kabiro cancellation did not reach upstream HTTP")
		}
	})
	ctx, cancel := context.WithCancel(context.Background())
	a := validAssignment()
	a.WorkspaceFolder, a.ControlURL = t.TempDir(), wsURL(control)
	a.Channels[0].Target = app.URL
	runRes := startChild(t, ctx, a, "short-lived-token")
	awaitErr(t, completed, 10*time.Second, "timed out waiting for Connector exchange")
	cancel()
	awaitErr(t, runRes, 5*time.Second, "child did not stop with its context")
}

func exerciseChildControl(conn *websocket.Conn) error {
	var hello Message
	if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" || hello.Role != "child" || len(hello.Channels) != 1 {
		return fmt.Errorf("unexpected hello: %#v %v", hello, err)
	}
	if err := conn.WriteJSON(Message{Type: "http-request", StreamID: "http-1", Channel: "app", Method: http.MethodGet, Path: "/content"}); err != nil {
		return err
	}
	if status, hdrs, body, err := readHTTPStream(conn, "http-1"); err != nil || status != http.StatusOK || hdrs["Content-Type"] != "text/plain" || body != "connector-http" {
		return fmt.Errorf("unexpected HTTP: status=%d hdrs=%v body=%q err=%v", status, hdrs, body, err)
	}
	if err := conn.WriteJSON(Message{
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
	var ready, echoed Message
	if err := conn.ReadJSON(&ready); err != nil || ready.Type != "websocket-ready" || ready.StreamID != "ws-1" || ready.Protocol != "vite-hmr" {
		return fmt.Errorf("unexpected WebSocket ready: %#v %v", ready, err)
	}
	if err := conn.WriteJSON(Message{Type: "websocket-message", StreamID: "ws-1", MessageType: websocket.TextMessage, Data: base64.StdEncoding.EncodeToString([]byte("ping"))}); err != nil {
		return err
	}
	if err := conn.ReadJSON(&echoed); err != nil {
		return err
	}
	if b, err := base64.StdEncoding.DecodeString(echoed.Data); err != nil || echoed.Type != "websocket-message" || echoed.StreamID != "ws-1" || string(b) != "connector-ping" {
		return fmt.Errorf("unexpected WebSocket echo: %#v %v", echoed, err)
	}
	if err := conn.WriteJSON(Message{Type: "stream-close", StreamID: "ws-1"}); err != nil {
		return err
	}
	if err := conn.WriteJSON(Message{Type: "http-request", StreamID: "http-progressive", Channel: "app", Method: http.MethodGet, Path: "/progressive"}); err != nil {
		return err
	}
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		var msg Message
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
			return conn.WriteJSON(Message{Type: "stream-close", StreamID: "http-progressive"})
		}
		if msg.Type != "http-response" {
			return fmt.Errorf("unexpected progressive response: %s", msg.Type)
		}
	}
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
			payloadSize := maxResponseBytes + 1024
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
				} else if err == nil || len(body) > maxResponseBytes {
					res <- fmt.Errorf("finite response lost its bound: %d bytes, err=%v", len(body), err)
					return
				}
				res <- nil
			})
			rt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "owned", Kind: tc.kind, Target: app.URL}}}, control: newControlConnection(dialRawWS(t, control)), httpClient: app.Client()}
			rt.handleHTTPRequest(context.Background(), Message{StreamID: "owned", Channel: "owned", Method: tc.method, Path: tc.path})
			awaitErr(t, res, 5*time.Second, "stream did not settle")
		})
	}
}

func TestRunChildReconnectAbortWithNilControlDoesNotPanic(t *testing.T) {
	helloSeen := make(chan struct{}, 1)
	srv := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		var hello Message
		_ = conn.ReadJSON(&hello)
		select {
		case helloSeen <- struct{}{}:
		default:
		}
	})
	a := validAssignment()
	a.WorkspaceFolder, a.ControlURL, a.Channels = t.TempDir(), wsURL(srv), []Channel{{Name: "ide", Kind: "ide"}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := startChild(t, ctx, a, "owned-reconnect-abort-token")
	awaitSig(t, helloSeen, 5*time.Second, "Child did not complete initial connect")
	srv.Close()
	time.Sleep(350 * time.Millisecond)
	cancel()
	awaitErr(t, done, 5*time.Second, "RunChild did not exit after reconnect abort")
}

func TestChildCloseResourcesWithNilManagersDoesNotPanic(t *testing.T) {
	rt := &childRuntime{
		streams: make(map[string]*wsStream),
	}
	// Simulates RunChild exiting early during initDevelopment before terminals/languages/ssh exist.
	rt.closeResources()
	rt.disconnectStreams()
	rt.writeWebSocket(Message{StreamID: "s1", Data: ""})
	rt.openWebSocket(context.Background(), Message{StreamID: "s1", Channel: "terminal"})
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
			observed, msgs := make(chan http.Header, 1), make(chan Message, 4)
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				observed <- r.Header.Clone()
				w.WriteHeader(http.StatusNoContent)
			}))
			defer app.Close()
			control := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
				_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
				for {
					var msg Message
					if conn.ReadJSON(&msg) != nil {
						return
					}
					msgs <- msg
					if msg.Type == "stream-end" || msg.Type == "stream-error" {
						return
					}
				}
			})
			rt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "app", Kind: tc.kind, Target: app.URL}}}, control: newControlConnection(dialRawWS(t, control)), httpClient: app.Client()}
			wire, err := json.Marshal(map[string]any{
				"type": "http-request", "streamId": "owned", "channel": "app", "method": "GET", "path": "/",
				"headers": map[string]string{"cookie": "app_session=owned", "authorization": "Bearer must-not-forward"}, "appAuthorization": tc.auth,
			})
			must(t, err)
			var msg Message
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
			reqCookies, res := make(chan string, 1), make(chan error, 1)
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reqCookies <- r.Header.Get("Cookie")
				for _, c := range tc.cookies {
					w.Header().Add("Set-Cookie", c)
				}
				w.Header().Set("Content-Type", "text/plain")
				fmt.Fprint(w, "App")
			}))
			defer app.Close()
			control := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
				_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
				var resp struct {
					Type, Error string
					Status      int
					Headers     map[string]string
					Cookies     []string
				}
				if err := conn.ReadJSON(&resp); err != nil {
					res <- err
					return
				}
				if tc.invalid {
					if resp.Type != "stream-error" || resp.Error != "invalid channel response cookies" || len(resp.Cookies) != 0 || len(resp.Headers) != 0 {
						res <- fmt.Errorf("invalid cookies did not fail before headers: %s", resp.Type)
					} else {
						res <- nil
					}
					return
				}
				if resp.Type != "http-response" || resp.Status != http.StatusOK || resp.Headers["Content-Type"] != "text/plain" || !reflect.DeepEqual(resp.Cookies, tc.cookies) {
					res <- fmt.Errorf("HTTP response lost separate cookies: %#v", resp)
					return
				}
				for name := range resp.Headers {
					if strings.EqualFold(name, "Set-Cookie") {
						res <- errors.New("HTTP response duplicated a flattened cookie")
						return
					}
				}
				_, _, _, err := readHTTPStream(conn, "owned")
				res <- err
			})
			rt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "app", Kind: "app", Target: app.URL}}}, control: newControlConnection(dialRawWS(t, control)), httpClient: app.Client()}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			rt.handleHTTPRequest(ctx, Message{StreamID: "owned", Channel: "app", Method: http.MethodGet, Path: "/", Cookies: []string{"response_only=must-not-forward"}})
			select {
			case c := <-reqCookies:
				check(t, c == "", "response-only cookies were forwarded")
			default:
				t.Error("App request did not reach target")
			}
			awaitErr(t, res, 3*time.Second, "HTTP cookie response did not settle")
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
	msgs := make(chan Message, 16)
	control := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
		_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
		for {
			var msg Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			msgs <- msg
		}
	})
	rt := &childRuntime{assignment: Assignment{Channels: []Channel{{Name: "agent", Kind: "agent", Target: agent.URL}}}, control: newControlConnection(dialRawWS(t, control)), httpClient: agent.Client(), agentRequests: make(chan func(), 16)}
	workerDone := make(chan struct{})
	go func() { defer close(workerDone); rt.forwardAgentRequests(ctx) }()
	defer func() { cancel(); <-workerDone }()
	rt.startHTTPRequest(ctx, Message{StreamID: "m1", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/prompt"})
	check(t, waitForMessage(t, msgs, func(m Message) bool { return m.StreamID == "m1" }).Type == "stream-error", "expected initial stream-error")
	rt.startHTTPRequest(ctx, Message{StreamID: "r1", Channel: "agent", Method: http.MethodGet, Path: "/api/session/owned/inbox"})
	gotStatus := 0
	for {
		m := waitForMessage(t, msgs, func(m Message) bool { return m.StreamID == "r1" })
		checkf(t, m.Type != "stream-error", "uncertain mutation blocked recovery read: %s", m.Error)
		if m.Type == "http-response" {
			gotStatus = m.Status
		}
		if m.Type == "stream-end" {
			break
		}
	}
	checkf(t, gotStatus == http.StatusOK, "expected recovery GET 200, got %d", gotStatus)
	rt.startHTTPRequest(ctx, Message{StreamID: "m2", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"})
	m2 := waitForMessage(t, msgs, func(m Message) bool { return m.StreamID == "m2" })
	checkf(t, m2.Type == "stream-error" && strings.Contains(m2.Error, "uncertain"), "expected uncertain rejection: %+v", m2)
	reachedMu.Lock()
	gotReached := append([]string(nil), reached...)
	reachedMu.Unlock()
	checkf(t, reflect.DeepEqual(gotReached, []string{"POST /api/session/owned/prompt", "GET /api/session/owned/inbox"}), "upstream mismatch: %v", gotReached)
}

func TestFailedAppPublishesStartupOutputAndFailsWithoutWaitingForHealthTimeout(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	defer app.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	observed := make(chan []Message, 1)
	control := startWSServer(t, true, func(conn *websocket.Conn, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owned-startup-token" || r.Header.Get("X-Kabiro-Connector-Role") != "child" {
			return
		}
		d, _ := ctx.Deadline()
		conn.SetReadDeadline(d.Add(time.Second))
		var msgs []Message
		for {
			var msg Message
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
	a.Channels = []Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}}
	a.Processes = []Process{{Name: "app", Label: "Owned website", Command: []string{"sh", "-c", "printf 'error: missing API_KEY=owned-startup-secret\\n'; exit 7"}}}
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

func TestChannelTimeoutKeepsHTTPStatusButNeverTheHealthResponseBody(t *testing.T) {
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, "owned-private-health-body")
	}))
	defer app.Close()
	a := validAssignment()
	a.Channels = []Channel{{Name: "app", Kind: "app", Target: app.URL, HealthPath: "/health"}}
	a.Processes = []Process{{Name: "app"}}
	a.RuntimeEnvironment = map[string]string{"APP_SECRET": "owned-startup-private-value"}
	mgr := newProcessManager(context.Background(), a, io.Discard)
	must(t, mgr.WriteOutput("app", []byte("Error: missing Content configuration; APP_SECRET=owned-startup-private-value\n")))
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	err := waitForChannels(ctx, a, mgr)
	checkf(t, errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), "HTTP 503") && strings.Contains(err.Error(), "missing Content configuration") && !strings.Contains(err.Error(), "owned-startup-private-value") && !strings.Contains(err.Error(), "owned-private-health-body") && !strings.Contains(err.Error(), app.URL), "readiness privacy/status mismatch: %v", err)
}

func readinessResponse(r *http.Request, status int) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("private health body")), Header: make(http.Header), Request: r}
}

func TestAppReadinessProbesImmediatelyAndRetriesEvery100ms(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started, attempts := time.Now(), 0
		a := validAssignment()
		a.Channels = []Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"}}
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			attempts++
			if time.Since(started) < 50*time.Millisecond {
				return nil, errors.New("connection refused")
			}
			return readinessResponse(r, http.StatusOK), nil
		})}
		must(t, waitForChannelsWithClient(context.Background(), a, nil, client))
		checkf(t, time.Since(started) == 100*time.Millisecond && attempts == 2, "elapsed=%v attempts=%d", time.Since(started), attempts)
	})
}

func TestAppReadinessDoesNotExhaustItsBudgetOnFastConnectionRefusals(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started, attempts := time.Now(), 0
		a := validAssignment()
		a.Channels = []Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"}}
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			attempts++
			if time.Since(started) < 45*time.Second {
				return nil, errors.New("connection refused")
			}
			return readinessResponse(r, http.StatusOK), nil
		})}
		must(t, waitForChannelsWithClient(context.Background(), a, nil, client))
		checkf(t, time.Since(started) == 45*time.Second && attempts > 120, "elapsed=%v attempts=%d", time.Since(started), attempts)
	})
}

func TestAppReadinessSharesOneBoundedWindowAcrossRequiredChannels(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started := time.Now()
		a := validAssignment()
		a.Channels = []Channel{{Name: "app", Kind: "app", Target: "http://app.invalid", HealthPath: "/health"}, {Name: "forms", Kind: "app", Target: "http://forms.invalid", HealthPath: "/ready"}}
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			status := http.StatusServiceUnavailable
			if r.URL.Host == "app.invalid" && time.Since(started) >= 400*time.Second {
				status = http.StatusOK
			}
			return readinessResponse(r, status), nil
		})}
		err := waitForChannelsWithClient(context.Background(), a, nil, client)
		checkf(t, errors.Is(err, context.DeadlineExceeded) && strings.Contains(err.Error(), `channel "forms"`) && strings.Contains(err.Error(), "HTTP 503") && time.Since(started) == 420*time.Second && !strings.Contains(err.Error(), "private health body") && !strings.Contains(err.Error(), ".invalid"), "elapsed=%v err=%v", time.Since(started), err)
	})
}

func TestChildAppPreservesKabiroAuthenticatedBrowserHost(t *testing.T) {
	for _, kind := range []string{"app", "agent"} {
		for _, auth := range []struct{ host, proto string }{{"owned-app.runtime.localhost:58310", "http"}, {"owned-app.preview.example.test", "https"}, {"[::1]:58310", "http"}} {
			t.Run(kind+"/"+auth.host, func(t *testing.T) {
				origin, observed := auth.proto+"://"+auth.host, make(chan *http.Request, 1)
				app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { observed <- r; w.WriteHeader(http.StatusNoContent) }))
				defer app.Close()
				rt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "owned", Kind: kind, Target: app.URL}}}, httpClient: app.Client()}
				rt.handleHTTPRequest(context.Background(), Message{StreamID: "owned", Channel: "owned", Method: http.MethodOptions, Path: "/admin/auth/config", Headers: map[string]string{"origin": origin, "x-forwarded-host": auth.host, "x-forwarded-proto": auth.proto, "host": "must-not-use-client-host.invalid"}})
				req := <-observed
				wantHost := strings.TrimPrefix(app.URL, "http://")
				if kind == "app" {
					wantHost = auth.host
				}
				checkf(t, req.Host == wantHost && req.Header.Get("Origin") == origin, "Host=%q Origin=%q want=%q", req.Host, req.Header.Get("Origin"), wantHost)
			})
		}
	}
}

func TestChildAppRejectsMalformedProxyAuthorityBeforeDispatch(t *testing.T) {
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
			rt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}}, httpClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				requests++
				return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
			})}}
			rt.handleHTTPRequest(context.Background(), Message{StreamID: "owned", Channel: "app", Method: http.MethodOptions, Path: "/", Headers: headers})
			check(t, requests == 0, "malformed App proxy authority reached upstream")
		})
	}
}

func TestChildSSHRejectsAppAuthorizationAndNonDevelopment(t *testing.T) {
	ctx := context.Background()
	sshMgr, err := newSSHManager(ctx, Assignment{WorkspaceFolder: t.TempDir()}, func(Message) error { return nil })
	must(t, err)
	defer sshMgr.CloseAll()
	devRt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}}, ssh: sshMgr}
	devRt.openWebSocket(ctx, Message{StreamID: "ssh-app-auth", Channel: "ssh", AppAuthorization: "Bearer app-only"})
	check(t, sshMgr.ActiveCount() == 0, "AppAuthorization opened SSH stream")
	prodRt := childRuntime{assignment: Assignment{Channels: []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:1"}}}}
	prodRt.openWebSocket(ctx, Message{StreamID: "ssh-non-dev", Channel: "ssh"})
	check(t, len(prodRt.streams) == 0, "non-development runtime opened SSH stream")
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
	mgr := newLanguageManager(ctx, validAssignment(), func(Message) error { return nil })
	mgr.RegisterSession("owned-language", "workspace-a", "/workspace", exec.Command("unused"), input)
	defer mgr.CloseAll()
	rt := &childRuntime{languages: mgr}
	finished := make(chan error, 1)
	go func() { finished <- rt.readLoop(ctx, newControlConnection(client)) }()
	defer func() { client.Close(); <-finished }()
	body := `{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"kabiro-workspace://workspace-a/main.ts","languageId":"typescript","version":1,"text":"const n = 1;"}}}`
	must(t, peer.WriteJSON(Message{Type: "websocket-message", StreamID: "owned-language", MessageType: 1, Data: base64.StdEncoding.EncodeToString([]byte(body))}))
	awaitSig(t, input.started, time.Second, "language write did not reach pipe")
	must(t, peer.WriteJSON(Message{Type: "stream-close", StreamID: "owned-language"}))
	select {
	case <-input.closed:
	case <-time.After(time.Second):
		mgr.Close("owned-language")
		t.Fatal("language stdin backpressure blocked stream-close")
	}
}

func TestChildWaitsForKabiroBeforeInitialConnection(t *testing.T) {
	a := validAssignment()
	a.WorkspaceFolder, a.Channels = t.TempDir(), nil
	observed := make(chan Message, 1)
	var requests atomic.Int32
	up := websocket.Upgrader{Subprotocols: []string{ConnectorProtocol}}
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
			var hello Message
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
}

func TestPreparationSkipsWhenLockfileHashMatchesAndRerunsOnChange(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	ws := t.TempDir()
	must(t, os.WriteFile(filepath.Join(ws, "bun.lock"), []byte("lock-v1"), 0644))
	runsFile := filepath.Join(ws, "prep-runs")

	a := validAssignment()
	a.WorkspaceFolder = ws
	prep := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'run\\n' >> " + runsFile}}

	// First run: hash file missing -> runs preparation and persists $HOME/.kabiro-prep-hash.
	skipped, err := runPreparationIfNeeded(t.Context(), a, prep, "")
	must(t, err)
	check(t, !skipped, "initial preparation unexpectedly skipped")
	saved, err := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
	must(t, err)
	check(t, len(strings.TrimSpace(string(saved))) == 64, "prep hash was not written")

	// Second run: unchanged lockfile -> skips preparation (0ms!).
	skipped, err = runPreparationIfNeeded(t.Context(), a, prep, "")
	must(t, err)
	check(t, skipped, "unchanged lockfile did not skip preparation")
	data, err := os.ReadFile(runsFile)
	must(t, err)
	check(t, strings.Count(string(data), "run\n") == 1, "preparation ran despite matching hash")

	// Third run: mutated lockfile -> re-runs preparation and updates hash!
	must(t, os.WriteFile(filepath.Join(ws, "bun.lock"), []byte("lock-v2"), 0644))
	skipped, err = runPreparationIfNeeded(t.Context(), a, prep, "")
	must(t, err)
	check(t, !skipped, "changed lockfile unexpectedly skipped preparation")
	data, err = os.ReadFile(runsFile)
	must(t, err)
	check(t, strings.Count(string(data), "run\n") == 2, "preparation did not re-run on lockfile change")

	// Failed preparation must NOT overwrite $HOME/.kabiro-prep-hash.
	prevHash, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
	failPrep := &nativeProjectPreparation{Command: []string{"sh", "-c", "exit 1"}}
	_, err = runPreparationIfNeeded(t.Context(), a, failPrep, "")
	check(t, err != nil, "failed preparation succeeded")
	afterFailHash, _ := os.ReadFile(filepath.Join(home, ".kabiro-prep-hash"))
	check(t, string(prevHash) == string(afterFailHash), "failed preparation overwrote saved hash")
}

func TestChildRuntimeReloadSkipsOrRunsPreparationAndRestartsApp(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	ws := t.TempDir()
	must(t, os.WriteFile(filepath.Join(ws, "package-lock.json"), []byte(`{"v":1}`), 0644))
	prepRuns := filepath.Join(ws, "prep-runs")
	appStarts := filepath.Join(ws, "app-starts")

	appSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer appSrv.Close()

	a := validAssignment()
	a.WorkspaceFolder = ws
	a.RemoteWorkspaceFolder = ws
	a.Channels = []Channel{{Name: "app", Kind: "app", Target: appSrv.URL, HealthPath: "/health"}}
	a.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "printf 'v1\\n' >> " + appStarts + "; while :; do sleep 0.1; done"}}}

	prep := &nativeProjectPreparation{Command: []string{"sh", "-c", "printf 'prep\\n' >> " + prepRuns}}
	skipped, err := runPreparationIfNeeded(t.Context(), a, prep, "")
	must(t, err)
	check(t, !skipped, "initial prep should run")

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	mgr := newProcessManager(ctx, a, io.Discard)
	defer mgr.StopAll()
	must(t, mgr.StartAll())
	waitFileContains := func(path, want string) {
		t.Helper()
		for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if b, rErr := os.ReadFile(path); rErr == nil && strings.Contains(string(b), want) {
				return
			}
			check(t, !time.Now().After(deadline), "timed out waiting for "+want)
		}
	}
	waitFileContains(appStarts, "v1\n")

	rt := &childRuntime{
		ctx:         ctx,
		assignment:  a,
		preparation: prep,
		processes:   mgr,
	}

	// Reload 1: unchanged lockfile -> preparation skipped, app restarted with new process spec!
	res, err := rt.handleRuntimeReload(ctx, Message{
		Type:        "operation-request",
		OperationID: "reload-1",
		Action:      "runtime-reload",
		Data:        fmt.Sprintf(`{"processes":[{"name":"app","command":["sh","-c","printf 'v2\\n' >> %s; while :; do sleep 0.1; done"]}]}`, appStarts),
	})
	must(t, err)
	check(t, res["reloaded"] == true && res["preparationSkipped"] == true, "reload-1 should skip preparation")
	prepData, _ := os.ReadFile(prepRuns)
	check(t, strings.Count(string(prepData), "prep\n") == 1, "reload-1 ran preparation unexpectedly")
	waitFileContains(appStarts, "v2\n")

	// Reload 2: mutated lockfile -> preparation re-runs and app restarts!
	must(t, os.WriteFile(filepath.Join(ws, "package-lock.json"), []byte(`{"v":2}`), 0644))
	res, err = rt.handleRuntimeReload(ctx, Message{
		Type:        "operation-request",
		OperationID: "reload-2",
		Action:      "runtime-reload",
		Data:        `{}`,
	})
	must(t, err)
	check(t, res["reloaded"] == true && res["preparationSkipped"] == false, "reload-2 should re-run preparation")
	prepData, _ = os.ReadFile(prepRuns)
	check(t, strings.Count(string(prepData), "prep\n") == 2, "reload-2 did not re-run preparation")
}

func TestChildReconnectDetectsActorForkAndPreservesSameActorResume(t *testing.T) {
	ws := t.TempDir()
	const uid1 = "11111111-1111-4111-8111-111111111111"
	const uid2 = "22222222-2222-4222-8222-222222222222"

	appSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer appSrv.Close()

	var currentUID atomic.Value
	currentUID.Store(uid1)

	type observedConn struct {
		attempt string
		token   string
		uid     string
		hello   Message
	}
	conns := make(chan observedConn, 4)
	peers := make(chan *websocket.Conn, 4)
	up := websocket.Upgrader{Subprotocols: []string{ConnectorProtocol}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		var hello Message
		for {
			if err := conn.ReadJSON(&hello); err != nil {
				conn.Close()
				return
			}
			if hello.Type == "hello" {
				break
			}
		}
		conns <- observedConn{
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

	a1 := validAssignment()
	a1.RuntimeAttemptID = "attempt-1"
	a1.Generation = 1
	a1.WorkspaceFolder = ws
	a1.RemoteWorkspaceFolder = ws
	a1.ControlURL = wsURL(srv)
	a1.Channels = []Channel{{Name: "app", Kind: "app", Target: appSrv.URL, HealthPath: "/health"}}
	a1.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "while :; do sleep 0.1; done"}}}
	a1.SetNativeActorUID(uid1)

	var forkCalls atomic.Int32
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- runChild(ctx, a1, "token-1", childOptions{
			readActorUID: func() (string, error) {
				return currentUID.Load().(string), nil
			},
			onFork: func(_ context.Context, newUID string) (Assignment, string, error) {
				forkCalls.Add(1)
				a2 := a1
				a2.RuntimeAttemptID = "attempt-2"
				a2.Generation = 2
				a2.SetNativeActorUID(newUID)
				return a2, "token-2", nil
			},
		})
	}()

	// 1. Initial connection under uid1 / attempt-1 / token-1.
	c1 := <-conns
	p1 := <-peers
	checkf(t, c1.attempt == "attempt-1" && c1.token == "Bearer token-1" && c1.uid == uid1 && c1.hello.AttemptID == "attempt-1", "initial connect mismatch: %+v", c1)

	// 2. Same-actor disconnect (uid unchanged): must NOT trigger onFork!
	must(t, p1.Close())
	c2 := <-conns
	p2 := <-peers
	checkf(t, forkCalls.Load() == 0 && c2.attempt == "attempt-1" && c2.token == "Bearer token-1" && c2.uid == uid1, "same-actor resume triggered fork or changed identity: %+v", c2)

	// 3. SourceTag fork (uid changes to uid2 before reconnect): triggers onFork and reconnects with attempt-2 + token-2!
	currentUID.Store(uid2)
	must(t, p2.Close())
	c3 := <-conns
	p3 := <-peers
	checkf(t, forkCalls.Load() == 1 && c3.attempt == "attempt-2" && c3.token == "Bearer token-2" && c3.uid == uid2 && c3.hello.AttemptID == "attempt-2" && c3.hello.Generation == 2, "fork reconnect mismatch: %+v", c3)

	cancel()
	_ = p3.Close()
	awaitErr(t, done, 5*time.Second, "runChild did not stop after cancel")
}

func TestChildRuntimeReloadSendsHelloAndRespectsTimeout(t *testing.T) {
	check(t, runtimeReloadTimeout == 180*time.Second, "unexpected runtimeReloadTimeout")
	home := t.TempDir()
	t.Setenv("HOME", home)
	ws := t.TempDir()

	appSrv1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer appSrv1.Close()
	appSrv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer appSrv2.Close()

	a := validAssignment()
	a.RuntimeAttemptID = "attempt-reload"
	a.Generation = 3
	a.WorkspaceFolder = ws
	a.RemoteWorkspaceFolder = ws
	a.Channels = []Channel{{Name: "app", Kind: "app", Target: appSrv1.URL, HealthPath: "/health"}}
	a.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "while :; do sleep 0.1; done"}}}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	mgr := newProcessManager(ctx, a, io.Discard)
	defer mgr.StopAll()
	must(t, mgr.StartAll())

	received := make(chan Message, 32)
	srv := startWSServer(t, false, func(conn *websocket.Conn, _ *http.Request) {
		defer conn.Close()
		for {
			var msg Message
			if err := conn.ReadJSON(&msg); err != nil {
				return
			}
			received <- msg
		}
	})
	rawConn := dialRawWS(t, srv)
	ctrl := newControlConnection(rawConn)
	defer ctrl.Close()

	rt := &childRuntime{
		ctx:        ctx,
		assignment: a,
		processes:  mgr,
		terminals:  newTerminalManager(ctx, a, func(Message) error { return nil }),
		commands:   newCommandManager(ctx, a, func(Message) error { return nil }),
	}
	defer rt.closeResources()
	rt.setControl(ctrl)
	mgr.Connect(ctrl)

	reloadPayload := fmt.Sprintf(
		`{"processes":[{"name":"app","command":["sh","-c","while :; do sleep 0.1; done"]}],"channels":[{"name":"app","kind":"app","target":%q,"healthPath":"/health"}]}`,
		appSrv2.URL,
	)
	rt.handleOperation(Message{
		Type:        "operation-request",
		OperationID: "reload-hello-1",
		Action:      "runtime-reload",
		Data:        reloadPayload,
	})

	var gotHello *Message
	var gotResp *Message
	helloBeforeResp := false
	deadline := time.After(5 * time.Second)
	for gotResp == nil {
		select {
		case msg := <-received:
			switch msg.Type {
			case "hello":
				copied := msg
				gotHello = &copied
				if gotResp == nil {
					helloBeforeResp = true
				}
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
	check(t, gotHello != nil, "runtime-reload did not send refreshed hello frame")
	check(t, helloBeforeResp, "refreshed hello frame did not precede operation-response")
	checkf(t, gotHello.Role == "child" && gotHello.AttemptID == "attempt-reload" && gotHello.Generation == 3, "unexpected hello identity: %+v", gotHello)
	checkf(t, len(gotHello.Channels) == 1 && gotHello.Channels[0].Target == appSrv2.URL, "hello did not carry updated channels: %+v", gotHello.Channels)

	// Verify bounded context aborts a stuck preparation promptly.
	rt.preparation = &nativeProjectPreparation{Command: []string{"sh", "-c", "sleep 30"}}
	shortCtx, shortCancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer shortCancel()
	start := time.Now()
	_, err := rt.handleRuntimeReload(shortCtx, Message{
		Type:        "operation-request",
		OperationID: "reload-timeout",
		Action:      "runtime-reload",
		Data:        `{}`,
	})
	check(t, err != nil, "timed-out runtime-reload unexpectedly succeeded")
	checkf(t, time.Since(start) < 2*time.Second, "runtime-reload did not abort promptly on deadline: %v", time.Since(start))
}

func TestChildForkReconcileRefreshesManagersAndClosesOldWork(t *testing.T) {
	ws := t.TempDir()
	const uid1 = "11111111-1111-4111-8111-111111111111"
	const uid2 = "22222222-2222-4222-8222-222222222222"

	appSrv1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer appSrv1.Close()
	appSrv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer appSrv2.Close()

	// Part 1: Direct manager refresh proof covering commands, terminals, languages, and processes.
	t.Run("direct-manager-refresh", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		a1 := validAssignment()
		a1.RuntimeAttemptID = "attempt-src"
		a1.Generation = 1
		a1.WorkspaceFolder = ws
		a1.RemoteWorkspaceFolder = ws
		a1.RuntimeEnvironment = map[string]string{"KABIRO_FORK_ENV": "source-actor"}
		a1.Channels = []Channel{
			{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"},
			{Name: "app", Kind: "app", Target: appSrv1.URL, HealthPath: "/health"},
		}
		a1.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "while :; do sleep 0.1; done"}}}

		procs := newProcessManager(ctx, a1, io.Discard)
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

		// Seed active command, active PTY, and active language session under a1.
		const cmdSrcID = "10000000-0000-4000-8000-000000000001"
		const ptySrcID = "20000000-0000-4000-8000-000000000001"
		_, err := rt.currentCommands().Start(CommandRequest{ID: cmdSrcID, Command: "sleep 30", Cwd: ws})
		must(t, err)
		_, err = rt.currentTerminals().OpenCommand(CommandRequest{ID: ptySrcID})
		must(t, err)
		reader, writer := io.Pipe()
		defer reader.Close()
		langInput := &blockedLanguageInput{pipe: writer, started: make(chan struct{}), closed: make(chan struct{})}
		rt.currentLanguages().RegisterSession("lang-src", "ws-1", ws, exec.Command("unused"), langInput)

		oldCmds := rt.currentCommands()
		oldTerms := rt.currentTerminals()
		oldLangs := rt.currentLanguages()

		// Stop active managers before swapping assignment.
		rt.stopActiveManagers()
		check(t, oldCmds.ActiveCount() == 0, "stopActiveManagers did not cancel active commands")
		check(t, oldTerms.SessionCount() == 0, "stopActiveManagers did not close active terminals")
		awaitSig(t, langInput.closed, time.Second, "stopActiveManagers did not close active language sessions")

		a2 := a1
		a2.RuntimeAttemptID = "attempt-forked"
		a2.Generation = 2
		a2.RuntimeEnvironment = map[string]string{"KABIRO_FORK_ENV": "forked-actor"}
		a2.Channels = []Channel{
			{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"},
			{Name: "app", Kind: "app", Target: appSrv2.URL, HealthPath: "/health"},
		}
		procs.Reconfigure(a2)
		must(t, rt.applyAssignmentManagers(ctx, a2, &sweepDone))

		check(t, rt.currentCommands() != oldCmds, "commands manager was not rebuilt on fork")
		check(t, rt.currentTerminals() != oldTerms, "terminals manager was not rebuilt on fork")
		check(t, rt.currentLanguages() != oldLangs, "languages manager was not rebuilt on fork")
		for name, got := range map[string]Assignment{
			"commands":  rt.currentCommands().Assignment(),
			"terminals": rt.currentTerminals().Assignment(),
			"languages": rt.currentLanguages().Assignment(),
		} {
			checkf(t, got.RuntimeAttemptID == "attempt-forked", "%s retained old RuntimeAttemptID: %s", name, got.RuntimeAttemptID)
			checkf(t, got.RuntimeEnvironment["KABIRO_FORK_ENV"] == "forked-actor", "%s retained old RuntimeEnvironment: %v", name, got.RuntimeEnvironment)
			ch, ok := got.Channel("app")
			checkf(t, ok && ch.Target == appSrv2.URL, "%s retained old Channels: %+v", name, got.Channels)
		}
	})

	// Part 2: End-to-end runChild reconcileFork verifies old commands/PTYs are closed and new ones see forked env.
	t.Run("runChild-fork-end-to-end", func(t *testing.T) {
		var currentUID atomic.Value
		currentUID.Store(uid1)
		procEnvLog := filepath.Join(ws, "proc-env.log")

		type peerConn struct {
			conn  *websocket.Conn
			hello Message
			msgs  chan Message
		}
		peers := make(chan peerConn, 4)
		up := websocket.Upgrader{Subprotocols: []string{ConnectorProtocol}}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			var hello Message
			for {
				if err := conn.ReadJSON(&hello); err != nil {
					conn.Close()
					return
				}
				if hello.Type == "hello" {
					break
				}
			}
			msgs := make(chan Message, 64)
			peers <- peerConn{conn: conn, hello: hello, msgs: msgs}
			for {
				var msg Message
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
		defer srv.Close()

		a1 := validAssignment()
		a1.RuntimeAttemptID = "attempt-1"
		a1.Generation = 1
		a1.WorkspaceFolder = ws
		a1.RemoteWorkspaceFolder = ws
		a1.ControlURL = wsURL(srv)
		a1.RuntimeEnvironment = map[string]string{"KABIRO_FORK_ENV": "source-actor"}
		a1.Channels = []Channel{
			{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"},
			{Name: "app", Kind: "app", Target: appSrv1.URL, HealthPath: "/health"},
		}
		a1.Processes = []Process{{Name: "app", Command: []string{"sh", "-c", "printf '%s\\n' \"$KABIRO_FORK_ENV\" >> " + procEnvLog + "; while :; do sleep 0.1; done"}}}
		a1.SetNativeActorUID(uid1)

		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		done := make(chan error, 1)
		go func() {
			done <- runChild(ctx, a1, "token-1", childOptions{
				readActorUID: func() (string, error) { return currentUID.Load().(string), nil },
				onFork: func(_ context.Context, newUID string) (Assignment, string, error) {
					a2 := a1
					a2.RuntimeAttemptID = "attempt-2"
					a2.Generation = 2
					a2.RuntimeEnvironment = map[string]string{"KABIRO_FORK_ENV": "forked-actor"}
					a2.Channels = []Channel{
						{Name: "ide", Kind: "ide", Target: "http://127.0.0.1:1", HealthPath: "/health"},
						{Name: "app", Kind: "app", Target: appSrv2.URL, HealthPath: "/health"},
					}
					a2.SetNativeActorUID(newUID)
					return a2, "token-2", nil
				},
			})
		}()

		sendOp := func(p peerConn, opID, action, data string) Message {
			t.Helper()
			must(t, p.conn.WriteJSON(Message{Type: "operation-request", OperationID: opID, Action: action, Data: data}))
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

		const (
			cmdBeforeID = "10000000-0000-4000-8000-000000000011"
			cmdAfterID  = "10000000-0000-4000-8000-000000000012"
			ptyBeforeID = "20000000-0000-4000-8000-000000000011"
			ptyAfterID  = "20000000-0000-4000-8000-000000000012"
		)

		p1 := <-peers
		resp := sendOp(p1, "op-cmd-1", "command-start", fmt.Sprintf(`{"id":%q,"command":"sleep 30","cwd":%q}`, cmdBeforeID, ws))
		checkf(t, resp.Error == "", "command-start before fork failed: %s", resp.Error)
		resp = sendOp(p1, "op-pty-1", "pty-open", fmt.Sprintf(`{"id":%q}`, ptyBeforeID))
		checkf(t, resp.Error == "", "pty-open before fork failed: %s", resp.Error)

		// Trigger Actor fork.
		currentUID.Store(uid2)
		must(t, p1.conn.Close())

		p2 := <-peers
		checkf(t, p2.hello.AttemptID == "attempt-2" && p2.hello.Generation == 2, "forked hello identity mismatch: %+v", p2.hello)
		checkf(t, p2.hello.TerminalCount != nil && *p2.hello.TerminalCount == 0, "forked hello retained old terminal count: %+v", p2.hello)
		checkf(t, p2.hello.CommandCount != nil && *p2.hello.CommandCount == 0, "forked hello retained old command count: %+v", p2.hello)
		appCh, hasApp := (Assignment{Channels: p2.hello.Channels}).Channel("app")
		checkf(t, hasApp && appCh.Target == appSrv2.URL, "forked hello channels mismatch: %+v", p2.hello.Channels)

		// Old command history must not leak across the fork.
		resp = sendOp(p2, "op-old-read", "command-read", fmt.Sprintf(`{"id":%q}`, cmdBeforeID))
		check(t, resp.Error != "", "forked commands manager retained pre-fork command history")

		// New command must inherit forked RuntimeEnvironment.
		resp = sendOp(p2, "op-cmd-2", "command-start", fmt.Sprintf(`{"id":%q,"command":"printf '%%s' \"$KABIRO_FORK_ENV\"","cwd":%q}`, cmdAfterID, ws))
		checkf(t, resp.Error == "", "command-start after fork failed: %s", resp.Error)
		var cmdOut string
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(25 * time.Millisecond) {
			r := sendOp(p2, "op-cmd-read-"+fmt.Sprint(time.Now().UnixNano()), "command-read", fmt.Sprintf(`{"id":%q}`, cmdAfterID))
			checkf(t, r.Error == "", "command-read failed: %s", r.Error)
			var view CommandView
			must(t, json.Unmarshal([]byte(r.Data), &view))
			if view.State == "exited" {
				cmdOut = string(view.Stdout)
				break
			}
			check(t, !time.Now().After(deadline), "timed out waiting for forked command to exit")
		}
		checkf(t, cmdOut == "forked-actor", "forked command saw wrong env: %q", cmdOut)

		// New PTY must inherit forked RuntimeEnvironment.
		resp = sendOp(p2, "op-pty-2", "pty-open", fmt.Sprintf(`{"id":%q}`, ptyAfterID))
		checkf(t, resp.Error == "", "pty-open after fork failed: %s", resp.Error)
		inputPayload, _ := json.Marshal(terminalCommandInput{ID: ptyAfterID, Input: []byte("printf 'PTY=%s\\n' \"$KABIRO_FORK_ENV\"\n")})
		resp = sendOp(p2, "op-pty-in", "pty-input", string(inputPayload))
		checkf(t, resp.Error == "", "pty-input after fork failed: %s", resp.Error)
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(25 * time.Millisecond) {
			r := sendOp(p2, "op-pty-read-"+fmt.Sprint(time.Now().UnixNano()), "pty-read", fmt.Sprintf(`{"id":%q}`, ptyAfterID))
			checkf(t, r.Error == "", "pty-read failed: %s", r.Error)
			var view CommandView
			must(t, json.Unmarshal([]byte(r.Data), &view))
			if strings.Contains(string(view.Stdout), "PTY=forked-actor") {
				break
			}
			checkf(t, !time.Now().After(deadline), "forked PTY did not observe forked env; output=%q", string(view.Stdout))
		}

		// Process must also have restarted with forked RuntimeEnvironment.
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(25 * time.Millisecond) {
			if data, err := os.ReadFile(procEnvLog); err == nil && strings.Contains(string(data), "forked-actor\n") {
				break
			}
			check(t, !time.Now().After(deadline), "forked process did not observe forked env")
		}

		cancel()
		_ = p2.conn.Close()
		awaitErr(t, done, 5*time.Second, "runChild did not stop after cancel")
	})
}
