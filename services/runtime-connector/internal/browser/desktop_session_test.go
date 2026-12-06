package browser

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAgentDesktopDriverCommandMapping(t *testing.T) {
	driver := newAgentDesktopDriver(":99", "qa-session")
	if driver.Name() != "agent-desktop" {
		t.Fatalf("unexpected driver name: %s", driver.Name())
	}

	cases := []struct {
		name string
		tool string
		raw  string
		want []string
	}{
		{
			name: "snapshot interactive default",
			tool: "desktop_snapshot",
			raw:  `{"app":"Chromium"}`,
			want: []string{"--headed", "--session", "qa-session", "snapshot", "--app", "Chromium", "-i", "--compact"},
		},
		{
			name: "click by ref",
			tool: "desktop_click",
			raw:  `{"ref":"@s1:e4"}`,
			want: []string{"--headed", "--session", "qa-session", "click", "@s1:e4"},
		},
		{
			name: "double click by ref",
			tool: "desktop_click",
			raw:  `{"ref":"@s1:e4","double":true}`,
			want: []string{"--headed", "--session", "qa-session", "double-click", "@s1:e4"},
		},
		{
			name: "click by xy coordinates",
			tool: "desktop_click",
			raw:  `{"x":320,"y":180,"button":"right"}`,
			want: []string{"--headed", "--session", "qa-session", "mouse-click", "--xy", "320,180", "--button", "right"},
		},
		{
			name: "type into ref",
			tool: "desktop_type",
			raw:  `{"ref":"@s1:e9","text":"hello"}`,
			want: []string{"--headed", "--session", "qa-session", "type", "@s1:e9", "hello"},
		},
		{
			name: "scroll down",
			tool: "desktop_scroll",
			raw:  `{"direction":"down","amount":5}`,
			want: []string{"--headed", "--session", "qa-session", "scroll", "--direction", "down", "--amount", "5"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := driver.commandArgs(tc.tool, json.RawMessage(tc.raw))
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDesktopX11CaptureArgsDrawMouseAndFeedImage2Pipe(t *testing.T) {
	grabArgs, encodeArgs := desktopX11CaptureArgs(":99")
	grab := strings.Join(grabArgs, " ")
	encode := strings.Join(encodeArgs, " ")
	if !strings.Contains(grab, "-f x11grab") || !strings.Contains(grab, "-draw_mouse 1") || !strings.Contains(grab, ":99.0") || !strings.Contains(grab, "-compression_level 0") {
		t.Fatalf("expected low-CPU x11grab with visible cursor on :99.0, got: %s", grab)
	}
	if !strings.Contains(encode, "-f image2pipe") || !strings.Contains(encode, "-vcodec png") || !strings.Contains(encode, "-vcodec libvpx -deadline realtime -cpu-used 8") {
		t.Fatalf("expected fast realtime VP8 encoder fed by PNG image2pipe, got: %s", encode)
	}
}

func TestTerminalCastRecorderEmitsValidAsciicastV2(t *testing.T) {
	rec := newTerminalCastRecorder(100, 30, "CLI QA")
	t0 := rec.started
	if err := rec.WriteOutput(t0.Add(250*time.Millisecond), "$ curl /api/ping\r\n"); err != nil {
		t.Fatal(err)
	}
	if err := rec.WriteOutput(t0.Add(750*time.Millisecond), "200 OK\r\n"); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(rec.Bytes())), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected header + 2 events, got %d lines", len(lines))
	}
	var header map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &header); err != nil {
		t.Fatal(err)
	}
	if header["version"] != float64(2) || header["width"] != float64(100) || header["title"] != "CLI QA" {
		t.Fatalf("unexpected header: %v", header)
	}
	var event []any
	if err := json.Unmarshal([]byte(lines[2]), &event); err != nil {
		t.Fatal(err)
	}
	if event[0] != 0.75 || event[1] != "o" || event[2] != "200 OK\r\n" {
		t.Fatalf("unexpected second event: %v", event)
	}
}

func TestExtractBrowserActionCoordinates(t *testing.T) {
	x, y, ok := extractBrowserActionCoordinates(json.RawMessage(`{"structuredContent":{"bounds":{"x":100,"y":200,"width":80,"height":40}}}`))
	if !ok || x != 140 || y != 300 {
		t.Fatalf("got (%d,%d,%v), want (140,300,true)", x, y, ok)
	}
	x2, y2, ok2 := extractBrowserActionCoordinates(json.RawMessage(`{"structuredContent":{"x":320,"y":120}}`))
	if !ok2 || x2 != 320 || y2 != 200 {
		t.Fatalf("got (%d,%d,%v), want (320,200,true)", x2, y2, ok2)
	}
	if _, _, ok3 := extractBrowserActionCoordinates(json.RawMessage(`{"content":[]}`)); ok3 {
		t.Fatal("expected missing coordinates to return false")
	}
}

func TestDesktopSessionStateAtomicPersistenceAndEnv(t *testing.T) {
	path := filepath.Join(t.TempDir(), "desktop-display.json")
	want := desktopSessionState{
		Display:        ":99",
		DBusAddress:    "unix:path=/tmp/kabiro-dbus-session.sock",
		AgentSessionID: "run-12345",
		RFBAddress:     "127.0.0.1:5900",
	}
	if err := writeDesktopSessionState(path, want); err != nil {
		t.Fatal(err)
	}
	got, ok := readDesktopSessionState(path)
	if !ok || got != want {
		t.Fatalf("readDesktopSessionState = (%+v, %v), want (%+v, true)", got, ok, want)
	}
	env := got.env()
	for _, entry := range []string{
		"DISPLAY=:99",
		"ACCESSIBILITY_ENABLED=1",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/kabiro-dbus-session.sock",
		"AGENT_DESKTOP_SESSION=run-12345",
	} {
		if !slices.Contains(env, entry) {
			t.Fatalf("desktopSessionState.env() missing %q: %v", entry, env)
		}
	}
	driver := newAgentDesktopDriverFromState(got)
	args, err := driver.commandArgs("desktop_snapshot", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(args, "run-12345") {
		t.Fatalf("expected driver args to include persisted agentSessionId, got %v", args)
	}
}
