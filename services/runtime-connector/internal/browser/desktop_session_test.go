package browser

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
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

func TestDesktopSessionStateRejectsMalformedFieldsAndSymlinks(t *testing.T) {
	dir := t.TempDir()
	// Symlink at state path must be rejected without following.
	realFile := filepath.Join(dir, "real.json")
	if err := writeDesktopSessionState(realFile, desktopSessionState{Display: ":99", RFBAddress: "127.0.0.1:5900"}); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(dir, "link.json")
	if err := os.Symlink(realFile, linkPath); err != nil {
		t.Fatal(err)
	}
	if _, ok := readDesktopSessionState(linkPath); ok {
		t.Fatal("readDesktopSessionState followed a symlink")
	}

	// writeFileNoFollow must reject symlinks.
	castTarget := filepath.Join(dir, "cast-target")
	if err := os.WriteFile(castTarget, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	castLink := filepath.Join(dir, "cast-link")
	if err := os.Symlink(castTarget, castLink); err != nil {
		t.Fatal(err)
	}
	if err := writeFileNoFollow(castLink, []byte("overwrite"), 0600); err == nil {
		t.Fatal("writeFileNoFollow wrote through a symlink")
	}
	if got, _ := os.ReadFile(castTarget); string(got) != "original" {
		t.Fatal("symlink target was modified")
	}

	malformed := []struct {
		name string
		body string
	}{
		{"invalid display host", `{"display":"evil:99","rfbAddress":"127.0.0.1:5900"}`},
		{"display injection", `{"display":":99\nFOO=bar","rfbAddress":"127.0.0.1:5900"}`},
		{"agentSession flag injection", `{"display":":99","agentSessionId":"--evil","rfbAddress":"127.0.0.1:5900"}`},
		{"agentSession spaces", `{"display":":99","agentSessionId":"bad id","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus non-unix", `{"display":":99","dbusAddress":"tcp:host=1.2.3.4,port=1234","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus control chars", `{"display":":99","dbusAddress":"unix:path=/tmp/sock\nEVIL=1","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus traversal", `{"display":":99","dbusAddress":"unix:path=/tmp/../etc/passwd","rfbAddress":"127.0.0.1:5900"}`},
		{"non-loopback rfb", `{"display":":99","rfbAddress":"10.0.0.1:5900"}`},
		{"unknown field", `{"display":":99","rfbAddress":"127.0.0.1:5900","extra":1}`},
	}
	for _, tc := range malformed {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(dir, strings.ReplaceAll(tc.name, " ", "_")+".json")
			if err := os.WriteFile(p, []byte(tc.body), 0600); err != nil {
				t.Fatal(err)
			}
			if _, ok := readDesktopSessionState(p); ok {
				t.Fatalf("readDesktopSessionState accepted malformed state: %s", tc.body)
			}
		})
	}
}

func TestAgentDesktopDriverRejectsFlagInjection(t *testing.T) {
	driver := newAgentDesktopDriver(":99", "qa-session")
	badCases := []struct {
		name string
		tool string
		raw  string
	}{
		{"snapshot app flag", "desktop_snapshot", `{"app":"--exec"}`},
		{"snapshot windowId flag", "desktop_snapshot", `{"windowId":"-w"}`},
		{"click ref flag", "desktop_click", `{"ref":"--help"}`},
		{"click invalid button", "desktop_click", `{"x":10,"y":20,"button":"--bad"}`},
		{"click negative coords", "desktop_click", `{"x":-5,"y":10}`},
		{"type ref flag", "desktop_type", `{"ref":"--bad","text":"hello"}`},
		{"press key flag", "desktop_press_key", `{"key":"--version"}`},
		{"scroll invalid direction", "desktop_scroll", `{"direction":"--up"}`},
		{"scroll ref flag", "desktop_scroll", `{"direction":"down","ref":"-r"}`},
		{"screenshot windowId flag", "desktop_screenshot", `{"windowId":"--all"}`},
		{"launch app flag", "desktop_launch", `{"app":"--evil"}`},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := driver.commandArgs(tc.tool, json.RawMessage(tc.raw)); err == nil {
				t.Fatalf("expected flag injection to be rejected, got args %v", got)
			}
		})
	}
	// Bad session ID on state must also be rejected.
	badDriver := newAgentDesktopDriver(":99", "--evil-session")
	if got, err := badDriver.commandArgs("desktop_snapshot", nil); err == nil {
		t.Fatalf("expected invalid session ID to be rejected, got %v", got)
	}
	// Typing text starting with '-' must insert '--' so it cannot be parsed as a CLI flag.
	got, err := driver.commandArgs("desktop_type", json.RawMessage(`{"ref":"@s1:e9","text":"--dash"}`))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"--headed", "--session", "qa-session", "type", "--", "@s1:e9", "--dash"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestDesktopSubprocessesApplyPrepareHookAndCapOutput(t *testing.T) {
	origPrepare := prepareDesktopProcess
	t.Cleanup(func() { prepareDesktopProcess = origPrepare })

	// 1. Failing prepareDesktopProcess must fail closed on both runDisposableShell and agentDesktopDriver.
	prepareCalled := 0
	prepareDesktopProcess = func(cmd *exec.Cmd) error {
		prepareCalled++
		return errors.New("drop privilege failed")
	}
	if _, err := runDisposableShell(context.Background(), nil, json.RawMessage(`{"command":"echo should-not-run"}`)); err == nil {
		t.Fatal("runDisposableShell succeeded despite prepareDesktopProcess error")
	}
	if prepareCalled != 1 {
		t.Fatalf("expected prepareDesktopProcess called once for shell, got %d", prepareCalled)
	}

	fakeBin := filepath.Join(t.TempDir(), "fake-agent-desktop")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0755); err != nil {
		t.Fatal(err)
	}
	driver := newAgentDesktopDriver(":99", "qa-session")
	driver.binary = fakeBin
	if _, err := driver.Execute(context.Background(), "desktop_snapshot", nil); err == nil {
		t.Fatal("agentDesktopDriver.Execute succeeded despite prepareDesktopProcess error")
	}
	if prepareCalled != 2 {
		t.Fatalf("expected prepareDesktopProcess called for agentDesktopDriver, got %d", prepareCalled)
	}

	// 2. With a stubbed no-op prepare hook, verify runaway stdout is capped during execution
	// and agentDesktopDriver runs with prepare hook applied.
	prepareDesktopProcess = func(cmd *exec.Cmd) error {
		prepareCalled++
		return nil
	}
	res, err := runDisposableShell(context.Background(), nil, json.RawMessage(`{"command":"dd if=/dev/zero bs=4096 count=128 2>/dev/null | tr '\\0' 'A'"}`))
	if err != nil {
		t.Fatalf("runDisposableShell failed: %v", err)
	}
	var parsed struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	if err := json.Unmarshal([]byte(res), &parsed); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(parsed.Output, "\n[output truncated]\n") {
		t.Fatalf("expected truncation marker on runaway output, len=%d", len(parsed.Output))
	}
	if len(parsed.Output) > desktopShellMaxBytes+len("\n[output truncated]\n") {
		t.Fatalf("output exceeded cap: %d", len(parsed.Output))
	}

	// Reject symlink sandbox directory.
	tmp := t.TempDir()
	realDir := filepath.Join(tmp, "real")
	if err := os.Mkdir(realDir, 0700); err != nil {
		t.Fatal(err)
	}
	symDir := filepath.Join(tmp, "sym")
	if err := os.Symlink(realDir, symDir); err != nil {
		t.Fatal(err)
	}
	if _, err := runDisposableShellInDir(context.Background(), nil, symDir, json.RawMessage(`{"command":"pwd"}`)); err == nil {
		t.Fatal("runDisposableShellInDir followed a symlink sandbox directory")
	}

	out, err := driver.Execute(context.Background(), "desktop_snapshot", nil)
	if err != nil || strings.TrimSpace(string(out)) != "ok" {
		t.Fatalf("agentDesktopDriver.Execute = (%q, %v), want (\"ok\", nil)", string(out), err)
	}
}
