package connector

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func TestActorServerHTTPChannelsSourceSSEOperationsAndTerminal(t *testing.T) {
	ctx, wsDir := t.Context(), t.TempDir()
	testutil.Must(t, os.WriteFile(filepath.Join(wsDir, "README.md"), []byte("hello-actor"), 0o600))

	// Local declared app server (HTTP + WS).
	up := websocket.Upgrader{Subprotocols: []string{"app-v1"}, CheckOrigin: func(*http.Request) bool { return true }}
	appSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocket.IsWebSocketUpgrade(r) {
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			mt, data, err := c.ReadMessage()
			if err == nil {
				_ = c.WriteMessage(mt, append([]byte("echo:"), data...))
			}
			return
		}
		w.Header().Add("Set-Cookie", "sid=1; HttpOnly")
		_, _ = io.WriteString(w, r.Method+":"+r.URL.RequestURI()+":"+r.Header.Get("Authorization"))
	}))
	defer appSrv.Close()

	src, err := workspacefiles.Open(wsDir)
	testutil.Must(t, err)
	defer src.Close()
	wsID := "01994a7d-0000-7000-8000-000000000010"
	svc, err := workspacefiles.NewService(src, wsID)
	testutil.Must(t, err)
	defer svc.Revoke()

	a := testutil.ValidAssignment()
	a.WorkspaceFolder = wsDir
	a.Interactive = true
	a.Channels = []protocol.Channel{
		{Name: "app", Kind: "app", Target: appSrv.URL},
	}
	a.SetNativeSource(svc)

	const tok = "actor-secret-token"
	handler, cleanup := NewActorHandler(ctx, a, tok)
	defer cleanup()
	srv := httptest.NewServer(handler)
	defer srv.Close()

	authReq := func(method, path string, body io.Reader) *http.Request {
		r, _ := http.NewRequestWithContext(ctx, method, srv.URL+path, body)
		r.Header.Set("Authorization", "Bearer "+tok)
		r.Header.Set("X-Kabiro-Attempt-ID", a.RuntimeAttemptID)
		return r
	}

	// 1. /readyz open, unauthorized routes return 401.
	rz, err := http.Get(srv.URL + "/readyz")
	testutil.Must(t, err)
	rz.Body.Close()
	unauth, err := http.Get(srv.URL + "/channel/app/hi")
	testutil.Must(t, err)
	unauth.Body.Close()
	testutil.Check(t, rz.StatusCode == 200 && unauth.StatusCode == 401, rz.StatusCode, unauth.StatusCode)

	// 2. Direct HTTP channel proxy strips Kabiro auth & forwards X-Kabiro-App-Authorization.
	req := authReq("GET", "/channel/app/items?q=1", nil)
	req.Header.Set("X-Kabiro-App-Authorization", "Bearer user-app-jwt")
	resp, err := http.DefaultClient.Do(req)
	testutil.Must(t, err)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	testutil.Check(t, resp.StatusCode == 200 && string(body) == "GET:/items?q=1:Bearer user-app-jwt" && len(resp.Header.Values("Set-Cookie")) == 1, string(body))

	// 3. Direct WS channel proxy with subprotocol.
	wsHdr := http.Header{"Authorization": {"Bearer " + tok}, "X-Kabiro-Attempt-ID": {a.RuntimeAttemptID}}
	c, wsResp, err := (&websocket.Dialer{Subprotocols: []string{"app-v1"}}).Dial(testutil.WSURL(srv)+"/channel/app/live", wsHdr)
	if wsResp != nil {
		wsResp.Body.Close()
	}
	testutil.Must(t, err)
	testutil.Must(t, c.WriteMessage(websocket.TextMessage, []byte("ping")))
	_, got, err := c.ReadMessage()
	c.Close()
	testutil.Check(t, err == nil && string(got) == "echo:ping", string(got))

	// 4. Direct /source/ proxy serves workspace files.
	sReq := authReq("POST", "/source/v1/workspaces/"+wsID+"/read", nil)
	sReq.Header.Set("x-kabiro-source-raw", "1")
	sReq.Header.Set("x-kabiro-source-path", "README.md")
	sResp, err := http.DefaultClient.Do(sReq)
	testutil.Must(t, err)
	sBody, _ := io.ReadAll(sResp.Body)
	sResp.Body.Close()
	testutil.Check(t, sResp.StatusCode == 200 && string(sBody) == "hello-actor", string(sBody))

	// 5. SSE /events emits hello + status.
	evResp, err := http.DefaultClient.Do(authReq("GET", "/events", nil))
	testutil.Must(t, err)
	scanner := bufio.NewScanner(evResp.Body)
	var firstLine string
	if scanner.Scan() {
		firstLine = scanner.Text()
	}
	evResp.Body.Close()
	testutil.Check(t, strings.HasPrefix(firstLine, "data: ") && strings.Contains(firstLine, `"type":"hello"`), firstLine)

	// 6. Direct PTY terminal over /ws/terminal/t1 + terminal-close operation.
	tConn, tResp, err := websocket.DefaultDialer.Dial(testutil.WSURL(srv)+"/ws/terminal/t1", wsHdr)
	if tResp != nil {
		tResp.Body.Close()
	}
	testutil.Must(t, err)
	testutil.Must(t, tConn.WriteMessage(websocket.BinaryMessage, []byte("echo term-ok\n")))
	_ = tConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var termOut bytes.Buffer
	for !strings.Contains(termOut.String(), "term-ok") {
		_, chunk, rErr := tConn.ReadMessage()
		testutil.Must(t, rErr)
		termOut.Write(chunk)
	}
	tConn.Close()
	opPayload, _ := json.Marshal(protocol.Message{Type: "operation-request", OperationID: "op-1", Action: "terminal-close", TerminalID: "t1"})
	opResp, err := http.DefaultClient.Do(authReq("POST", "/operation", bytes.NewReader(opPayload)))
	testutil.Must(t, err)
	var opRes protocol.Message
	testutil.Must(t, json.NewDecoder(opResp.Body).Decode(&opRes))
	opResp.Body.Close()
	testutil.Check(t, opResp.StatusCode == 200 && opRes.Error == "", opRes)

	// 7. Process actions (process-start/stop/restart) & authenticated agent HealthPath probe.
	agentSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != "opencode" || p != "agent-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, "agent-ok")
	}))
	defer agentSrv.Close()
	a2 := testutil.ValidAssignment()
	a2.WorkspaceFolder = wsDir
	a2.Channels = []protocol.Channel{
		{Name: "agent", Kind: "agent", Target: agentSrv.URL, HealthPath: "/api/info"},
		{Name: "app", Kind: "app", Target: appSrv.URL},
	}
	autoFalse := false
	a2.Processes = []protocol.Process{
		{Name: "agent", Command: []string{"sleep", "30"}, AutoStart: &autoFalse, Env: map[string]string{"OPENCODE_PASSWORD": "agent-secret"}},
		{Name: "app", Command: []string{"sleep", "30"}, AutoStart: &autoFalse},
	}
	h2, cleanup2 := NewActorHandler(ctx, a2, tok)
	defer cleanup2()
	srv2 := httptest.NewServer(h2)
	defer srv2.Close()
	authReq2 := func(method, path string, body io.Reader) *http.Request {
		r, _ := http.NewRequestWithContext(ctx, method, srv2.URL+path, body)
		r.Header.Set("Authorization", "Bearer "+tok)
		r.Header.Set("X-Kabiro-Attempt-ID", a2.RuntimeAttemptID)
		return r
	}
	agResp, err := http.DefaultClient.Do(authReq2("GET", "/channel/agent/session", nil))
	testutil.Must(t, err)
	agBody, _ := io.ReadAll(agResp.Body)
	agResp.Body.Close()
	testutil.Check(t, agResp.StatusCode == 200 && string(agBody) == "agent-ok", agResp.StatusCode, string(agBody))

	psPayload, _ := json.Marshal(protocol.Message{Type: "operation-request", OperationID: "op-2", Action: "process-start", Process: "app"})
	psResp, err := http.DefaultClient.Do(authReq2("POST", "/operation", bytes.NewReader(psPayload)))
	testutil.Must(t, err)
	var psRes protocol.Message
	testutil.Must(t, json.NewDecoder(psResp.Body).Decode(&psRes))
	psResp.Body.Close()
	testutil.Check(t, psResp.StatusCode == 200 && psRes.Error == "", psRes)

	_, badNP := decodeNativeProject(`{"version":99}`)
	testutil.Check(t, badNP != nil, "invalid native project rejected")
}

