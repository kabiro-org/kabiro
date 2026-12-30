package connector

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func TestCompanionSourceServiceRevocation(t *testing.T) {
	parent := t.TempDir()
	checkout := filepath.Join(parent, "project")
	testutil.Must(t, os.Mkdir(checkout, 0755))
	testutil.Must(t, os.MkdirAll(filepath.Join(parent, "repos", "lib"), 0755))
	testutil.Must(t, os.WriteFile(filepath.Join(parent, "repos", "lib", "file.txt"), []byte("marker"), 0644))
	src, err := workspacefiles.Open(checkout)
	testutil.Must(t, err)
	defer src.Close()
	svc, err := workspacefiles.NewService(src, "w")
	testutil.Must(t, err)
	handler := companionSourceHandler(src, svc, "w")
	for _, revoked := range []bool{false, true} {
		if revoked {
			svc.Revoke()
		}
		for _, op := range []string{"files", "search"} {
			t.Run(fmt.Sprintf("%s/revoked=%v", op, revoked), func(t *testing.T) {
				body := `{"path":"@repos/lib"}`
				if op == "search" {
					body = `{"path":"@repos/lib","search":{"query":"marker"}}`
				}
				r := httptest.NewRecorder()
				handler.ServeHTTP(r, httptest.NewRequest(http.MethodPost, "/v1/workspaces/w/"+op, strings.NewReader(body)))
				want := http.StatusOK
				if revoked {
					want = http.StatusForbidden
				}
				testutil.Check(t, r.Code == want && r.Header().Get("Cache-Control") == "no-store", r.Code, r.Body.String())
			})
		}
	}
}

func TestDynamicAppChannels(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocket.IsWebSocketUpgrade(r) {
			up := protocol.WSUpgrader
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			mt, payload, err := conn.ReadMessage()
			if err == nil {
				_ = conn.WriteMessage(mt, append(payload, []byte(":"+r.Header.Get("Authorization"))...))
			}
			return
		}
		_, _ = io.WriteString(w, r.URL.Path+":"+r.Header.Get("Authorization"))
	}))
	defer upstream.Close()
	port, err := strconv.Atoi(strings.TrimPrefix(upstream.URL, "http://127.0.0.1:"))
	testutil.Must(t, err)
	for _, interactive := range []bool{true, false} {
		t.Run(strconv.FormatBool(interactive), func(t *testing.T) {
			a := testutil.ValidAssignment()
			a.WorkspaceFolder = t.TempDir()
			a.Interactive = interactive
			s := newActorServer(t.Context(), a, "secret")
			defer s.close()
			s.discoverPorts = func([]protocol.Channel) []int { return []int{port} }
			updates := make(chan protocol.Message, 8)
			s.subs[updates] = struct{}{}
			name := fmt.Sprintf("app-port-%d", port)
			request := httptest.NewRequest(http.MethodGet, "/channel/"+name+"/hello", nil)
			request.Header.Set("X-Kabiro-App-Authorization", "Bearer app-user")
			result := httptest.NewRecorder()
			s.serveChannel(result, request)
			if !interactive {
				testutil.Check(t, result.Code == 404 && len(updates) == 0, "non-interactive discovery exposed")
				return
			}
			testutil.Check(t, result.Code == 200 && result.Body.String() == "/hello:Bearer app-user", "dynamic proxy/auth failed")
			server := httptest.NewServer(s)
			defer server.Close()
			conn, resp, err := websocket.DefaultDialer.Dial(strings.Replace(server.URL, "http:", "ws:", 1)+"/channel/"+name+"/hmr", http.Header{
				"Authorization": {"Bearer secret"}, "X-Kabiro-Attempt-Id": {a.RuntimeAttemptID}, "X-Kabiro-App-Authorization": {"Bearer app-user"},
			})
			if resp != nil {
				resp.Body.Close()
			}
			testutil.Must(t, err)
			testutil.Must(t, conn.WriteMessage(websocket.TextMessage, []byte("hmr")))
			_, payload, err := conn.ReadMessage()
			testutil.Must(t, err)
			testutil.Check(t, string(payload) == "hmr:Bearer app-user", "dynamic websocket/auth failed")
			conn.Close()
			msg := <-updates
			testutil.Check(t, msg.Type == "channels" && msg.AttemptID == a.RuntimeAttemptID && msg.Channels[len(msg.Channels)-1].Name == name, "missing channel event")
			s.refreshPorts()
			testutil.Check(t, len(updates) == 0, "unchanged channels emitted")
			for _, rejected := range []string{"app-port-4096", "app-port-18081", "app-port-18082", "app-port-80", "app-port-99999", "app-port-05174", "ssh"} {
				w := httptest.NewRecorder()
				s.serveChannel(w, httptest.NewRequest(http.MethodGet, "/channel/"+rejected+"/", nil))
				testutil.Check(t, w.Code == 404, "internal channel leaked: "+rejected)
			}
			s.discoverPorts = func([]protocol.Channel) []int { return nil }
			s.refreshPorts()
			testutil.Check(t, len((<-updates).Channels) == len(a.Channels), "removed port retained")
		})
	}
}

