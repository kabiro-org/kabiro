package connector

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/terminal"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestFailedRecoveryReadDoesNotPoisonAgentAdmission(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			var seen []string
			a := testutil.ValidAssignment()
			a.Channels = []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/health"}}
			rt := &childRuntime{assignment: a, agentRequests: make(chan func(), 16), httpClient: &http.Client{Transport: testutil.RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				seen = append(seen, r.Method+" "+r.URL.Path)
				if len(seen) == 1 {
					return nil, fmt.Errorf("owned pre-header response loss")
				}
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{"data":[],"hasMore":false}`))}, nil
			})}}
			path := map[string]string{http.MethodGet: "/api/session/owned/inbox", http.MethodPost: "/api/session/owned/prompt"}[method]
			for _, msg := range []protocol.Message{{StreamID: "lost", Channel: "agent", Method: method, Path: path}, {StreamID: "retry", Channel: "agent", Method: http.MethodGet, Path: "/api/session/owned/inbox"}, {StreamID: "later", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"}} {
				rt.startHTTPRequest(context.Background(), msg)
				select {
				case fn := <-rt.agentRequests:
					fn()
				case <-time.After(time.Second):
					t.Fatal("recovery request did not enter ordered queue")
				}
			}
			if method == http.MethodGet {
				testutil.Checkf(t, !rt.agentUncertain && len(seen) == 3, "failed read blocked recovery: uncertain=%v seen=%v", rt.agentUncertain, seen)
			} else {
				testutil.Checkf(t, rt.agentUncertain && len(seen) == 2 && seen[1] == "GET /api/session/owned/inbox", "unknown mutation policy mismatch: uncertain=%v seen=%v", rt.agentUncertain, seen)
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
			a := testutil.ValidAssignment()
			a.Channels = []protocol.Channel{{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:1", HealthPath: "/health"}}
			rt := &childRuntime{assignment: a, agentRequests: make(chan func(), 16), httpClient: &http.Client{Transport: testutil.RoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodGet {
					close(entered)
					<-r.Context().Done()
					close(cancelled)
					return nil, r.Context().Err()
				}
				close(interrupted)
				return &http.Response{StatusCode: http.StatusNoContent, Header: make(http.Header), Body: http.NoBody}, nil
			})}}
			rt.managers.terminals = terminal.NewManager(ctx, a, func(protocol.Message) error { return nil }, nil)
			defer rt.managers.terminals.CloseAll()
			done := make(chan struct{})
			go func() { rt.forwardAgentRequests(ctx); close(done) }()
			defer func() { cancel(); testutil.AwaitSig(t, done, time.Second, "read observer did not stop") }()
			rt.startHTTPRequest(ctx, protocol.Message{StreamID: "history", Channel: "agent", Method: http.MethodGet, Path: "/api/session/owned/message?limit=100"})
			testutil.AwaitSig(t, entered, time.Second, "history did not reach upstream")
			if loss == "stream-close" {
				rt.closeStream("history")
			} else {
				rt.disconnectStreams()
			}
			rt.startHTTPRequest(ctx, protocol.Message{StreamID: "stop", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"})
			testutil.AwaitSig(t, cancelled, time.Second, "detached read occupied queue")
			testutil.AwaitSig(t, interrupted, time.Second, "detached read blocked Stop")
			testutil.Check(t, !rt.agentUncertain, "read cancellation poisoned Agent admission")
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

			control, peers := startHelloPeerServer(t)
			ctx, cancel := context.WithCancel(context.Background())
			a := testutil.ValidAssignment()
			a.WorkspaceFolder, a.ControlURL = t.TempDir(), testutil.WSURL(control)
			a.Channels = []protocol.Channel{{Name: "agent", Kind: "agent", Target: app.URL, HealthPath: "/health"}}
			runRes := startChild(t, ctx, a, "owned-test-token")
			defer func() {
				releasePrompt()
				cancel()
				testutil.AwaitErr(t, runRes, 5*time.Second, "child did not stop")
			}()

			p := <-peers
			p.send(t, protocol.Message{Type: "http-request", StreamID: "prompt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/prompt"})
			testutil.AwaitSig(t, entered, 3*time.Second, "prompt did not reach upstream")
			switch loss {
			case "reconnect":
				testutil.Must(t, p.conn.Close())
				p = <-peers
			case "stream-close":
				p.send(t, protocol.Message{Type: "stream-close", StreamID: "prompt"})
			}
			exerciseHeldAgentAdmission(t, p, interrupts, releasePrompt, loss == "lost-response", history)
		})
	}
}

func exerciseHeldAgentAdmission(t *testing.T, p controlPeer, interrupts <-chan bool, release func(), uncertain, history bool) {
	t.Helper()
	defer release()
	proof := protocol.Message{Type: "http-request", StreamID: "interrupt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"}
	wantStatus := http.StatusNoContent
	if history {
		proof.Method, proof.Path, wantStatus = http.MethodGet, "/api/session/owned/inbox", http.StatusOK
	}
	p.send(t, proof)
	p.send(t, protocol.Message{Type: "http-request", StreamID: "health", Channel: "agent", Method: http.MethodGet, Path: "/health"})

	var errMsg string
	var acked, ended bool
	var status int
	p.waitMsg(t, func(msg protocol.Message) bool {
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
		return msg.StreamID == "health" && msg.Type == "stream-end"
	})

	if uncertain {
		if history {
			testutil.Checkf(t, errMsg == "", "uncertain mutation blocked recovery read: %s", errMsg)
			if !ended {
				rem := readHTTPMessages(t, p.msgs, "interrupt")
				testutil.Checkf(t, rem.errMsg == "", "uncertain mutation blocked recovery read: %s", rem.errMsg)
				if rem.status != 0 {
					acked, status = true, rem.status
				}
			}
			testutil.Checkf(t, acked && status == wantStatus, "recovery read returned status %d (acked=%v)", status, acked)
			select {
			case <-interrupts:
			case <-time.After(time.Second):
				t.Fatal("recovery read did not reach upstream inbox")
			}
			follow := p.httpRequest(t, protocol.Message{StreamID: "follow-up-interrupt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/interrupt"})
			testutil.Checkf(t, follow.status == 0 && strings.Contains(follow.errMsg, "uncertain"), "follow-up mutation not rejected as uncertain: %+v", follow)
		} else {
			testutil.Check(t, !acked, "unknown admission permitted interrupt acknowledgement")
			if errMsg == "" {
				rem := readHTTPMessages(t, p.msgs, "interrupt")
				testutil.Checkf(t, rem.status == 0 && rem.errMsg != "", "unknown admission permitted interrupt: %+v", rem)
				errMsg = rem.errMsg
			}
			testutil.Checkf(t, strings.Contains(errMsg, "uncertain"), "uncertain admission not explained: %s", errMsg)
		}
		testutil.Check(t, len(interrupts) == 0, "unknown admission reached upstream interrupt")
		return
	}

	select {
	case early := <-interrupts:
		testutil.Check(t, !early, "interrupt acknowledged before prior prompt admission")
		t.Fatal("held prompt was unexpectedly admitted")
	case <-time.After(100 * time.Millisecond):
	}
	release()
	select {
	case early := <-interrupts:
		testutil.Check(t, !early, "interrupt overtook prompt admission")
	case <-time.After(3 * time.Second):
		t.Fatal("interrupt did not follow completed admission")
	}
	if !ended {
		rem := readHTTPMessages(t, p.msgs, "interrupt")
		testutil.Checkf(t, rem.errMsg == "" && (rem.status == 0 || rem.status == wantStatus), "interrupt failed: %+v", rem)
	}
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

	srv, peers := startHelloPeerServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := testutil.ValidAssignment()
	a.WorkspaceFolder, a.ControlURL = t.TempDir(), testutil.WSURL(srv)
	a.Channels = []protocol.Channel{{Name: "agent", Kind: "agent", Target: app.URL, HealthPath: "/health"}}
	res := startChild(t, ctx, a, "owned-test-token")
	p := <-peers
	p.send(t, protocol.Message{Type: "http-request", StreamID: "held-prompt", Channel: "agent", Method: http.MethodPost, Path: "/api/session/owned/prompt"})
	testutil.AwaitSig(t, entered, 3*time.Second, "held admission did not reach upstream")
	cancel()
	testutil.AwaitErr(t, res, 3*time.Second, "child did not join held Agent observer")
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
	deadline := 3 * time.Second
	if os.Getenv("KABIRO_ENVIRONMENT_PROXY_CASE") == "caller-deadline" {
		deadline = 80 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	defer cancel()
	started := time.Now()
	entry := nativeProjectServiceFixture()
	entry.ControlURL, entry.EntryToken = os.Getenv("KABIRO_ENVIRONMENT_CONTROL_URL"), "owned-environment-capability"
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := readNativeProjectEnvironmentByActor(ctx, entry, "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31", client)
	success := os.Getenv("KABIRO_ENVIRONMENT_PROXY_EXPECT") == "success"
	testutil.Checkf(t, (err == nil) == success, "environment read: %v", err)
	testutil.Check(t, err == nil || (!strings.Contains(err.Error(), "owned-environment-capability") && !strings.Contains(err.Error(), "secret-do-not-disclose")), "failure disclosed private data")
	testutil.Check(t, !success || (resp.Environment.Version == 3 && len(resp.Environment.Bundle.Variables) == 1 && resp.Environment.Bundle.Variables[0].Value == "owned-value"), "retried read lost pinned environment")
	testutil.Check(t, success || time.Since(started) <= time.Second, "permanent failure or caller cancellation was retried")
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
		{"wrong-version", 0, 0, "example.com", false, 1, 1},
		{"invalid-response", 0, 0, "example.com", false, 1, 1},
		{"redirect", 0, 307, "example.com", false, 1, 1},
		{"caller-deadline", 0, 503, "example.com", false, 1, 1},
	} {
		t.Run(sc.name, func(t *testing.T) {
			var connects, requests atomic.Int32
			target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempt := requests.Add(1)
				if r.Method != http.MethodGet || r.URL.Path != "/internal/runtime-environment/by-actor" ||
					r.Header.Get("Authorization") != "Bearer owned-environment-capability" || r.Header.Get("X-Kabiro-Project-ID") != "proj-alpha" ||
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
				ver, expected := uint64(3), uint64(3)
				if sc.name == "wrong-version" {
					ver++
				}
				json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{
					Environment: procutil.RuntimeEnvironment{Version: ver, Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{{Name: "API_KEY", Value: "owned-value", Runtime: true}}}},
					Assignment:  protocol.Assignment{EnvironmentVersion: &expected},
				})
			}))
			defer target.Close()
			proxy := testutil.StartCONNECTProxy(t, target.Listener.Addr().String(), func(w http.ResponseWriter, r *http.Request) bool {
				attempt := connects.Add(1)
				if r.Host != sc.host+":443" {
					t.Error("proxy received changed destination")
					w.WriteHeader(http.StatusForbidden)
					return true
				}
				if sc.proxyStatus != 0 && (attempt == 1 || !sc.success) {
					if sc.name == "tinyproxy-dns" {
						if client, _, err := w.(http.Hijacker).Hijack(); err == nil {
							defer client.Close()
							io.WriteString(client, "HTTP/1.0 500 Unable to connect\r\nConnection: close\r\n\r\nsecret-do-not-disclose")
						}
						return true
					}
					w.WriteHeader(sc.proxyStatus)
					w.Write([]byte("secret-do-not-disclose"))
					return true
				}
				return false
			})
			dir := t.TempDir()
			ca := filepath.Join(dir, "ca.pem")
			var trust []byte
			if sc.name != "untrusted-ca" {
				trust = testutil.CertPEM(target.Certificate())
			}
			testutil.Must(t, os.WriteFile(ca, trust, 0600))
			testutil.RunTestSubprocess(t, "TestRuntimeEnvironmentProxySubprocess",
				[]string{"SSL_CERT_FILE", "SSL_CERT_DIR"}, []string{"KABIRO_ENVIRONMENT_"},
				"KABIRO_ENVIRONMENT_PROXY_TEST=1", "KABIRO_ENVIRONMENT_PROXY_CASE="+sc.name,
				"KABIRO_ENVIRONMENT_PROXY_EXPECT="+map[bool]string{false: "failure", true: "success"}[sc.success],
				"KABIRO_ENVIRONMENT_CONTROL_URL=wss://"+sc.host+"/internal/runtime-connect",
				"SSL_CERT_FILE="+ca, "SSL_CERT_DIR="+dir, "HTTPS_PROXY="+proxy.URL, "HTTP_PROXY="+proxy.URL, "NO_PROXY=",
			)
			testutil.Checkf(t, connects.Load() == sc.connects && requests.Load() == sc.requests, "CONNECTs=%d reads=%d want %d/%d", connects.Load(), requests.Load(), sc.connects, sc.requests)
		})
	}
}

func TestAssignmentOmitsPrivateRuntimeEnvironmentFromSavedMetadata(t *testing.T) {
	a := testutil.ValidAssignment()
	a.RuntimeEnvironment = map[string]string{"APP_TOKEN": "owned-secret\nvalue"}
	encoded, err := json.Marshal(a)
	testutil.Check(t, err == nil && !strings.Contains(string(encoded), "owned-secret") && !strings.Contains(string(encoded), "APP_TOKEN"), "Runtime values entered metadata")
}

func TestSourceGitKeepsPublicTrustWithoutCredentialLeaks(t *testing.T) {
	for k, v := range map[string]string{"GIT_SSL_CAINFO": "/owned/admitted-ca", "GIT_SSL_NO_VERIFY": "true", "DOCKER_AUTH_CONFIG": "private-registry-credentials", "KABIRO_CONNECTOR_TOKEN": "private-parent-capability"} {
		t.Setenv(k, v)
	}
	env := strings.Join(gitops.HardenedGitCommand(t.Context(), "", nil, "ls-remote", "https://forge.kabiro/project.git").Env, "\n")
	testutil.Check(t, strings.Contains(env, "GIT_SSL_CAINFO=/owned/admitted-ca"), "Source Git discarded public trust")
	for _, f := range []string{"GIT_SSL_NO_VERIFY=", "DOCKER_AUTH_CONFIG=", "KABIRO_CONNECTOR_TOKEN=", "private-"} {
		testutil.Checkf(t, !strings.Contains(env, f), "Source Git inherited %s", f)
	}
}

func TestNativeProjectRejectsNonRuntimeAndTransportAuthority(t *testing.T) {
	entry := nativeProjectServiceFixture()
	for _, body := range []string{
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"DISABLED","value":"secret","runtime":false}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"HTTPS_PROXY","value":"foreign","runtime":true}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"ATE_TOKEN","value":"foreign","runtime":true}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"APP_TOKEN","value":"owned","runtime":true,"verification":false,"build":false}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[],"registries":[]}},"assignment":{"environmentVersion":7}}`,
	} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(body))
		}))
		entry.ControlURL = strings.Replace(srv.URL, "https://", "wss://", 1)
		_, err := readNativeProjectEnvironmentByActor(t.Context(), entry, "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31", srv.Client())
		srv.Close()
		testutil.Check(t, err != nil, "Project received non-runtime or retired authority")
	}
}