func TestLazyChannelProcessOwnership(t *testing.T) {
	for _, scenario := range []string{"concurrent first access", "exit during probe", "stop and restart", "caller abort"} {
		t.Run(scenario, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				once.Do(func() { close(entered) })
				select {
				case <-release:
					w.WriteHeader(http.StatusOK)
				case <-r.Context().Done():
				}
			}))
			defer health.Close()
			lazy := false
			ch := protocol.Channel{Name: "agent", Kind: "agent", Target: health.URL, HealthPath: "/health"}
			s := newActorServer(t.Context(), protocol.Assignment{
				WorkspaceFolder: t.TempDir(), Channels: []protocol.Channel{ch},
				Processes: []protocol.Process{{Name: "agent", Command: []string{"sleep", "30"}, AutoStart: &lazy}},
			}, "token")
			defer s.close()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			first := make(chan error, 1)
			go func() { first <- s.ensureLazyChannel(ctx, ch) }()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("lazy process never reached its health probe")
			}
			_, _, generation := s.procs.State("agent")
			switch scenario {
			case "concurrent first access":
				results := make(chan error, 16)
				for range 16 {
					go func() { results <- s.ensureLazyChannel(t.Context(), ch) }()
				}
				close(release)
				testutil.Must(t, <-first)
				for range 16 {
					testutil.Must(t, <-results)
				}
				_, _, current := s.procs.State("agent")
				if current != generation {
					t.Fatal("concurrent access started multiple process generations")
				}
			case "exit during probe", "stop and restart":
				// A successful HTTP reply from the old process must not restore
				// readiness after the ProcessManager records its exit.
				testutil.Must(t, s.procs.Stop("agent"))
				if scenario == "stop and restart" {
					testutil.Must(t, s.procs.EnsureRunning("agent"))
				}
				close(release)
				if err := <-first; err == nil {
					t.Fatal("an exited process passed its in-flight probe")
				}
				testutil.Must(t, s.ensureLazyChannel(t.Context(), ch))
				state, _, current := s.procs.State("agent")
				if state != "running" || current == generation {
					t.Fatal("new access did not start/probe a fresh process generation")
				}
			case "caller abort":
				cancel()
				if err := <-first; err != context.Canceled {
					t.Fatalf("caller cancellation: %v", err)
				}
				second := make(chan error, 1)
				go func() { second <- s.ensureLazyChannel(t.Context(), ch) }()
				close(release)
				testutil.Must(t, <-second)
				_, _, current := s.procs.State("agent")
				if current != generation {
					t.Fatal("aborted caller cancelled shared startup")
				}
			}
		})
	}
}