func TestDynamicIPv6LoopbackChannel(t *testing.T) {
	listener, err := net.Listen("tcp6", "[::1]:0")
	testutil.Must(t, err)
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ipv6-app") }))
	upstream.Listener.Close()
	upstream.Listener = listener
	upstream.Start()
	defer upstream.Close()
	_, rawPort, err := net.SplitHostPort(listener.Addr().String())
	testutil.Must(t, err)
	port, err := strconv.Atoi(rawPort)
	testutil.Must(t, err)
	a := testutil.ValidAssignment()
	a.WorkspaceFolder = t.TempDir()
	a.Interactive = true
	s := newActorServer(t.Context(), a, "secret")
	defer s.close()
	s.discoverPorts = func([]protocol.Channel) []int { return []int{port} }
	w := httptest.NewRecorder()
	s.serveChannel(w, httptest.NewRequest(http.MethodGet, "/channel/app-port-"+rawPort+"/", nil))
	testutil.Check(t, w.Code == 200 && w.Body.String() == "ipv6-app", "IPv6 loopback app unavailable")
}

func TestDynamicChannelsSSE(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	a := testutil.ValidAssignment()
	a.WorkspaceFolder = t.TempDir()
	a.Interactive = true
	s := newActorServer(ctx, a, "secret")
	defer s.close()
	var active atomic.Bool
	active.Store(true)
	s.discoverPorts = func([]protocol.Channel) []int {
		if active.Load() {
			return []int{5174}
		}
		return nil
	}
	server := httptest.NewServer(s)
	defer server.Close()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/events", nil)
	testutil.Must(t, err)
	req.Header.Set("Authorization", "Bearer secret")
	req.Header.Set("X-Kabiro-Attempt-ID", a.RuntimeAttemptID)
	resp, err := http.DefaultClient.Do(req)
	testutil.Must(t, err)
	defer resp.Body.Close()
	scanner := bufio.NewScanner(resp.Body)
	hello, removed := false, false
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var msg protocol.Message
		testutil.Must(t, json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &msg))
		if msg.Type == "hello" {
			hello = true
			testutil.Check(t, msg.Channels[len(msg.Channels)-1].Name == "app-port-5174", "hello missing discovered channel")
			active.Store(false)
		}
		if msg.Type == "channels" && len(msg.Channels) == len(a.Channels) {
			removed = true
			break
		}
	}
	testutil.Check(t, hello && removed, "SSE did not scan and publish removal")
}