func TestNativeProjectV2DecodeAndDynamicByActorEnvironment(t *testing.T) {
	workRaw := `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"entry-work-v2","kabiroCA":"ca-pem","workspaceFolder":"/workspace/project","preparation":{"command":["bun","install"]}}`
	workEntry, err := decodeNativeProject(workRaw)
	testutil.Must(t, err)
	testutil.Check(t, workEntry.Version == 2 && workEntry.ProjectID == "proj-alpha" && workEntry.Container == "work" && workEntry.Preparation != nil, "v2 work decode mismatch")

	svcRaw := `{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"entry-pg-v2","kabiroCA":"ca-pem","command":["postgres","-c","listen_addresses=127.0.0.1"]}`
	svcEntry, err := decodeNativeProject(svcRaw)
	testutil.Must(t, err)
	testutil.Check(t, svcEntry.Version == 2 && svcEntry.Container == "postgres" && len(svcEntry.Command) == 3, "v2 service decode mismatch")

	for _, bad := range []struct{ name, raw string }{
		{"retired-v1", `{"version":1,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`},
		{"unsupported-version", `{"version":3,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`},
		{"unknown-v1-field-in-v2", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project","childToken":"forbidden"}`},
		{"public-ws-scheme", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"ws://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`},
		{"invalid-container", `{"version":2,"projectId":"proj-alpha","container":"../work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","command":["postgres"]}`},
		{"null-byte-command", `{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","command":["postgres","\u0000"]}`},
		{"work-missing-workspace", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok"}`},
		{"work-with-command", `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project","command":["sh"]}`},
		{"service-with-prep", `{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","command":["postgres"],"preparation":{"command":["echo"]}}`},
		{"trailing-json", workRaw + " {}"},
	} {
		t.Run(bad.name, func(t *testing.T) {
			_, err := decodeNativeProject(bad.raw)
			testutil.Check(t, err != nil, "invalid v2 native project accepted")
		})
	}

	const actorUID = "4b7c2d91-3e8a-4f5b-9c1d-2a6e8f0b1c3d"
	envVersion := uint64(3)
	a := testutil.ValidAssignment()
	a.RepositoryIdentity, a.EnvironmentVersion, a.WorkspaceFolder = "proj-alpha", &envVersion, "/workspace/project"
	a.Processes = []protocol.Process{{Name: "app", Command: []string{"bun", "run", "dev"}}}

	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/internal/runtime-environment/by-actor" ||
			r.Header.Get("Authorization") != "Bearer entry-work-v2" || r.Header.Get("X-Kabiro-Project-ID") != "proj-alpha" ||
			r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID || r.Header.Get("X-Kabiro-Runtime-Container") != "work" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusConflict)
			return
		}
		json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{
			Environment: procutil.RuntimeEnvironment{Version: envVersion, Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{{Name: "APP_ENV", Value: "preview", Runtime: true}}}},
			Assignment:  a, ChildToken: "dynamic-child-token",
		})
	}))
	defer srv.Close()

	workEntry.ControlURL = strings.Replace(srv.URL, "https://", "wss://", 1) + "/internal/runtime-connect"
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	got, err := readNativeProjectEnvironmentByActor(ctx, workEntry, actorUID, srv.Client())
	testutil.Must(t, err)
	testutil.Check(t, calls.Load() == 2 && got.ChildToken == "dynamic-child-token" && got.Assignment.RuntimeAttemptID == a.RuntimeAttemptID && len(got.Environment.Bundle.Variables) == 1, "by-actor response mismatch")

	badSvcSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{Environment: procutil.RuntimeEnvironment{Version: 1}, ChildToken: "forbidden-service-child-token"})
	}))
	defer badSvcSrv.Close()
	svcEntry.ControlURL = strings.Replace(badSvcSrv.URL, "https://", "wss://", 1)
	_, err = readNativeProjectEnvironmentByActor(ctx, svcEntry, actorUID, badSvcSrv.Client())
	testutil.Check(t, err != nil, "service container accepted childToken from by-actor")
}
