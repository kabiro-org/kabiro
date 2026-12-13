package protocol

import (
	"encoding/json"
	"strings"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

func validAssignment() Assignment {
	return Assignment{
		Version: AssignmentVersion, RuntimeAttemptID: "runtime-test", Generation: 1,
		WorkspaceFolder: "/workspace/outer",
		RepositoryURL:   "file:///kabiro/source/project.bundle", RepositoryIdentity: "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision: "main", ActorTemplatePath: ".devcontainer/devcontainer.json",
		ControlURL: "wss://kabiro.example.test/runtime/connect",
		Channels:   []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

func TestAssignmentRejectsRetiredPreparationWireFields(t *testing.T) {
	for _, field := range []string{"preparedImage", "deferRuntimeProcesses", "prebuild", "composeProjectName", "remoteWorkspaceFolder", "preserveWorkspace"} {
		t.Run(field, func(t *testing.T) {
			enc, err := json.Marshal(validAssignment())
			if err != nil {
				t.Fatal(err)
			}
			var doc map[string]any
			_ = json.Unmarshal(enc, &doc)
			doc[field] = nil
			enc, _ = json.Marshal(doc)
			var decoded Assignment
			decoder := json.NewDecoder(strings.NewReader(string(enc)))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&decoded); err == nil || !strings.Contains(err.Error(), "unknown field") {
				t.Fatalf("retired preparation field still belongs to the assignment contract: %v", err)
			}
		})
	}
}

func TestAssignmentValidation(t *testing.T) {
	a := validAssignment()
	if err := a.Validate(); err != nil {
		t.Fatalf("valid assignment failed: %v", err)
	}
	a.CheckoutFolder = "/workspace"
	if err := a.Validate(); err != nil {
		t.Fatalf("container cwd beneath a known checkout root failed: %v", err)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*Assignment)
	}{
		{"traversing Dev Container path", func(v *Assignment) { v.ActorTemplatePath = "../devcontainer.json" }},
		{"remote target", func(v *Assignment) { v.Channels[0].Target = "http://example.com:4300" }},
		{"relative checkout root", func(v *Assignment) { v.CheckoutFolder = "workspace" }},
		{"unclean checkout root", func(v *Assignment) { v.CheckoutFolder = "/workspace/other/.." }},
		{"checkout root excludes cwd", func(v *Assignment) { v.CheckoutFolder = "/another-checkout" }},
		{"control URL credentials", func(v *Assignment) { v.ControlURL = "wss://token@kabiro.example.test/connect" }},
		{"duplicate channel", func(v *Assignment) { v.Channels = append(v.Channels, v.Channels[0]) }},
		{"missing generation", func(v *Assignment) { v.Generation = 0 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := validAssignment()
			tc.mutate(&c)
			if c.Validate() == nil {
				t.Fatal("invalid assignment passed validation")
			}
		})
	}
}

func TestAssignmentRepositoryUsesPrivateLinuxHostWithoutAllowingPublicHTTP(t *testing.T) {
	for _, v := range []string{"http://192.168.139.2:3001/kabiro/project.git", "http://[fd00::2]:3001/kabiro/project.git"} {
		a := validAssignment()
		a.RepositoryURL = v
		if err := a.Validate(); err != nil {
			t.Fatalf("Linux-hosted Kabiro repository rejected: %v", err)
		}
	}
	for _, v := range []string{"http://8.8.8.8/project.git", "http://169.254.169.254/project.git", "http://example.com/project.git", "http://secret@192.168.139.2/project.git", "http://[invalid/project.git"} {
		t.Run(v, func(t *testing.T) {
			a := validAssignment()
			a.RepositoryURL = v
			if a.Validate() == nil {
				t.Fatal("unsafe repository assignment admitted")
			}
		})
	}
}

func TestProtectProcess(t *testing.T) {
	if err := procutil.ProtectProcess(); err != nil {
		t.Fatalf("protect process: %v", err)
	}
}

func TestAgentChannelAndProcessEnvironment(t *testing.T) {
	a := validAssignment()
	a.Channels = append(a.Channels, Channel{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096", HealthPath: "/global/health"})
	a.Processes = []Process{{Name: "agent", Command: []string{"opencode", "serve"}, Env: map[string]string{"KABIRO_MODEL_TOKEN": "token"}}}
	if err := a.Validate(); err != nil {
		t.Fatalf("agent assignment failed: %v", err)
	}
	a.Processes[0].Env["INVALID NAME"] = "value"
	if a.Validate() == nil {
		t.Fatal("invalid process environment passed validation")
	}
}

func TestAssignmentControlURLRequiresTLSOutsideLocalEndpoints(t *testing.T) {
	for _, url := range []string{
		"wss://kabiro.example.test/internal/runtime-connect", "ws://127.0.0.1:3000/internal/runtime-connect",
		"ws://localhost:3000/internal/runtime-connect", "ws://[::1]:3000/internal/runtime-connect",
		"ws://kabiro.portable.svc:3000/internal/runtime-connect", "ws://host.orb.internal:3000/internal/runtime-connect",
		"ws://192.168.139.2:3000/internal/runtime-connect",
	} {
		a := validAssignment()
		a.ControlURL = url
		if err := a.Validate(); err != nil {
			t.Fatalf("%s was rejected: %v", url, err)
		}
	}
	for _, url := range []string{
		"ws://kabiro.example.test/internal/runtime-connect", "ws://203.0.113.10:3000/internal/runtime-connect",
		"ws://unassigned.invalid:8080/", "ws://unassigned.invalid/other", "ws://unassigned.invalid/",
	} {
		a := validAssignment()
		a.ControlURL = url
		if a.Validate() == nil {
			t.Fatalf("%s would send the Bearer capability over plain HTTP", url)
		}
	}
}

func TestProcessShouldAutoStartDefaultsTrueAndRoundTrips(t *testing.T) {
	trueVal, falseVal := true, false
	if !(Process{Name: "app"}).ShouldAutoStart() {
		t.Fatal("nil AutoStart should default to true")
	}
	if !(Process{Name: "app", AutoStart: &trueVal}).ShouldAutoStart() {
		t.Fatal("true AutoStart should be true")
	}
	if (Process{Name: "app-lazy", AutoStart: &falseVal}).ShouldAutoStart() {
		t.Fatal("false AutoStart should be false")
	}
	a := validAssignment()
	a.Processes = []Process{
		{Name: "app", Command: []string{"node", "server.js"}},
		{Name: "app-lazy", Command: []string{"node", "docs.js"}, AutoStart: &falseVal},
	}
	raw, err := json.Marshal(a)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Assignment
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&decoded); err != nil {
		t.Fatalf("decode assignment failed with autoStart: %v", err)
	}
	if err := decoded.Validate(); err != nil {
		t.Fatalf("Validate failed with autoStart: %v", err)
	}
	p1, ok1 := decoded.Process("app")
	p2, ok2 := decoded.Process("app-lazy")
	if !ok1 || !p1.ShouldAutoStart() || !ok2 || p2.ShouldAutoStart() {
		t.Fatalf("decoded process autoStart mismatch: p1=%+v p2=%+v", p1, p2)
	}
}