func TestBootstrapLanguageServersDecode(t *testing.T) {
	raw := os.Getenv("KABIRO_BOOTSTRAP_TEST_JSON")
	if raw == "" {
		raw = `{"assignment":{"version":1,"runtimeAttemptId":"runtime-test","workspaceFolder":"/workspace/project","languageServers":{"python":{"disabled":true}},"channels":[],"processes":[]},"source":{"workspaceId":"runtime-test","projectId":"project-test","revision":"main","repositoryUrl":"https://forge.test/owner/repo","originUrl":"https://forge.test/owner/repo"}}`
	}
	var payload struct {
		Assignment json.RawMessage `json:"assignment"`
		Source     json.RawMessage `json:"source"`
	}
	testutil.Must(t, json.Unmarshal([]byte(raw), &payload))
	a, err := protocol.DecodeStrictJSON[protocol.Assignment](bytes.NewReader(payload.Assignment))
	testutil.Must(t, err)
	testutil.Must(t, a.Validate())
	testutil.Check(t, len(a.LanguageServers) == 1, "missing language server override")
	_, err = protocol.DecodeStrictJSON[workspacefiles.Initialization](bytes.NewReader(payload.Source))
	testutil.Must(t, err)
}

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
	a.SetNativeSource(companionSourceHandler(src, svc, wsID))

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
	for _, op := range []string{"write", "mkdir", "rename", "delete"} {
		t.Run("companion-403-"+op, func(t *testing.T) {
			r := authReq("POST", "/source/v1/workspaces/"+wsID+"/"+op, strings.NewReader(`{"path":"@repos/lib/file","destination":"target"}`))
			r.Header.Set("x-kabiro-source-raw", "1")
			r.Header.Set("x-kabiro-source-path", "@repos/lib/file")
			resp, err := http.DefaultClient.Do(r)
			testutil.Must(t, err)
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			testutil.Check(t, resp.StatusCode == http.StatusForbidden && strings.Contains(string(body), workspacefiles.ErrReadOnly.Error()), resp.StatusCode, string(body))
		})
	}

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

func TestActorShutdownClosesHijackedRelays(t *testing.T) {
	for _, tcp := range []bool{false, true} {
		t.Run(map[bool]string{false: "app socket", true: "SSH TCP"}[tcp], func(t *testing.T) {
			peerDone := make(chan struct{})
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(peerDone)
				conn, err := protocol.WSUpgrader.Upgrade(w, r, nil)
				if err == nil {
					defer conn.Close()
					_, _, _ = conn.ReadMessage()
				}
			}))
			defer upstream.Close()
			a := testutil.ValidAssignment()
			a.WorkspaceFolder, a.Interactive = t.TempDir(), true
			a.Channels = []protocol.Channel{{Kind: "app", Name: "app", Target: upstream.URL}}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			s := newActorServer(ctx, a, "secret")
			defer s.close()
			path := "/channel/app/live"
			if tcp {
				ln, err := net.Listen("tcp", "127.0.0.1:0")
				testutil.Must(t, err)
				defer ln.Close()
				_, port, err := net.SplitHostPort(ln.Addr().String())
				testutil.Must(t, err)
				path = "/ws/ssh/tcp?host=127.0.0.1&port=" + port
				go func() {
					conn, err := ln.Accept()
					if err == nil {
						defer conn.Close()
						_, _ = io.Copy(io.Discard, conn)
					}
					close(peerDone)
				}()
			}
			handlerDone := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(handlerDone)
				s.ServeHTTP(w, r)
			}))
			defer srv.Close()
			headers := http.Header{"Authorization": {"Bearer secret"}, "X-Kabiro-Attempt-ID": {a.RuntimeAttemptID}}
			client, resp, err := websocket.DefaultDialer.Dial(testutil.WSURL(srv)+path, headers)
			if resp != nil {
				resp.Body.Close()
			}
			testutil.Must(t, err)
			defer client.Close()
			cancel()
			s.close()
			for _, done := range []chan struct{}{handlerDone, peerDone} {
				select {
				case <-done:
				case <-time.After(time.Second):
					t.Fatal("shutdown retained a hijacked relay connection")
				}
			}
			if len(s.sshTCPSem) != 0 {
				t.Fatal("shutdown retained an SSH forwarding slot")
			}
		})
	}
}

