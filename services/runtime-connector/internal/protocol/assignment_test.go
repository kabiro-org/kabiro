package protocol

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestBridgeStreamWSHalfClose(t *testing.T) {
	for _, disconnect := range []bool{true, false} {
		t.Run(map[bool]string{true: "client disconnect", false: "peer EOF"}[disconnect], func(t *testing.T) {
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			peerReady := make(chan net.Conn, 1)
			go func() {
				peer, err := ln.Accept()
				if err == nil {
					peerReady <- peer
				}
			}()
			halfClosed, done := make(chan struct{}), make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
				defer close(done)
				tcp, err := net.Dial("tcp", ln.Addr().String())
				if err != nil {
					return
				}
				defer tcp.Close()
				ws, err := WSUpgrader.Upgrade(rw, r, nil)
				if err != nil {
					return
				}
				defer ws.Close()
				BridgeStreamWS(tcp, func() {
					_ = tcp.(*net.TCPConn).CloseWrite()
					close(halfClosed)
				}, &SafeWS{Conn: ws, Timeout: time.Second})
			}))
			defer srv.Close()
			client, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
			if resp != nil {
				_ = resp.Body.Close()
			}
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			peer := <-peerReady
			defer peer.Close()
			if err := client.WriteMessage(websocket.TextMessage, []byte(`{"type":"eof"}`)); err != nil {
				t.Fatal(err)
			}
			select {
			case <-halfClosed:
			case <-time.After(time.Second):
				t.Fatal("stream was not half-closed")
			}
			// Ignore input after EOF, but keep observing WebSocket disconnects.
			_ = client.WriteMessage(websocket.BinaryMessage, []byte("ignored"))
			if disconnect {
				_ = client.Close()
			} else {
				_ = peer.Close()
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				_ = peer.Close()
				_ = client.Close()
				t.Fatal("bridge leaked its stream reader after half-close")
			}
		})
	}
}

func validAssignment() Assignment {
	return Assignment{
		Version: AssignmentVersion, RuntimeAttemptID: "runtime-test", WorkspaceFolder: "/workspace/outer",
		RepositoryURL: "file:///kabiro/source/project.bundle", Revision: "main",
		ControlURL: "https://kabiro.example.test",
		Channels:   []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

func TestLanguageServerAssignmentValidation(t *testing.T) {
	for _, tc := range []struct {
		name  string
		spec  LanguageServerSpec
		valid bool
	}{
		{"python", LanguageServerSpec{Command: []string{"pyright-langserver", "--stdio"}, Extensions: []string{".py", ".pyi"}}, true},
		{"custom-ls", LanguageServerSpec{Command: []string{"/usr/local/bin/server"}}, true},
		{"go", LanguageServerSpec{Disabled: true}, true},
		{"Invalid", LanguageServerSpec{Command: []string{"server"}}, false},
		{"missing", LanguageServerSpec{}, false},
		{"empty", LanguageServerSpec{Command: []string{""}}, false},
		{"nul", LanguageServerSpec{Command: []string{"server\x00"}}, false},
		{"disabled", LanguageServerSpec{Command: []string{"server"}, Disabled: true}, false},
		{"extension", LanguageServerSpec{Command: []string{"server"}, Extensions: []string{"bad"}}, false},
		{"empty-extensions", LanguageServerSpec{Command: []string{"server"}, Extensions: []string{}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := validAssignment()
			a.LanguageServers = map[string]LanguageServerSpec{tc.name: tc.spec}
			if (a.Validate() == nil) != tc.valid {
				t.Fatalf("validation mismatch: %v", a.Validate())
			}
		})
	}
}

func TestLanguageAvailabilitySerialization(t *testing.T) {
	for _, langs := range [][]string{{}, {"typescript", "vue"}} {
		body, err := json.Marshal(Message{Type: "hello", AvailableLanguages: &langs})
		if err != nil {
			t.Fatal(err)
		}
		var value map[string]json.RawMessage
		if err = json.Unmarshal(body, &value); err != nil {
			t.Fatal(err)
		}
		if _, ok := value["availableLanguages"]; !ok || string(value["availableLanguages"]) == "null" {
			t.Fatalf("hello omitted authoritative languages: %s", body)
		}
	}
	body, err := json.Marshal(Message{Type: "process-state"})
	if err != nil || strings.Contains(string(body), "availableLanguages") {
		t.Fatalf("non-hello languages: %s %v", body, err)
	}
}

func TestAssignmentValidationURLsAndRoundTrip(t *testing.T) {
	if err := validAssignment().Validate(); err != nil {
		t.Fatal(err)
	}
	empty := validAssignment()
	empty.Channels = nil
	if err := empty.Validate(); err != nil {
		t.Fatalf("empty channels (verification/publication) should be valid: %v", err)
	}
	for _, mut := range []func(*Assignment){
		func(v *Assignment) { v.Channels[0].Target = "http://example.com:4300" },
		func(v *Assignment) { v.WorkspaceFolder = "workspace" },
		func(v *Assignment) { v.WorkspaceFolder = "/workspace/other/.." },
		func(v *Assignment) { v.Channels = append(v.Channels, v.Channels[0]) },
		func(v *Assignment) { v.RuntimeAttemptID = "" },
	} {
		c := validAssignment()
		mut(&c)
		if c.Validate() == nil {
			t.Fatal("invalid assignment passed")
		}
	}
	for i, u := range []string{
		"http://192.168.139.2:3001/kabiro/project.git", "http://[fd00::2]:3001/kabiro/project.git",
		"http://kabiro.portable.svc:3000/internal/source/repository", "http://a.b.svc/project.git",
		"http://8.8.8.8/project.git", "http://169.254.169.254/project.git", "http://example.com/project.git",
		"http://secret@192.168.139.2/project.git", "http://[invalid/project.git",
		"http://kabiro.portable.svc.attacker.example/project.git", "http://kabiro..svc/project.git", "http://kabiro.svc/project.git",
	} {
		if ValidRepositoryURL(u) != (i < 4) {
			t.Fatalf("repo URL %s mismatch", u)
		}
	}
	trueVal, falseVal := true, false
	if !(Process{Name: "app"}).ShouldAutoStart() || !(Process{Name: "app", AutoStart: &trueVal}).ShouldAutoStart() || (Process{Name: "app-lazy", AutoStart: &falseVal}).ShouldAutoStart() {
		t.Fatal("ShouldAutoStart mismatch")
	}
	ap := validAssignment()
	ap.Interactive = true
	ap.Channels = append(ap.Channels, Channel{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096", HealthPath: "/global/health"})
	ap.Processes = []Process{
		{Name: "agent", Command: []string{"opencode", "serve"}, Env: map[string]string{"KABIRO_MODEL_TOKEN": "token"}},
		{Name: "app-lazy", Command: []string{"node", "docs.js"}, AutoStart: &falseVal},
	}
	raw, err := json.Marshal(ap)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := DecodeStrictJSON[Assignment](strings.NewReader(string(raw)))
	if err != nil || decoded.Validate() != nil || !decoded.Interactive {
		t.Fatalf("roundtrip: %v", err)
	}
	if p1, ok1 := decoded.Process("agent"); !ok1 || !p1.ShouldAutoStart() {
		t.Fatal("agent")
	}
	if p2, ok2 := decoded.Process("app-lazy"); !ok2 || p2.ShouldAutoStart() {
		t.Fatal("app-lazy")
	}
}
