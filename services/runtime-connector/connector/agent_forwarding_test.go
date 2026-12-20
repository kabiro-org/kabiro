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
	"sync/atomic"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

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
	resp, err := readNativeProjectEnvironmentByActor(ctx, entry, "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31", &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }})
	success := os.Getenv("KABIRO_ENVIRONMENT_PROXY_EXPECT") == "success"
	check(t, (err == nil) == success && (err == nil || (!strings.Contains(err.Error(), "owned-environment-capability") && !strings.Contains(err.Error(), "secret-do-not-disclose"))) &&
		(!success || (resp.Environment.Version == 3 && len(resp.Environment.Bundle.Variables) == 1 && resp.Environment.Bundle.Variables[0].Value == "owned-value")) &&
		(success || time.Since(started) <= time.Second), err)
}

func TestAgentForwardingProxyRetryAndNativeProjectV2(t *testing.T) {
	// Direct Agent HTTP forwarding.
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(204)
		} else if r.URL.Path == "/api/session/owned/prompt" {
			fmt.Fprint(w, `{"ok":true}`)
		} else {
			http.NotFound(w, r)
		}
	}))
	defer app.Close()
	control, peers := startHelloPeerServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	a := testutil.ValidAssignment()
	a.WorkspaceFolder, a.ControlURL, a.Channels = t.TempDir(), testutil.WSURL(control), []protocol.Channel{{Name: "agent", Kind: "agent", Target: app.URL, HealthPath: "/health"}}
	runRes := startChild(t, ctx, a, "owned-test-token")
	p := <-peers
	resp := p.httpRequest(t, protocol.Message{StreamID: "prompt-1", Channel: "agent", Method: "POST", Path: "/api/session/owned/prompt"})
	cancel()
	testutil.AwaitErr(t, runRes, 5*time.Second, "child stop")
	check(t, resp.errMsg == "" && resp.status == 200 && resp.body == `{"ok":true}`, resp)

	// Assignment metadata redaction & Source Git public trust isolation.
	aEnv := testutil.ValidAssignment()
	aEnv.RuntimeEnvironment = map[string]string{"APP_TOKEN": "owned-secret\nvalue"}
	enc, err := json.Marshal(aEnv)
	check(t, err == nil && !strings.Contains(string(enc), "owned-secret") && !strings.Contains(string(enc), "APP_TOKEN"), "metadata leak")
	for k, v := range map[string]string{"GIT_SSL_CAINFO": "/owned/admitted-ca", "GIT_SSL_NO_VERIFY": "true", "DOCKER_AUTH_CONFIG": "private-registry-credentials", "KABIRO_CONNECTOR_TOKEN": "private-parent-capability"} {
		t.Setenv(k, v)
	}
	gitEnv := strings.Join(gitops.HardenedGitCommand(t.Context(), "", nil, "ls-remote", "https://forge.kabiro/project.git").Env, "\n")
	check(t, strings.Contains(gitEnv, "GIT_SSL_CAINFO=/owned/admitted-ca") && !strings.Contains(gitEnv, "GIT_SSL_NO_VERIFY=") && !strings.Contains(gitEnv, "DOCKER_AUTH_CONFIG=") && !strings.Contains(gitEnv, "KABIRO_CONNECTOR_TOKEN=") && !strings.Contains(gitEnv, "private-"), "git env")

	// Reject non-runtime/transport authority.
	entry := nativeProjectServiceFixture()
	for _, body := range []string{
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"DISABLED","value":"secret","runtime":false}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"HTTPS_PROXY","value":"foreign","runtime":true}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"ATE_TOKEN","value":"foreign","runtime":true}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[{"name":"APP_TOKEN","value":"owned","runtime":true,"verification":false,"build":false}]}},"assignment":{"environmentVersion":7}}`,
		`{"environment":{"version":7,"bundle":{"variables":[],"registries":[]}},"assignment":{"environmentVersion":7}}`,
	} {
		s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(body))
		}))
		entry.ControlURL = strings.Replace(s.URL, "https://", "wss://", 1)
		_, err := readNativeProjectEnvironmentByActor(t.Context(), entry, "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31", s.Client())
		s.Close()
		check(t, err != nil, body)
	}

	// V2 decode & dynamic by-actor environment.
	workRaw := `{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"entry-work-v2","kabiroCA":"ca-pem","workspaceFolder":"/workspace/project","preparation":{"command":["bun","install"]}}`
	svcRaw := `{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"entry-pg-v2","kabiroCA":"ca-pem","command":["postgres","-c","listen_addresses=127.0.0.1"]}`
	workEntry, eW := decodeNativeProject(workRaw)
	svcEntry, eS := decodeNativeProject(svcRaw)
	check(t, eW == nil && workEntry.Version == 2 && workEntry.Preparation != nil && eS == nil && svcEntry.Container == "postgres" && len(svcEntry.Command) == 3, eW, eS)
	for _, bad := range []string{
		`{"version":1,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`,
		`{"version":3,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`,
		`{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project","childToken":"forbidden"}`,
		`{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"ws://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project"}`,
		`{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok"}`,
		`{"version":2,"projectId":"proj-alpha","container":"work","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","workspaceFolder":"/workspace/project","command":["sh"]}`,
		`{"version":2,"projectId":"proj-alpha","container":"postgres","controlUrl":"wss://kabiro.example/internal/runtime-connect","entryToken":"tok","command":["postgres"],"preparation":{"command":["echo"]}}`,
		workRaw + " {}",
	} {
		_, e := decodeNativeProject(bad)
		check(t, e != nil, bad)
	}
	const actorUID = "4b7c2d91-3e8a-4f5b-9c1d-2a6e8f0b1c3d"
	envVer := uint64(3)
	wa := testutil.ValidAssignment()
	wa.RepositoryIdentity, wa.EnvironmentVersion, wa.WorkspaceFolder, wa.Processes = "proj-alpha", &envVer, "/workspace/project", []protocol.Process{{Name: "app", Command: []string{"bun", "run", "dev"}}}
	var calls atomic.Int32
	v2Srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/internal/runtime-environment/by-actor" || r.Header.Get("Authorization") != "Bearer entry-work-v2" || r.Header.Get("X-Kabiro-Project-ID") != "proj-alpha" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID || r.Header.Get("X-Kabiro-Runtime-Container") != "work" {
			w.WriteHeader(403)
			return
		}
		if calls.Add(1) == 1 {
			w.WriteHeader(409)
			return
		}
		_ = json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{
			Environment: procutil.RuntimeEnvironment{Version: envVer, Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{{Name: "APP_ENV", Value: "preview", Runtime: true}}}},
			Assignment:  wa, ChildToken: "dynamic-child-token",
		})
	}))
	defer v2Srv.Close()
	workEntry.ControlURL = strings.Replace(v2Srv.URL, "https://", "wss://", 1) + "/internal/runtime-connect"
	v2Ctx, v2Cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer v2Cancel()
	got, err := readNativeProjectEnvironmentByActor(v2Ctx, workEntry, actorUID, v2Srv.Client())
	badSvc := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{Environment: procutil.RuntimeEnvironment{Version: 1}, ChildToken: "forbidden-service-child-token"})
	}))
	defer badSvc.Close()
	svcEntry.ControlURL = strings.Replace(badSvc.URL, "https://", "wss://", 1)
	_, svcErr := readNativeProjectEnvironmentByActor(v2Ctx, svcEntry, actorUID, badSvc.Client())
	check(t, err == nil && calls.Load() == 2 && got.ChildToken == "dynamic-child-token" && got.Assignment.RuntimeAttemptID == wa.RuntimeAttemptID && len(got.Environment.Bundle.Variables) == 1 && svcErr != nil, err, svcErr)

	// TLS proxy transient retry classification.
	for _, sc := range []struct {
		name               string
		proxyStatus, orig  int
		host               string
		success            bool
		connects, requests int32
	}{
		{"tinyproxy-dns", 500, 0, "example.com", true, 2, 1}, {"proxy-dns-500", 500, 0, "example.com", true, 2, 1},
		{"proxy-dns-502", 502, 0, "example.com", true, 2, 1}, {"origin-unavailable", 0, 503, "example.com", true, 1, 2},
		{"origin-bad-gateway", 0, 502, "example.com", true, 1, 2}, {"origin-gateway-timeout", 0, 504, "example.com", true, 1, 2},
		{"proxy-denied", 403, 0, "example.com", false, 1, 0}, {"proxy-authentication", 407, 0, "example.com", false, 1, 0},
		{"origin-denied", 0, 403, "example.com", false, 1, 1}, {"origin-unauthenticated", 0, 401, "example.com", false, 1, 1},
		{"wrong-serving-name", 0, 0, "wrong.kabiro.invalid", false, 1, 0}, {"untrusted-ca", 0, 0, "example.com", false, 1, 0},
		{"wrong-version", 0, 0, "example.com", false, 1, 1}, {"invalid-response", 0, 0, "example.com", false, 1, 1},
		{"redirect", 0, 307, "example.com", false, 1, 1}, {"caller-deadline", 0, 503, "example.com", false, 1, 1},
	} {
		t.Run(sc.name, func(t *testing.T) {
			var connects, requests atomic.Int32
			target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempt := requests.Add(1)
				if r.Method != "GET" || r.URL.Path != "/internal/runtime-environment/by-actor" || r.Header.Get("Authorization") != "Bearer owned-environment-capability" || r.Header.Get("X-Kabiro-Project-ID") != "proj-alpha" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != "bda5f2f0-5ef7-4e8d-92d4-167c8397ad31" || r.Header.Get("X-Kabiro-Runtime-Container") != "database" {
					w.WriteHeader(403)
					return
				}
				if sc.orig != 0 && (attempt == 1 || !sc.success) {
					w.Header().Set("Location", "https://foreign.kabiro.invalid/secret-do-not-disclose")
					w.WriteHeader(sc.orig)
					_, _ = w.Write([]byte("secret-do-not-disclose"))
					return
				}
				if sc.name == "invalid-response" {
					_, _ = w.Write([]byte("secret-do-not-disclose"))
					return
				}
				ver, expected := uint64(3), uint64(3)
				if sc.name == "wrong-version" {
					ver++
				}
				_ = json.NewEncoder(w).Encode(runtimeEnvironmentByActorResponse{
					Environment: procutil.RuntimeEnvironment{Version: ver, Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{{Name: "API_KEY", Value: "owned-value", Runtime: true}}}},
					Assignment:  protocol.Assignment{EnvironmentVersion: &expected},
				})
			}))
			defer target.Close()
			proxy := testutil.StartCONNECTProxy(t, target.Listener.Addr().String(), func(w http.ResponseWriter, r *http.Request) bool {
				attempt := connects.Add(1)
				if r.Host != sc.host+":443" {
					w.WriteHeader(403)
					return true
				}
				if sc.proxyStatus != 0 && (attempt == 1 || !sc.success) {
					if sc.name == "tinyproxy-dns" {
						if c, _, e := w.(http.Hijacker).Hijack(); e == nil {
							defer c.Close()
							_, _ = io.WriteString(c, "HTTP/1.0 500 Unable to connect\r\nConnection: close\r\n\r\nsecret-do-not-disclose")
						}
						return true
					}
					w.WriteHeader(sc.proxyStatus)
					_, _ = w.Write([]byte("secret-do-not-disclose"))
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
			must(t, os.WriteFile(ca, trust, 0600))
			testutil.RunTestSubprocess(t, "TestRuntimeEnvironmentProxySubprocess", []string{"SSL_CERT_FILE", "SSL_CERT_DIR"}, []string{"KABIRO_ENVIRONMENT_"},
				"KABIRO_ENVIRONMENT_PROXY_TEST=1", "KABIRO_ENVIRONMENT_PROXY_CASE="+sc.name,
				"KABIRO_ENVIRONMENT_PROXY_EXPECT="+map[bool]string{false: "failure", true: "success"}[sc.success],
				"KABIRO_ENVIRONMENT_CONTROL_URL=wss://"+sc.host+"/internal/runtime-connect",
				"SSL_CERT_FILE="+ca, "SSL_CERT_DIR="+dir, "HTTPS_PROXY="+proxy.URL, "HTTP_PROXY="+proxy.URL, "NO_PROXY=",
			)
			checkf(t, connects.Load() == sc.connects && requests.Load() == sc.requests, "%d/%d want %d/%d", connects.Load(), requests.Load(), sc.connects, sc.requests)
		})
	}
}
