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
		Revision: "main", ActorTemplatePath: ".kabiro/actor-template.json", ControlURL: "https://kabiro.example.test/internal/runtime-ready",
		Channels: []Channel{{Name: "app", Kind: "app", Target: "http://127.0.0.1:4300", HealthPath: "/health"}},
	}
}

func TestAssignmentValidationURLsAndRoundTrip(t *testing.T) {
	a := validAssignment()
	a.CheckoutFolder = "/workspace"
	if err := a.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, mut := range []func(*Assignment){
		func(v *Assignment) { v.ActorTemplatePath = "../devcontainer.json" },
		func(v *Assignment) { v.Channels[0].Target = "http://example.com:4300" },
		func(v *Assignment) { v.CheckoutFolder = "workspace" },
		func(v *Assignment) { v.CheckoutFolder = "/workspace/other/.." },
		func(v *Assignment) { v.CheckoutFolder = "/another-checkout" },
		func(v *Assignment) { v.ControlURL = "https://token@kabiro.example.test/internal/runtime-ready" },
		func(v *Assignment) { v.Channels = append(v.Channels, v.Channels[0]) },
		func(v *Assignment) { v.Generation = 0 },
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
		c := validAssignment()
		c.RepositoryURL = u
		if (c.Validate() == nil) != (i < 4) {
			t.Fatalf("repo URL %s mismatch", u)
		}
	}
	for i, u := range []string{
		"https://kabiro.example.test/internal/runtime-ready", "http://127.0.0.1:3000/internal/runtime-ready", "http://localhost:3000/internal/runtime-ready",
		"http://[::1]:3000/internal/runtime-ready", "http://kabiro.portable.svc:3000/internal/runtime-ready", "http://host.orb.internal:3000/internal/runtime-ready",
		"http://192.168.139.2:3000/internal/runtime-ready", "http://kabiro.example.test/internal/runtime-ready", "http://203.0.113.10:3000/internal/runtime-ready",
		"http://unassigned.invalid:8080/", "http://fe80::1%eth0/internal/runtime-ready",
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
	if p1, ok1 := decoded.Process("agent"); !ok1 || !p1.ShouldAutoStart() {
		t.Fatal("agent")
	}
	if p2, ok2 := decoded.Process("app-lazy"); !ok2 || p2.ShouldAutoStart() {
		t.Fatal("app-lazy")
	}
	ap.Processes[0].Env["INVALID NAME"] = "value"
	if ap.Validate() == nil {
		t.Fatal("invalid env passed")
	}
}
