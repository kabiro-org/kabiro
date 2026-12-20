package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func validAssignment() Assignment {
	return Assignment{
		Version: AssignmentVersion, RuntimeAttemptID: "runtime-test", Generation: 1, WorkspaceFolder: "/workspace/outer",
		RepositoryURL: "file:///kabiro/source/project.bundle", RepositoryIdentity: "20e65e28-8bad-4c05-a063-3b629808d549",
		Revision: "main", ActorTemplatePath: ".kabiro/actor-template.json", ControlURL: "wss://kabiro.example.test/runtime/connect",
		Channels: []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

func TestAssignmentValidationAndRoundTrip(t *testing.T) {
	a := validAssignment()
	a.CheckoutFolder = "/workspace"
	if err := a.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*Assignment)
	}{
		{"traversal", func(v *Assignment) { v.ActorTemplatePath = "../devcontainer.json" }},
		{"remote-target", func(v *Assignment) { v.Channels[0].Target = "http://example.com:4300" }},
		{"rel-checkout", func(v *Assignment) { v.CheckoutFolder = "workspace" }},
		{"unclean-checkout", func(v *Assignment) { v.CheckoutFolder = "/workspace/other/.." }},
		{"outside-checkout", func(v *Assignment) { v.CheckoutFolder = "/another-checkout" }},
		{"ctrl-creds", func(v *Assignment) { v.ControlURL = "wss://token@kabiro.example.test/connect" }},
		{"dup-channel", func(v *Assignment) { v.Channels = append(v.Channels, v.Channels[0]) }},
		{"zero-gen", func(v *Assignment) { v.Generation = 0 }},
	} {
		c := validAssignment()
		tc.mutate(&c)
		if c.Validate() == nil {
			t.Fatalf("%s passed", tc.name)
		}
	}
	for i, u := range []string{
		"http://192.168.139.2:3001/kabiro/project.git", "http://[fd00::2]:3001/kabiro/project.git",
		"http://8.8.8.8/project.git", "http://169.254.169.254/project.git", "http://example.com/project.git",
		"http://secret@192.168.139.2/project.git", "http://[invalid/project.git",
	} {
		c := validAssignment()
		c.RepositoryURL = u
		if (c.Validate() == nil) != (i < 2) {
			t.Fatalf("repo URL %s mismatch", u)
		}
	}
	for i, u := range []string{
		"wss://kabiro.example.test/internal/runtime-connect", "ws://127.0.0.1:3000/internal/runtime-connect",
		"ws://localhost:3000/internal/runtime-connect", "ws://[::1]:3000/internal/runtime-connect",
		"ws://kabiro.portable.svc:3000/internal/runtime-connect", "ws://host.orb.internal:3000/internal/runtime-connect",
		"ws://192.168.139.2:3000/internal/runtime-connect",
		"ws://kabiro.example.test/internal/runtime-connect", "ws://203.0.113.10:3000/internal/runtime-connect",
		"ws://unassigned.invalid:8080/", "ws://unassigned.invalid/other", "ws://unassigned.invalid/",
	} {
		c := validAssignment()
		c.ControlURL = u
		if (c.Validate() == nil) != (i < 7) {
			t.Fatalf("control URL %s mismatch", u)
		}
	}
	trueVal, falseVal := true, false
	if !(Process{Name: "app"}).ShouldAutoStart() || !(Process{Name: "app", AutoStart: &trueVal}).ShouldAutoStart() || (Process{Name: "app-lazy", AutoStart: &falseVal}).ShouldAutoStart() {
		t.Fatal("ShouldAutoStart mismatch")
	}
	ap := validAssignment()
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
	if err != nil || decoded.Validate() != nil {
		t.Fatalf("roundtrip: %v", err)
	}
	p1, ok1 := decoded.Process("agent")
	p2, ok2 := decoded.Process("app-lazy")
	if !ok1 || !p1.ShouldAutoStart() || !ok2 || p2.ShouldAutoStart() {
		t.Fatalf("decoded processes: %+v %+v", p1, p2)
	}
	ap.Processes[0].Env["INVALID NAME"] = "value"
	if ap.Validate() == nil {
		t.Fatal("invalid env passed")
	}
}
