package connector

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestFailedRecoveryReadDoesNotPoisonAgentAdmission(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			var seen []string
			a := validAssignment()
			a.Channels = []Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/health"}}
			rt := &childRuntime{assignment: a, agentRequests: make(chan func(), 16), httpClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				seen = append(seen, r.Method+" "+r.URL.Path)
				if len(seen) == 1 {
					return nil, fmt.Errorf("owned pre-header response loss")
				}
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"data":[],"hasMore":false}`))}, nil
			})}}
			path := map[string]string{http.MethodGet: "/api/session/owned/inbox", http.MethodPost: "/api/session/owned/prompt"}[method]
			for _, msg := range []Message{{StreamID: "lost", Channel: "agent", Method: method, Path: path}, {StreamID: "retry", Channel: "agent", Method: http.MethodGet, Path: "/api/session/owned/inbox"}, {StreamID: "later", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"}} {
				rt.startHTTPRequest(context.Background(), msg)
				select {
				case fn := <-rt.agentRequests:
					fn()
				case <-time.After(time.Second):
					t.Fatal("recovery request did not enter ordered queue")
				}
			}
			if method == http.MethodGet {
				checkf(t, !rt.agentUncertain && len(seen) == 3, "failed read blocked recovery: uncertain=%v seen=%v", rt.agentUncertain, seen)
			} else {
				checkf(t, rt.agentUncertain && len(seen) == 2 && seen[1] == "GET /api/session/owned/inbox", "unknown mutation policy mismatch: uncertain=%v seen=%v", rt.agentUncertain, seen)
			}
		})
	}
}

func TestDetachedRecoveryReadReleasesAgentQueue(t *testing.T) {
	for _, loss := range []string{"stream-close", "disconnect"} {
		t.Run(loss, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			entered, cancelled, interrupted := make(chan struct{}), make(chan struct{}), make(chan struct{})
			a := validAssignment()
			a.Channels = []Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/health"}}
			rt := &childRuntime{assignment: a, agentRequests: make(chan func(), 16), httpClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodGet {
					close(entered)
					<-r.Context().Done()
					close(cancelled)
					return nil, r.Context().Err()
				}
				close(interrupted)
				return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
			})}}
			rt.terminals = newTerminalManager(ctx, a, func(Message) error { return nil })
			defer rt.terminals.CloseAll()
			done := make(chan struct{})
			go func() { rt.forwardAgentRequests(ctx); close(done) }()
			defer func() { cancel(); awaitSig(t, done, time.Second, "read observer did not stop") }()
			rt.startHTTPRequest(ctx, Message{StreamID: "history", Channel: "agent", Method: http.MethodGet, Path: "/api/session/owned/message?limit=100"})
			awaitSig(t, entered, time.Second, "history did not reach upstream")
			if loss == "stream-close" {
				rt.closeStream("history")
			} else {
				rt.disconnectStreams()
			}
			rt.startHTTPRequest(ctx, Message{StreamID: "stop", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"})
			awaitSig(t, cancelled, time.Second, "detached read occupied queue")
			awaitSig(t, interrupted, time.Second, "detached read blocked Stop")
			check(t, !rt.agentUncertain, "read cancellation poisoned Agent admission")
		})
	}
}

func TestAgentInterruptCannotOvertakePromptAdmission(t *testing.T) { testAgentRecoveryOrdering(t, false) }
func TestAgentInboxCannotOvertakePromptAdmission(t *testing.T)     { testAgentRecoveryOrdering(t, true) }

func testAgentRecoveryOrdering(t *testing.T, history bool) {
	t.Helper()
	for _, loss := range []string{"none", "stream-close", "reconnect", "lost-response"} {
		t.Run(loss, func(t *testing.T) {
			entered, admitted, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			releasePrompt := func() { releaseOnce.Do(func() { close(release) }) }
			defer releasePrompt()
			interrupts := make(chan bool, 1)
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/health":
					w.WriteHeader(http.StatusNoContent)
				case "/api/session/owned/prompt":
					if loss == "lost-response" {
						if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
							conn.Close()
						}
					}
					close(entered)
					<-release
					close(admitted)
					if loss != "lost-response" {
						fmt.Fprint(w, `{"data":{"id":"owned-prompt"}}`)
					}
				case "/api/session/owned/interrupt", "/api/session/owned/inbox":
					select {
					case <-admitted:
						interrupts <- false
					default:
						interrupts <- true
					}
					if strings.HasSuffix(r.URL.Path, "/inbox") {
						fmt.Fprint(w, `[{"id":"owned-prompt"}]`)
					} else {
						w.WriteHeader(http.StatusNoContent)
					}
				default:
					http.NotFound(w, r)
				}
			}))
			defer app.Close()
			completed := make(chan error, 1)
			var conns atomic.Int32
			control := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
				conn.SetReadDeadline(time.Now().Add(5 * time.Second))
				var hello Message
				if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" || hello.Role != "child" {
					completed <- fmt.Errorf("missing child hello: %v", err)
					return
				}
				if conns.Add(1) == 1 {
					if err := conn.WriteJSON(Message{Type: "http-request", StreamID: "prompt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/prompt"}); err != nil {
						completed <- err
						return
					}
					select {
					case <-entered:
					case <-time.After(3 * time.Second):
						completed <- errors.New("prompt did not reach upstream")
						return
					}
					if loss == "reconnect" {
						return
					}
					if loss == "stream-close" {
						if err := conn.WriteJSON(Message{Type: "stream-close", StreamID: "prompt"}); err != nil {
							completed <- err
							return
						}
					}
				}
				completed <- exerciseHeldAgentAdmission(conn, interrupts, releasePrompt, loss == "lost-response", history)
			})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			a := validAssignment()
			a.WorkspaceFolder, a.ControlURL = t.TempDir(), wsURL(control)
			a.Channels = []Channel{{Name: "agent", Kind: "agent", Target: app.URL, HealthPath: "/health"}}
			runRes := startChild(t, ctx, a, "owned-test-token")
			awaitErr(t, completed, 10*time.Second, "agent forwarding test timed out")
			releasePrompt()
			cancel()
			awaitErr(t, runRes, 5*time.Second, "child did not stop")
		})
	}
}

func exerciseHeldAgentAdmission(conn *websocket.Conn, interrupts <-chan bool, release func(), uncertain, history bool) error {
	defer release()
	proof := Message{Type: "http-request", StreamID: "interrupt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"}
	wantStatus := http.StatusNoContent
	if history {
		proof.Method, proof.Path, wantStatus = http.MethodGet, "/api/session/owned/inbox", http.StatusOK
	}
	for _, req := range []Message{proof, {Type: "http-request", StreamID: "health", Channel: "agent", Method: http.MethodGet, Path: "/health"}} {
		if err := conn.WriteJSON(req); err != nil {
			return err
		}
	}
	var errMsg string
	var acked, ended bool
	var status int
	for {
		var msg Message
		if err := conn.ReadJSON(&msg); err != nil {
			return err
		}
		if msg.StreamID == "interrupt" {
			switch msg.Type {
			case "stream-error":
				errMsg = msg.Error
			case "http-response":
				acked, status = true, msg.Status
			case "stream-end":
				ended = true
			}
		}
		if msg.StreamID == "health" && msg.Type == "stream-end" {
			break
		}
	}
	if uncertain {
		if history {
			if errMsg != "" {
				return fmt.Errorf("uncertain mutation blocked recovery read: %s", errMsg)
			}
			for !ended {
				s, _, _, err := readHTTPStream(conn, "interrupt")
				if err != nil {
					return fmt.Errorf("uncertain mutation blocked recovery read: %v", err)
				}
				if s != 0 {
					acked, status = true, s
				}
				ended = true
			}
			if !acked || status != wantStatus {
				return fmt.Errorf("recovery read returned status %d (acked=%v)", status, acked)
			}
			select {
			case <-interrupts:
			case <-time.After(time.Second):
				return errors.New("recovery read did not reach upstream inbox")
			}
			if err := conn.WriteJSON(Message{Type: "http-request", StreamID: "follow-up-interrupt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"}); err != nil {
				return err
			}
			if s, _, _, err := readHTTPStream(conn, "follow-up-interrupt"); s != 0 || err == nil || !strings.Contains(err.Error(), "uncertain") {
				return fmt.Errorf("follow-up mutation not rejected as uncertain: status=%d err=%v", s, err)
			}
			select {
			case <-interrupts:
				return errors.New("unknown admission reached follow-up interrupt")
			default:
				return nil
			}
		}
		if acked {
			return errors.New("unknown admission permitted interrupt acknowledgement")
		}
		if errMsg == "" {
			if s, _, _, err := readHTTPStream(conn, "interrupt"); s != 0 || err == nil {
				return fmt.Errorf("unknown admission permitted interrupt: status=%d err=%v", s, err)
			} else {
				errMsg = err.Error()
			}
		}
		if !strings.Contains(errMsg, "uncertain") {
			return fmt.Errorf("uncertain admission not explained: %s", errMsg)
		}
		select {
		case <-interrupts:
			return errors.New("unknown admission reached upstream interrupt")
		default:
			return nil
		}
	}
	select {
	case early := <-interrupts:
		if early {
			return errors.New("interrupt acknowledged before prior prompt admission")
		}
		return errors.New("held prompt was unexpectedly admitted")
	case <-time.After(100 * time.Millisecond):
	}
	release()
	select {
	case early := <-interrupts:
		if early {
			return errors.New("interrupt overtook prompt admission")
		}
	case <-time.After(3 * time.Second):
		return errors.New("interrupt did not follow completed admission")
	}
	if s, _, _, err := readHTTPStream(conn, "interrupt"); err != nil || (s != 0 && s != wantStatus) {
		return fmt.Errorf("interrupt failed: status=%d err=%v", s, err)
	}
	return nil
}

func TestChildShutdownJoinsWorkerWhileAgentAdmissionIsHeld(t *testing.T) {
	entered, release, admitted := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	releasePrompt := func() { releaseOnce.Do(func() { close(release) }) }
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		close(entered)
		<-release
		close(admitted)
		fmt.Fprint(w, `{"data":{"id":"owned-prompt"}}`)
	}))
	defer app.Close()
	defer releasePrompt()
	control := startWSServer(t, true, func(conn *websocket.Conn, _ *http.Request) {
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		var msg Message
		if conn.ReadJSON(&msg) == nil {
			_ = conn.WriteJSON(Message{Type: "http-request", StreamID: "held-prompt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/prompt"})
			_ = conn.ReadJSON(&msg)
		}
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := validAssignment()
	a.WorkspaceFolder, a.ControlURL = t.TempDir(), wsURL(control)
	a.Channels = []Channel{{Name: "agent", Kind: "agent", Target: app.URL, HealthPath: "/health"}}
	res := startChild(t, ctx, a, "owned-test-token")
	awaitSig(t, entered, 3*time.Second, "held admission did not reach upstream")
	cancel()
	awaitErr(t, res, 3*time.Second, "child did not join held Agent observer")
	select {
	case <-admitted:
		t.Fatal("shutdown unexpectedly released upstream admission")
	default:
	}
}

func TestRuntimeEnvironmentProxySubprocess(t *testing.T) {
	if os.Getenv("KABIRO_ENVIRONMENT_PROXY_TEST") != "1" {
		return
	}
	a := validAssignment()
	v := uint64(3)
	a.EnvironmentVersion, a.ControlURL = &v, os.Getenv("KABIRO_ENVIRONMENT_CONTROL_URL")
	deadline := 3 * time.Second
	if os.Getenv("KABIRO_ENVIRONMENT_PROXY_CASE") == "caller-deadline" {
		deadline = 80 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	defer cancel()
	started := time.Now()
	entry := nativeProjectServiceFixture()
	entry.Assignment, entry.EntryToken = a, "owned-environment-capability"
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	env, err := readNativeProjectEnvironment(ctx, entry, "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31", client)
	success := os.Getenv("KABIRO_ENVIRONMENT_PROXY_EXPECT") == "success"
	checkf(t, (err == nil) == success, "environment read: %v", err)
	check(t, err == nil || (!strings.Contains(err.Error(), "owned-environment-capability") && !strings.Contains(err.Error(), "secret-do-not-disclose")), "failure disclosed private data")
	check(t, !success || (env.Version == v && len(env.Bundle.Variables) == 1 && env.Bundle.Variables[0].Value == "owned-value"), "retried read lost pinned environment")
	check(t, success || time.Since(started) <= time.Second, "permanent failure or caller cancellation was retried")
}

func TestRuntimeEnvironmentRetriesOnlyTransientReadFailuresThroughTLSProxy(t *testing.T) {
	for _, sc := range []struct {
		name               string
		proxyStatus        int
		originStatus       int
		host               string
		success            bool
		connects, requests int32
	}{
		{"tinyproxy-dns", 500, 0, "example.com", true, 2, 1},
		{"proxy-dns-500", 500, 0, "example.com", true, 2, 1},
		{"proxy-dns-502", 502, 0, "example.com", true, 2, 1},
		{"origin-unavailable", 0, 503, "example.com", true, 1, 2},
		{"origin-bad-gateway", 0, 502, "example.com", true, 1, 2},
		{"origin-gateway-timeout", 0, 504, "example.com", true, 1, 2},
		{"proxy-denied", 403, 0, "example.com", false, 1, 0},
		{"proxy-authentication", 407, 0, "example.com", false, 1, 0},
		{"origin-denied", 0, 403, "example.com", false, 1, 1},
		{"origin-unauthenticated", 0, 401, "example.com", false, 1, 1},
		{"wrong-serving-name", 0, 0, "wrong.kabiro.invalid", false, 1, 0},
		{"untrusted-ca", 0, 0, "example.com", false, 1, 0},
		{"origin-not-found", 0, 404, "example.com", false, 1, 1},
		{"wrong-version", 0, 0, "example.com", false, 1, 1},
		{"invalid-response", 0, 0, "example.com", false, 1, 1},
		{"redirect", 0, 307, "example.com", false, 1, 1},
		{"caller-deadline", 0, 503, "example.com", false, 1, 1},
	} {
		t.Run(sc.name, func(t *testing.T) {
			var connects, requests atomic.Int32
			target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempt := requests.Add(1)
				if r.Method != http.MethodGet || r.URL.Path != "/internal/runtime-environment/"+validAssignment().RuntimeAttemptID ||
					r.Header.Get("Authorization") != "Bearer owned-environment-capability" || r.Header.Get("X-Kabiro-Runtime-Generation") != "1" ||
					r.Header.Get("X-Kabiro-Runtime-Actor-UID") != "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31" || r.Header.Get("X-Kabiro-Runtime-Container") != "database" {
					t.Error("environment read changed authority/identity")
					w.WriteHeader(403)
					return
				}
				if sc.originStatus != 0 && (attempt == 1 || !sc.success) {
					w.Header().Set("Location", "https://foreign.kabiro.invalid/secret-do-not-disclose")
					w.WriteHeader(sc.originStatus)
					w.Write([]byte("secret-do-not-disclose"))
					return
				}
				if sc.name == "invalid-response" {
					w.Write([]byte("secret-do-not-disclose"))
					return
				}
				ver := uint64(3)
				if sc.name == "wrong-version" {
					ver++
				}
				json.NewEncoder(w).Encode(runtimeEnvironment{Version: ver, Bundle: environmentBundle{Variables: []environmentVariable{{Name: "API_KEY", Value: "owned-value", Runtime: true}}}})
			}))
			defer target.Close()
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempt := connects.Add(1)
				if r.Method != http.MethodConnect || r.Host != sc.host+":443" || r.Header.Get("Authorization") != "" {
					t.Error("proxy received changed destination or origin capability")
					w.WriteHeader(403)
					return
				}
				if sc.proxyStatus != 0 && (attempt == 1 || !sc.success) {
					if sc.name == "tinyproxy-dns" {
						if client, _, err := w.(http.Hijacker).Hijack(); err == nil {
							defer client.Close()
							io.WriteString(client, "HTTP/1.0 500 Unable to connect\r\nConnection: close\r\n\r\nsecret-do-not-disclose")
						}
						return
					}
					w.WriteHeader(sc.proxyStatus)
					w.Write([]byte("secret-do-not-disclose"))
					return
				}
				up, err := net.Dial("tcp", target.Listener.Addr().String())
				if err != nil {
					t.Error(err)
					return
				}
				defer up.Close()
				client, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				defer client.Close()
				io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
				done := make(chan struct{})
				go func() { io.Copy(up, client); close(done) }()
				io.Copy(client, up)
				client.Close()
				<-done
			}))
			defer proxy.Close()
			dir := t.TempDir()
			ca := filepath.Join(dir, "ca.pem")
			var trust []byte
			if sc.name != "untrusted-ca" {
				trust = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: target.Certificate().Raw})
			}
			must(t, os.WriteFile(ca, trust, 0600))
			cmd := exec.Command(os.Args[0], "-test.run=^TestRuntimeEnvironmentProxySubprocess$")
			for _, v := range os.Environ() {
				name := strings.SplitN(v, "=", 2)[0]
				if !strings.Contains(strings.ToLower(name), "proxy") && name != "SSL_CERT_FILE" && name != "SSL_CERT_DIR" && !strings.HasPrefix(name, "KABIRO_ENVIRONMENT_") {
					cmd.Env = append(cmd.Env, v)
				}
			}
			cmd.Env = append(cmd.Env, "KABIRO_ENVIRONMENT_PROXY_TEST=1", "KABIRO_ENVIRONMENT_PROXY_CASE="+sc.name,
				"KABIRO_ENVIRONMENT_PROXY_EXPECT="+map[bool]string{false: "failure", true: "success"}[sc.success],
				"KABIRO_ENVIRONMENT_CONTROL_URL=wss://"+sc.host+"/internal/runtime-connect",
				"SSL_CERT_FILE="+ca, "SSL_CERT_DIR="+dir, "HTTPS_PROXY="+proxy.URL, "HTTP_PROXY="+proxy.URL, "NO_PROXY=")
			out, err := cmd.CombinedOutput()
			checkf(t, err == nil, "environment subprocess: %v\n%s", err, out)
			checkf(t, connects.Load() == sc.connects && requests.Load() == sc.requests, "CONNECTs=%d reads=%d want %d/%d", connects.Load(), requests.Load(), sc.connects, sc.requests)
		})
	}
}

func TestAssignmentOmitsPrivateRuntimeEnvironmentFromSavedMetadata(t *testing.T) {
	a := validAssignment()
	a.RuntimeEnvironment = map[string]string{"APP_TOKEN": "owned-secret\nvalue"}
	encoded, err := json.Marshal(a)
	check(t, err == nil && !strings.Contains(string(encoded), "owned-secret") && !strings.Contains(string(encoded), "APP_TOKEN"), "Runtime values entered metadata")
}

func TestSourceGitKeepsPublicTrustWithoutCredentialLeaks(t *testing.T) {
	for k, v := range map[string]string{"GIT_SSL_CAINFO": "/owned/admitted-ca", "GIT_SSL_NO_VERIFY": "true", "DOCKER_AUTH_CONFIG": "private-registry-credentials", "KABIRO_CONNECTOR_TOKEN": "private-parent-capability"} {
		t.Setenv(k, v)
	}
	env := strings.Join(hardenedGitCommand(t.Context(), "", nil, "ls-remote", "https://forge.kabiro/project.git").Env, "\n")
	check(t, strings.Contains(env, "GIT_SSL_CAINFO=/owned/admitted-ca"), "Source Git discarded public trust")
	for _, f := range []string{"GIT_SSL_NO_VERIFY=", "DOCKER_AUTH_CONFIG=", "KABIRO_CONNECTOR_TOKEN=", "private-"} {
		checkf(t, !strings.Contains(env, f), "Source Git inherited %s", f)
	}
}

func TestNativeProjectEntryKeepsOnlyItsOwnExecutionAuthority(t *testing.T) {
	entry := nativeProjectServiceFixture()
	encode := func(v nativeProject) string { b, err := json.Marshal(v); must(t, err); return string(b) }
	_, err := decodeNativeProject(encode(entry))
	must(t, err)
	for _, mutate := range []func(*nativeProject){
		func(p *nativeProject) { p.ChildToken = "must-not-reach-service" },
		func(p *nativeProject) { p.Assignment.RepositoryURL = "https://kabiro.example/private-source" },
		func(p *nativeProject) { p.Assignment.ControlURL = "ws://kabiro.example/internal/runtime-connect" },
		func(p *nativeProject) { p.Assignment.EnvironmentVersion = nil },
		func(p *nativeProject) { p.Assignment.WorkspaceFolder = "/another-container" },
		func(p *nativeProject) { p.Container = "../work" },
		func(p *nativeProject) { p.Command = nil },
		func(p *nativeProject) { p.Command = []string{"postgres", "\x00"} },
	} {
		cur := entry
		mutate(&cur)
		_, err := decodeNativeProject(encode(cur))
		check(t, err != nil, "foreign or invalid service authority accepted")
	}
	_, err = decodeNativeProject(encode(entry) + " {}")
	check(t, err != nil, "trailing bootstrap data accepted")
	work := entry
	work.Container, work.Command, work.ChildToken, work.Assignment = "work", nil, "owned-child", validAssignment()
	work.Assignment.ControlURL, work.Assignment.EnvironmentVersion = entry.Assignment.ControlURL, entry.Assignment.EnvironmentVersion
	_, err = decodeNativeProject(encode(work))
	must(t, err)
}

func TestNativeProjectWaitsForItsExactSourceAdmissionWithoutCredentials(t *testing.T) {
	entry := nativeProjectServiceFixture()
	const actorUID = "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31"
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/internal/runtime-environment/owned-attempt" ||
			r.Header.Get("Authorization") != "Bearer owned-entry" || r.Header.Get("X-Kabiro-Runtime-Generation") != "2" ||
			r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID || r.Header.Get("X-Kabiro-Runtime-Container") != "database" {
			t.Error("native entry lost Actor/container binding")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		json.NewEncoder(w).Encode(runtimeEnvironment{Version: 7, Bundle: environmentBundle{Variables: []environmentVariable{{Name: "DATABASE_URL", Value: "owned-runtime", Runtime: true}}}})
	}))
	defer srv.Close()
	entry.Assignment.ControlURL = strings.Replace(srv.URL, "https://", "wss://", 1) + "/internal/runtime-connect"
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	got, err := readNativeProjectEnvironment(ctx, entry, actorUID, srv.Client())
	checkf(t, err == nil && calls.Load() == 2 && len(got.Bundle.Variables) == 1, "native admission mismatch: %+v %v", got, err)
}

func TestNativeProjectRejectsNonRuntimeAndTransportAuthority(t *testing.T) {
	entry := nativeProjectServiceFixture()
	for _, body := range []string{
		`{"version":7,"bundle":{"variables":[{"name":"DISABLED","value":"secret","runtime":false}]}}`,
		`{"version":7,"bundle":{"variables":[{"name":"HTTPS_PROXY","value":"foreign","runtime":true}]}}`,
		`{"version":7,"bundle":{"variables":[{"name":"ATE_TOKEN","value":"foreign","runtime":true}]}}`,
		`{"version":7,"bundle":{"variables":[{"name":"APP_TOKEN","value":"owned","runtime":true,"verification":false,"build":false}]}}`,
		`{"version":7,"bundle":{"variables":[],"registries":[]}}`,
	} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(body))
		}))
		entry.Assignment.ControlURL = strings.Replace(srv.URL, "https://", "wss://", 1)
		_, err := readNativeProjectEnvironment(t.Context(), entry, "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31", srv.Client())
		srv.Close()
		check(t, err != nil, "Project received non-runtime or retired authority")
	}
}

func TestNativeProjectV2DecodeAndDynamicByActorEnvironment(t *testing.T) {
	workRaw := `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"entry-work-v2","kabiroCA":"ca-pem","workspaceFolder":"/workspace/project","preparation":{"command":["bun","install"]}}`
	workEntry, err := decodeNativeProject(workRaw)
	must(t, err)
	check(t, workEntry.Version == 2 && workEntry.ProjectID == "proj-alpha" && workEntry.Container == "work" && workEntry.Preparation != nil, "v2 work decode mismatch")

	svcRaw := `{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"entry-pg-v2","kabiroCA":"ca-pem","command":["postgres","-c","listen_addresses=127.0.0.1"]}`
	svcEntry, err := decodeNativeProject(svcRaw)
	must(t, err)
	check(t, svcEntry.Version == 2 && svcEntry.Container == "postgres" && len(svcEntry.Command) == 3, "v2 service decode mismatch")

	for _, bad := range []struct {
		name, raw string
	}{
		{"unsupported-version", `{"version":3,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`},
		{"unknown-v1-field-in-v2", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project","childToken":"forbidden"}`},
		{"public-ws-scheme", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"ws://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`},
		{"work-missing-workspace", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok"}`},
		{"work-with-command", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project","command":["sh"]}`},
		{"service-with-prep", `{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","command":["postgres"],"preparation":{"command":["echo"]}}`},
		{"trailing-json", workRaw + " {}"},
	} {
		t.Run(bad.name, func(t *testing.T) {
			_, err := decodeNativeProject(bad.raw)
			check(t, err != nil, "invalid v2 native project accepted")
		})
	}

	const actorUID = "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31"
	envVersion := uint64(3)
	a := validAssignment()
	a.RepositoryIdentity = "proj-alpha"
	a.EnvironmentVersion = &envVersion
	a.WorkspaceFolder = "/workspace/project"
	a.RemoteWorkspaceFolder = "/workspace/project"
	a.Processes = []Process{{Name: "app", Command: []string{"bun", "run", "dev"}}}

	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/internal/runtime-environment/by-actor" ||
			r.Header.Get("Authorization") != "Bearer entry-work-v2" ||
			r.Header.Get("X-Kabiro-Project-ID") != "proj-alpha" ||
			r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID ||
			r.Header.Get("X-Kabiro-Runtime-Container") != "work" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{
			Environment: runtimeEnvironment{
				Version: envVersion,
				Bundle:  environmentBundle{Variables: []environmentVariable{{Name: "APP_ENV", Value: "preview", Runtime: true}}},
			},
			Assignment: a,
			ChildToken: "dynamic-child-token",
		})
	}))
	defer srv.Close()

	workEntry.ControlURL = strings.Replace(srv.URL, "https://", "wss://", 1) + "/internal/runtime-connect"
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	got, err := readNativeProjectEnvironmentByActor(ctx, workEntry, actorUID, srv.Client())
	must(t, err)
	check(t, calls.Load() == 2 && got.ChildToken == "dynamic-child-token" && got.Assignment.RuntimeAttemptID == a.RuntimeAttemptID && len(got.Environment.Bundle.Variables) == 1, "by-actor response mismatch")

	// Reject service container receiving a childToken.
	badSvcSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{
			Environment: runtimeEnvironment{Version: 1},
			ChildToken:  "forbidden-service-child-token",
		})
	}))
	defer badSvcSrv.Close()
	svcEntry.ControlURL = strings.Replace(badSvcSrv.URL, "https://", "wss://", 1)
	_, err = readNativeProjectEnvironmentByActor(ctx, svcEntry, actorUID, badSvcSrv.Client())
	check(t, err != nil, "service container accepted childToken from by-actor")
}