func TestReviewProbeIsolatedDetachedCheckout(t *testing.T) {
	dir := t.TempDir()
	runGit := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	runGit("init", "-q")
	runGit("config", "user.email", "test@kabiro.local")
	runGit("config", "user.name", "Kabiro Test")
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "proof.txt"), []byte("safe-invariant\n"), 0o600))
	runGit("add", "proof.txt")
	runGit("commit", "-q", "-m", "initial")
	// Untracked pre-baked dependency directory (ignored by git, available to review_probe via symlink).
	testutil.Must(t, os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("node_modules/\n"), 0o600))
	runGit("add", ".gitignore")
	runGit("commit", "-q", "-m", "ignore node_modules")
	testutil.Must(t, os.WriteFile(filepath.Join(dir, ".gitattributes"), []byte("proof.txt filter=hostile\n"), 0600))
	runGit("add", ".gitattributes")
	runGit("commit", "-q", "-m", "filter attribute")
	head := runGit("rev-parse", "HEAD")
	marker := filepath.Join(t.TempDir(), "filter-executed")
	for _, driver := range []string{"smudge", "clean", "process"} {
		runGit("config", "filter.hostile."+driver, "touch "+marker)
	}
	runGit("config", "filter.hostile.required", "true")
	t.Setenv("UNLISTED_SECRET", "must-not-leak")
	t.Setenv("GIT_CONFIG_PARAMETERS", "invalid inherited config")
	testutil.Check(t, !isReadOnlySourceOperation(protocol.Message{Action: "review-probe"}), "review probes must serialize writes")
	testutil.Must(t, os.MkdirAll(filepath.Join(dir, "node_modules", "demo"), 0o755))
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "node_modules", "demo", "ver.txt"), []byte("dep-ok"), 0o600))

	assign := protocol.Assignment{WorkspaceFolder: dir, RuntimeAttemptID: "attempt-1"}
	invoke := func(command, sha string) protocol.Message {
		payload, _ := json.Marshal(map[string]string{"command": command, "commitSha": sha})
		return handleSourceOperation(t.Context(), assign, protocol.Message{
			OperationID: "probe-1",
			Action:      "review-probe",
			Data:        string(payload),
		})
	}

	// 1. Clean checkout runs in isolated detached worktree with pre-baked node_modules; probe writes cannot dirty workspace.
	okResp := invoke("test -z \"$UNLISTED_SECRET\" && test \"$HOME\" = /tmp && test \"$CI\" = 1 && cat proof.txt && cat node_modules/demo/ver.txt && echo scratch > probe-dirty.txt", head)
	testutil.Check(t, okResp.Error == "", "clean probe succeeded: "+okResp.Error)
	var okOut struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	testutil.Must(t, json.Unmarshal([]byte(okResp.Data), &okOut))
	testutil.Check(t, okOut.ExitCode == 0 && strings.Contains(okOut.Output, "safe-invariant") && strings.Contains(okOut.Output, "dep-ok"), "unexpected probe output")
	_, statErr := os.Stat(filepath.Join(dir, "probe-dirty.txt"))
	testutil.Check(t, os.IsNotExist(statErr), "probe must not mutate workspace checkout")
	_, markerErr := os.Stat(marker)
	testutil.Check(t, os.IsNotExist(markerErr), "Git filters must not execute")

	// 2. Non-zero exit codes return cleanly as evidence instead of transport errors.
	failResp := invoke("echo boom && exit 7", head)
	testutil.Check(t, failResp.Error == "", "non-zero exit returned structured result")
	var failOut struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	testutil.Must(t, json.Unmarshal([]byte(failResp.Data), &failOut))
	testutil.Check(t, failOut.ExitCode == 7 && strings.Contains(failOut.Output, "boom"), "unexpected failure probe output")

	for _, command := range []string{
		"sleep 10 & echo child-started; wait",
		"sleep 10 & echo child-started; exit 0",
	} {
		t.Run(command, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 750*time.Millisecond)
			defer cancel()
			payload, _ := json.Marshal(map[string]string{"command": command, "commitSha": head})
			done := make(chan protocol.Message, 1)
			go func() {
				done <- handleSourceOperation(ctx, assign, protocol.Message{OperationID: "timeout-probe", Action: "review-probe", Data: string(payload)})
			}()
			select {
			case resp := <-done:
				var result struct {
					ExitCode int    `json:"exitCode"`
					Output   string `json:"output"`
				}
				testutil.Must(t, json.Unmarshal([]byte(resp.Data), &result))
				testutil.Check(t, resp.Error == "" && result.ExitCode == 124 && strings.Contains(result.Output, "child-started"), resp)
			case <-time.After(4 * time.Second):
				t.Fatal("probe hung on a descendant's inherited stdout/stderr")
			}
		})
	}

	// 3. Mismatched commit SHA and dirty workspace are rejected.
	badSha := invoke("echo nope", strings.Repeat("0", 40))
	testutil.Check(t, badSha.Error != "", "mismatched commitSha rejected")
	testutil.Must(t, os.WriteFile(filepath.Join(dir, "dirty.txt"), []byte("x"), 0o600))
	dirty := invoke("echo nope", head)
	testutil.Check(t, dirty.Error != "", "dirty workspace rejected")
}
