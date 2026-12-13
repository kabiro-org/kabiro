package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	mustOK   = testutil.Must
	check    = testutil.Check
	checkf   = testutil.Checkf
	awaitSig = testutil.AwaitSig
)

func TestAgentDesktopDriverCommandMapping(t *testing.T) {
	driver := newAgentDesktopDriver("qa-session")
	if driver.Name() != "agent-desktop" {
		t.Fatalf("unexpected driver name: %s", driver.Name())
	}
	for _, tc := range []struct {
		name, tool, raw string
		want            []string
	}{
		{"snapshot interactive default", "desktop_snapshot", `{"app":"Chromium"}`, []string{"--headed", "--session", "qa-session", "snapshot", "--app", "Chromium", "-i", "--compact"}},
		{"click by ref", "desktop_click", `{"ref":"@s1:e4"}`, []string{"--headed", "--session", "qa-session", "click", "@s1:e4"}},
		{"double click by ref", "desktop_click", `{"ref":"@s1:e4","double":true}`, []string{"--headed", "--session", "qa-session", "double-click", "@s1:e4"}},
		{"click by xy coordinates", "desktop_click", `{"x":320,"y":180,"button":"right"}`, []string{"--headed", "--session", "qa-session", "mouse-click", "--xy", "320,180", "--button", "right"}},
		{"type into ref", "desktop_type", `{"ref":"@s1:e9","text":"hello"}`, []string{"--headed", "--session", "qa-session", "type", "@s1:e9", "hello"}},
		{"scroll down", "desktop_scroll", `{"direction":"down","amount":5}`, []string{"--headed", "--session", "qa-session", "scroll", "--direction", "down", "--amount", "5"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := driver.commandArgsFor(driver.effectiveState(), tc.tool, json.RawMessage(tc.raw))
			mustOK(t, err)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDesktopX11CaptureArgsDrawMouseAndFeedImage2Pipe(t *testing.T) {
	grabArgs, encodeArgs := desktopX11CaptureArgs(":99")
	grab, encode := strings.Join(grabArgs, " "), strings.Join(encodeArgs, " ")
	if !strings.Contains(grab, "-f x11grab") || !strings.Contains(grab, "-draw_mouse 1") || !strings.Contains(grab, ":99.0") || !strings.Contains(grab, "-compression_level 0") {
		t.Fatalf("expected low-CPU x11grab with visible cursor on :99.0, got: %s", grab)
	}
	if !strings.Contains(encode, "-f image2pipe") || !strings.Contains(encode, "-vcodec png") || !strings.Contains(encode, "-vcodec libvpx -deadline realtime -cpu-used 8") {
		t.Fatalf("expected fast realtime VP8 encoder fed by PNG image2pipe, got: %s", encode)
	}
	xvnc := strings.Join(xvncArgs(":99", 5900), " ")
	if !strings.Contains(xvnc, "-nolisten tcp") || !strings.Contains(xvnc, "-localhost") || !strings.Contains(xvnc, "-rfbport 5900") {
		t.Fatalf("expected hardened Xvnc args with -nolisten tcp and -localhost, got: %s", xvnc)
	}
	if x11SocketPath(":99") != "/tmp/.X11-unix/X99" || x11LockPath(":99") != "/tmp/.X99-lock" {
		t.Fatalf("unexpected X11 socket/lock paths: %q %q", x11SocketPath(":99"), x11LockPath(":99"))
	}
}

func TestWaitForXvncSocketReadyChecksBothSocketsAndEarlyExit(t *testing.T) {
	t.Run("early-exit-returns-immediately", func(t *testing.T) {
		exited := make(chan error, 1)
		exited <- errors.New("exit status 1")
		start := time.Now()
		err := waitForXvncSocketReady(context.Background(), "127.0.0.1:1", "/tmp/nonexistent-x11-sock", 2*time.Second, exited)
		check(t, err != nil && strings.Contains(err.Error(), "exited before ready") && time.Since(start) < 500*time.Millisecond,
			"expected immediate failure on early Xvnc exit", err, time.Since(start))
	})

	t.Run("requires-both-rfb-and-x11-sockets", func(t *testing.T) {
		tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
		mustOK(t, err)
		defer tcpLn.Close()
		// Keep Unix socket path short so macOS 104-byte sun_path bind succeeds.
		sockDir, err := os.MkdirTemp("/tmp", "kabiro-x11-")
		mustOK(t, err)
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockPath := filepath.Join(sockDir, "X99")
		if err := waitForXvncSocketReady(context.Background(), tcpLn.Addr().String(), sockPath, 80*time.Millisecond, nil); err == nil {
			t.Fatal("waitForXvncSocketReady succeeded without X11 unix socket")
		}
		unixLn, err := net.Listen("unix", sockPath)
		mustOK(t, err)
		defer unixLn.Close()
		mustOK(t, waitForXvncSocketReady(context.Background(), tcpLn.Addr().String(), sockPath, time.Second, nil))
	})
}

func TestDesktopSessionStateAtomicPersistenceAndEnv(t *testing.T) {
	path := filepath.Join(t.TempDir(), "desktop-display.json")
	want := desktopSessionState{Display: ":99", DBusAddress: "unix:path=/tmp/kabiro-dbus-session.sock", AgentSessionID: "run-12345", RFBAddress: "127.0.0.1:5900"}
	mustOK(t, writeDesktopSessionState(path, want))
	got, ok := readDesktopSessionState(path)
	if !ok || got != want {
		t.Fatalf("readDesktopSessionState = (%+v, %v), want (%+v, true)", got, ok, want)
	}
	env := got.env()
	for _, entry := range []string{"DISPLAY=:99", "ACCESSIBILITY_ENABLED=1", "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/kabiro-dbus-session.sock", "AGENT_DESKTOP_SESSION=run-12345"} {
		if !slices.Contains(env, entry) {
			t.Fatalf("desktopSessionState.env() missing %q: %v", entry, env)
		}
	}
	stateDriver := newAgentDesktopDriverFromState(got)
	args, err := stateDriver.commandArgsFor(stateDriver.effectiveState(), "desktop_snapshot", nil)
	mustOK(t, err)
	if !slices.Contains(args, "run-12345") {
		t.Fatalf("expected driver args to include persisted agentSessionId, got %v", args)
	}
}

func TestDesktopSessionStateRejectsMalformedFieldsAndSymlinks(t *testing.T) {
	dir := t.TempDir()
	realFile, linkPath := filepath.Join(dir, "real.json"), filepath.Join(dir, "link.json")
	mustOK(t, writeDesktopSessionState(realFile, desktopSessionState{Display: ":99", RFBAddress: "127.0.0.1:5900"}))
	mustOK(t, os.Symlink(realFile, linkPath))
	if _, ok := readDesktopSessionState(linkPath); ok {
		t.Fatal("readDesktopSessionState followed a symlink")
	}
	for _, tc := range []struct{ name, body string }{
		{"invalid display host", `{"display":"evil:99","rfbAddress":"127.0.0.1:5900"}`},
		{"display injection", `{"display":":99\nFOO=bar","rfbAddress":"127.0.0.1:5900"}`},
		{"agentSession flag injection", `{"display":":99","agentSessionId":"--evil","rfbAddress":"127.0.0.1:5900"}`},
		{"agentSession spaces", `{"display":":99","agentSessionId":"bad id","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus non-unix", `{"display":":99","dbusAddress":"tcp:host=1.2.3.4,port=1234","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus control chars", `{"display":":99","dbusAddress":"unix:path=/tmp/sock\nEVIL=1","rfbAddress":"127.0.0.1:5900"}`},
		{"dbus traversal", `{"display":":99","dbusAddress":"unix:path=/tmp/../etc/passwd","rfbAddress":"127.0.0.1:5900"}`},
		{"non-loopback rfb", `{"display":":99","rfbAddress":"10.0.0.1:5900"}`},
		{"unknown field", `{"display":":99","rfbAddress":"127.0.0.1:5900","extra":1}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(dir, strings.ReplaceAll(tc.name, " ", "_")+".json")
			mustOK(t, os.WriteFile(p, []byte(tc.body), 0600))
			if _, ok := readDesktopSessionState(p); ok {
				t.Fatalf("readDesktopSessionState accepted malformed state: %s", tc.body)
			}
		})
	}
}

func TestAgentDesktopDriverRejectsFlagInjection(t *testing.T) {
	driver := newAgentDesktopDriver("qa-session")
	for _, tc := range []struct{ name, tool, raw string }{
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
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := driver.commandArgsFor(driver.effectiveState(), tc.tool, json.RawMessage(tc.raw)); err == nil {
				t.Fatalf("expected flag injection to be rejected, got args %v", got)
			}
		})
	}
	badDriver := newAgentDesktopDriver("--evil-session")
	if got, err := badDriver.commandArgsFor(badDriver.effectiveState(), "desktop_snapshot", nil); err == nil {
		t.Fatalf("expected invalid session ID to be rejected, got %v", got)
	}
	got, err := driver.commandArgsFor(driver.effectiveState(), "desktop_type", json.RawMessage(`{"ref":"@s1:e9","text":"--dash"}`))
	mustOK(t, err)
	if !slices.Equal(got, []string{"--headed", "--session", "qa-session", "type", "--", "@s1:e9", "--dash"}) {
		t.Fatalf("got %v", got)
	}
}

func TestDesktopSubprocessesApplyPrepareHookAndCapOutput(t *testing.T) {
	origPrepare := prepareDesktopProcess
	t.Cleanup(func() { prepareDesktopProcess = origPrepare })
	prepareCalled := 0
	prepareDesktopProcess = func(*exec.Cmd) error { prepareCalled++; return errors.New("drop privilege failed") }
	if _, err := runDisposableShellInDir(context.Background(), "", json.RawMessage(`{"command":"echo should-not-run"}`)); err == nil || prepareCalled != 1 {
		t.Fatalf("runDisposableShellInDir must fail closed on prepare error: calls=%d", prepareCalled)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-agent-desktop")
	mustOK(t, os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0755))
	driver := newAgentDesktopDriver("qa-session")
	driver.binary = fakeBin
	if _, err := driver.Execute(context.Background(), "desktop_snapshot", nil); err == nil || prepareCalled != 2 {
		t.Fatalf("agentDesktopDriver.Execute must fail closed on prepare error: calls=%d", prepareCalled)
	}
	if err := newDesktopX11Recorder(":99", filepath.Join(t.TempDir(), "out.webm")).Start(context.Background()); err == nil || prepareCalled != 3 {
		t.Fatalf("desktopX11Recorder.Start must fail closed on prepare error: calls=%d", prepareCalled)
	}
	prepareDesktopProcess = func(*exec.Cmd) error { prepareCalled++; return nil }
	res, err := runDisposableShellInDir(context.Background(), "", json.RawMessage(`{"command":"dd if=/dev/zero bs=4096 count=128 2>/dev/null | tr '\\0' 'A'"}`))
	mustOK(t, err)
	var parsed struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	mustOK(t, json.Unmarshal([]byte(res), &parsed))
	if !strings.HasSuffix(parsed.Output, "\n[output truncated]\n") || len(parsed.Output) > desktopShellMaxBytes+len("\n[output truncated]\n") {
		t.Fatalf("unexpected runaway output: len=%d", len(parsed.Output))
	}
	tmp := t.TempDir()
	realDir, symDir := filepath.Join(tmp, "real"), filepath.Join(tmp, "sym")
	mustOK(t, os.Mkdir(realDir, 0700))
	mustOK(t, os.Symlink(realDir, symDir))
	if _, err := runDisposableShellInDir(context.Background(), symDir, json.RawMessage(`{"command":"pwd"}`)); err == nil {
		t.Fatal("runDisposableShellInDir followed a symlink sandbox directory")
	}
	if out, err := driver.Execute(context.Background(), "desktop_snapshot", nil); err != nil || strings.TrimSpace(string(out)) != "ok" {
		t.Fatalf("agentDesktopDriver.Execute = (%q, %v)", string(out), err)
	}
}

func TestVNCRelayBridgesInteractiveStream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()
	ready := make(chan struct{}, 1)
	dataCh := make(chan []byte, 4)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		switch frame.Type {
		case "vnc-ready":
			ready <- struct{}{}
		case "vnc-data":
			decoded, _ := base64.StdEncoding.DecodeString(frame.Data)
			dataCh <- decoded
		}
		return nil
	})
	relay.dial = func(context.Context) (net.Conn, error) { return clientSide, nil }
	defer relay.closeAll()
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "stream-preview"}))
	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for vnc-ready")
	}
	go func() { _, _ = serverSide.Write([]byte("RFB 003.008\n")) }()
	select {
	case got := <-dataCh:
		if string(got) != "RFB 003.008\n" {
			t.Fatalf("unexpected banner: %q", string(got))
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for vnc-data")
	}
	fbu := []byte{3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0}
	clientPayload := append(append(append([]byte("RFB 003.008\n"), 1, 1), []byte{5, 1, 0, 50, 0, 50}...), fbu...)
	received := make(chan []byte, 1)
	go func() { buf := make([]byte, len(clientPayload)); _, _ = serverSide.Read(buf); received <- buf }()
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: "stream-preview", Data: base64.StdEncoding.EncodeToString(clientPayload)}))
	select {
	case got := <-received:
		if !bytes.Equal(got, clientPayload) {
			t.Fatalf("interactive relay altered client bytes:\ngot:  %x\nwant: %x", got, clientPayload)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for interactive client bytes")
	}
}

func TestVNCRelayEnforcesMaxSessionsAndRapidCloseWithoutRace(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var errorsSeen []string
	var beforeCalls int
	readyCh := make(chan string, vncMaxSessions)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		switch frame.Type {
		case "vnc-ready":
			readyCh <- frame.ID
		case "vnc-close":
			if frame.Error != "" {
				mu.Lock()
				errorsSeen = append(errorsSeen, frame.Error)
				mu.Unlock()
			}
		}
		return nil
	})
	relay.onBeforeDial = func(context.Context) error { mu.Lock(); beforeCalls++; mu.Unlock(); return nil }
	relay.dial = func(context.Context) (net.Conn, error) {
		a, b := net.Pipe()
		go func() {
			defer a.Close()
			for buf := make([]byte, 64); ; {
				if _, err := a.Read(buf); err != nil {
					return
				}
			}
		}()
		return b, nil
	}
	defer relay.closeAll()
	for i := range vncMaxSessions {
		mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "s-" + string(rune('a'+i))}))
	}
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "overflow"}))
	for range vncMaxSessions {
		select {
		case <-readyCh:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for vnc-ready")
		}
	}
	mu.Lock()
	gotErrors, gotBefore := append([]string(nil), errorsSeen...), beforeCalls
	mu.Unlock()
	if gotBefore != vncMaxSessions || len(gotErrors) != 1 || gotErrors[0] != "VNC viewer limit reached" {
		t.Fatalf("limit enforcement mismatch: before=%d errors=%v", gotBefore, gotErrors)
	}
	var wg sync.WaitGroup
	for i := range vncMaxSessions {
		id := "s-" + string(rune('a'+i))
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: id, Data: base64.StdEncoding.EncodeToString([]byte{3, 0, 0, 0, 0, 0, 0, 10, 0, 10})})
		}()
		go func() { defer wg.Done(); _ = relay.dispatch(nativeBrowserFrame{Type: "vnc-close", ID: id}) }()
	}
	wg.Wait()
}

func TestVNCRelayDispatchIsNonBlockingOrderedAndBoundsConcurrentOpens(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dialStarted, releaseDial := make(chan struct{}), make(chan struct{})
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()
	readyCh := make(chan string, 8)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-ready" {
			readyCh <- frame.ID
		}
		return nil
	})
	relay.dial = func(dialCtx context.Context) (net.Conn, error) {
		close(dialStarted)
		select {
		case <-releaseDial:
			return clientSide, nil
		case <-dialCtx.Done():
			return nil, dialCtx.Err()
		}
	}
	defer relay.closeAll()
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "ordered-1"}))
	<-dialStarted
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: "ordered-1", Data: base64.StdEncoding.EncodeToString([]byte("RFB 003.008\n"))}))
	gotData := make(chan []byte, 1)
	go func() { buf := make([]byte, 12); _, _ = serverSide.Read(buf); gotData <- buf }()
	close(releaseDial)
	select {
	case id := <-readyCh:
		if id != "ordered-1" {
			t.Fatalf("unexpected ready id: %s", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async vnc-ready")
	}
	select {
	case b := <-gotData:
		if string(b) != "RFB 003.008\n" {
			t.Fatalf("ordered vnc-data lost or corrupted: %q", string(b))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ordered vnc-data")
	}

	raceCtx, raceCancel := context.WithCancel(context.Background())
	defer raceCancel()
	gate := make(chan struct{})
	raceReady := make(chan string, vncMaxSessions+4)
	raceRelay := newVNCRelay(raceCtx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-ready" {
			raceReady <- frame.ID
		}
		return nil
	})
	raceRelay.dial = func(context.Context) (net.Conn, error) {
		<-gate
		a, b := net.Pipe()
		go func() { _, _ = a.Read(make([]byte, 16)); _ = a.Close() }()
		return b, nil
	}
	defer raceRelay.closeAll()
	var wg sync.WaitGroup
	for i := range vncMaxSessions + 4 {
		wg.Add(1)
		id := "race-" + string(rune('a'+i))
		go func() { defer wg.Done(); _ = raceRelay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: id}) }()
	}
	wg.Wait()
	close(gate)
	for range vncMaxSessions {
		select {
		case <-raceReady:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for concurrent vnc-ready")
		}
	}
	raceRelay.mu.Lock()
	active := len(raceRelay.sessions)
	raceRelay.mu.Unlock()
	if active != vncMaxSessions {
		t.Fatalf("concurrent open exceeded vncMaxSessions: got %d, want %d", active, vncMaxSessions)
	}
}
