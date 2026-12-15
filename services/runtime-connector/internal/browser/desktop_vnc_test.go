package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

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
	check(t, driver.Name() == "agent-desktop", "unexpected driver name", driver.Name())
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
			checkf(t, slices.Equal(got, tc.want), "got %v, want %v", got, tc.want)
		})
	}
}

func TestDesktopX11CaptureArgsAndCompactRawRecording(t *testing.T) {
	grabArgs, encodeArgs := desktopX11CaptureArgs(":99", 2)
	grab, encode := strings.Join(grabArgs, " "), strings.Join(encodeArgs, " ")
	check(t, strings.Contains(grab, "-f x11grab") && strings.Contains(grab, "-draw_mouse 1") && strings.Contains(grab, ":99.0") && strings.Contains(grab, "-pix_fmt yuv420p") && strings.Contains(grab, "-f rawvideo"), "unexpected grab args", grab)
	check(t, strings.Contains(encode, "-threads 2 -filter_threads 2") && strings.Contains(encode, "-f rawvideo") && strings.Contains(encode, "-pix_fmt yuv420p") && strings.Contains(encode, "-video_size "+desktopGeometry) && strings.Contains(encode, "-vcodec libvpx -deadline realtime -cpu-used 8"), "unexpected encode args", encode)
	xvnc := strings.Join(xvncArgs(":99", 5900), " ")
	check(t, strings.Contains(xvnc, "-nolisten tcp") && strings.Contains(xvnc, "-localhost") && strings.Contains(xvnc, "-rfbport 5900"), "unexpected Xvnc args", xvnc)
	check(t, x11SocketPath(":99") == "/tmp/.X11-unix/X99" && x11LockPath(":99") == "/tmp/.X99-lock", "unexpected X11 paths")

	rawFrame := func(fill byte) []byte { return bytes.Repeat([]byte{fill}, 24) }
	first, changed := rawFrame(0x11), rawFrame(0x22)
	var in, out bytes.Buffer
	in.Write(bytes.Repeat(first, 300))
	in.Write(changed)
	in.Write(bytes.Repeat(first, 150))
	var positions []int64
	mustOK(t, compactRawRecording(&in, &out, len(first), func(p int64) { positions = append(positions, p) }))
	want := append(append(bytes.Repeat(first, recordingMaxStillFrames), changed...), bytes.Repeat(first, recordingMaxStillFrames)...)
	check(t, bytes.Equal(out.Bytes(), want), "compaction removed changed frame or kept idle duplicates")
	for i, pos := range positions {
		check(t, pos == int64(i+1)*1000/recordingFPS, "unexpected presentation position", positions)
	}
	for _, tc := range []struct {
		name       string
		in         []byte
		frameBytes int
	}{
		{"zero", rawFrame(1), 0},
		{"oversized", rawFrame(1), recordingMaxRawFrameBytes + 1},
		{"truncated-first", rawFrame(1)[:10], 24},
	} {
		var bad bytes.Buffer
		check(t, compactRawRecording(bytes.NewReader(tc.in), &bad, tc.frameBytes, nil) != nil && bad.Len() == 0, "accepted invalid frame input", tc.name)
	}
}

func TestWaitForXvncSocketReadyChecksBothSocketsAndEarlyExit(t *testing.T) {
	t.Run("early-exit-returns-immediately", func(t *testing.T) {
		exited := make(chan error, 1)
		exited <- errors.New("exit status 1")
		start := time.Now()
		err := waitForXvncSocketReady(context.Background(), "127.0.0.1:1", "/tmp/nonexistent-x11-sock", 2*time.Second, exited)
		check(t, err != nil && strings.Contains(err.Error(), "exited before ready") && time.Since(start) < 500*time.Millisecond, "expected immediate failure on early Xvnc exit", err)
	})
	t.Run("requires-both-rfb-and-x11-sockets", func(t *testing.T) {
		tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
		mustOK(t, err)
		defer tcpLn.Close()
		sockDir, err := os.MkdirTemp("/tmp", "kabiro-x11-")
		mustOK(t, err)
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockPath := filepath.Join(sockDir, "X99")
		check(t, waitForXvncSocketReady(context.Background(), tcpLn.Addr().String(), sockPath, 80*time.Millisecond, nil) != nil, "succeeded without X11 unix socket")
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
	check(t, ok && got == want, "session state mismatch", got)
	env := got.env()
	for _, entry := range []string{"DISPLAY=:99", "ACCESSIBILITY_ENABLED=1", "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/kabiro-dbus-session.sock", "AGENT_DESKTOP_SESSION=run-12345"} {
		check(t, slices.Contains(env, entry), "env missing", entry)
	}
	stateDriver := newAgentDesktopDriverFromState(got)
	args, err := stateDriver.commandArgsFor(stateDriver.effectiveState(), "desktop_snapshot", nil)
	mustOK(t, err)
	check(t, slices.Contains(args, "run-12345"), "missing persisted agentSessionId", args)
}

func TestDesktopSessionStateRejectsMalformedFieldsAndSymlinks(t *testing.T) {
	dir := t.TempDir()
	realFile, linkPath := filepath.Join(dir, "real.json"), filepath.Join(dir, "link.json")
	mustOK(t, writeDesktopSessionState(realFile, desktopSessionState{Display: ":99", RFBAddress: "127.0.0.1:5900"}))
	mustOK(t, os.Symlink(realFile, linkPath))
	_, ok := readDesktopSessionState(linkPath)
	check(t, !ok, "followed symlink")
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
			_, ok := readDesktopSessionState(p)
			check(t, !ok, "accepted malformed state", tc.body)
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
			_, err := driver.commandArgsFor(driver.effectiveState(), tc.tool, json.RawMessage(tc.raw))
			check(t, err != nil, "flag injection accepted")
		})
	}
	badDriver := newAgentDesktopDriver("--evil-session")
	_, err := badDriver.commandArgsFor(badDriver.effectiveState(), "desktop_snapshot", nil)
	check(t, err != nil, "invalid session ID accepted")
	got, err := driver.commandArgsFor(driver.effectiveState(), "desktop_type", json.RawMessage(`{"ref":"@s1:e9","text":"--dash"}`))
	mustOK(t, err)
	check(t, slices.Equal(got, []string{"--headed", "--session", "qa-session", "type", "--", "@s1:e9", "--dash"}), "unexpected dash type args", got)
}

func TestDesktopSubprocessesApplyPrepareHookAndCapOutput(t *testing.T) {
	origPrepare := prepareDesktopProcess
	t.Cleanup(func() { prepareDesktopProcess = origPrepare })
	prepareCalled := 0
	prepareDesktopProcess = func(*exec.Cmd) error { prepareCalled++; return errors.New("drop privilege failed") }
	_, err := runDisposableShellInDir(context.Background(), "", json.RawMessage(`{"command":"echo should-not-run"}`))
	check(t, err != nil && prepareCalled == 1, "shell did not fail closed")
	fakeBin := filepath.Join(t.TempDir(), "fake-agent-desktop")
	mustOK(t, os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0755))
	driver := newAgentDesktopDriver("qa-session")
	driver.binary = fakeBin
	_, err = driver.Execute(context.Background(), "desktop_snapshot", nil)
	check(t, err != nil && prepareCalled == 2, "driver did not fail closed")
	err = newDesktopX11Recorder(":99", filepath.Join(t.TempDir(), "out.webm")).Start(context.Background())
	check(t, err != nil && prepareCalled == 3, "recorder did not fail closed")
	prepareDesktopProcess = func(*exec.Cmd) error { prepareCalled++; return nil }
	res, err := runDisposableShellInDir(context.Background(), "", json.RawMessage(`{"command":"dd if=/dev/zero bs=4096 count=128 2>/dev/null | tr '\\0' 'A'"}`))
	mustOK(t, err)
	var parsed struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	mustOK(t, json.Unmarshal([]byte(res), &parsed))
	check(t, strings.HasSuffix(parsed.Output, "\n[output truncated]\n") && len(parsed.Output) <= desktopShellMaxBytes+len("\n[output truncated]\n"), "unexpected runaway output", len(parsed.Output))
	tmp := t.TempDir()
	realDir, symDir := filepath.Join(tmp, "real"), filepath.Join(tmp, "sym")
	mustOK(t, os.Mkdir(realDir, 0700))
	mustOK(t, os.Symlink(realDir, symDir))
	_, err = runDisposableShellInDir(context.Background(), symDir, json.RawMessage(`{"command":"pwd"}`))
	check(t, err != nil, "followed symlink sandbox directory")
	out, err := driver.Execute(context.Background(), "desktop_snapshot", nil)
	check(t, err == nil && strings.TrimSpace(string(out)) == "ok", "driver execute failed", string(out), err)
}

func TestVNCRelayBridgesInteractiveStream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()
	ready, dataCh := make(chan struct{}, 1), make(chan []byte, 4)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-ready" {
			ready <- struct{}{}
		} else if frame.Type == "vnc-data" {
			decoded, _ := base64.StdEncoding.DecodeString(frame.Data)
			dataCh <- decoded
		}
		return nil
	})
	relay.dial = func(context.Context) (net.Conn, error) { return clientSide, nil }
	defer relay.closeAll()
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "stream-preview"}))
	awaitSig(t, ready, time.Second, "timed out waiting for vnc-ready")
	go func() { _, _ = serverSide.Write([]byte("RFB 003.008\n")) }()
	check(t, string(awaitChan(t, dataCh, "timed out waiting for vnc-data")) == "RFB 003.008\n", "unexpected banner")
	fbu := []byte{3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0}
	clientPayload := append(append(append([]byte("RFB 003.008\n"), 1, 1), []byte{5, 1, 0, 50, 0, 50}...), fbu...)
	received := make(chan []byte, 1)
	go func() { buf := make([]byte, len(clientPayload)); _, _ = serverSide.Read(buf); received <- buf }()
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: "stream-preview", Data: b64(clientPayload)}))
	check(t, bytes.Equal(awaitChan(t, received, "timed out waiting for client bytes"), clientPayload), "client bytes altered")
}

func TestVNCRelayEnforcesMaxSessionsAndRapidCloseWithoutRace(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var errorsSeen []string
	var beforeCalls int
	readyCh := make(chan string, vncMaxSessions)
	relay := newVNCRelay(ctx, "", func(frame nativeBrowserFrame) error {
		if frame.Type == "vnc-ready" {
			readyCh <- frame.ID
		} else if frame.Type == "vnc-close" && frame.Error != "" {
			mu.Lock()
			errorsSeen = append(errorsSeen, frame.Error)
			mu.Unlock()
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
		awaitChan(t, readyCh, "timed out waiting for vnc-ready")
	}
	mu.Lock()
	gotErrors, gotBefore := append([]string(nil), errorsSeen...), beforeCalls
	mu.Unlock()
	checkf(t, gotBefore == vncMaxSessions && len(gotErrors) == 1 && gotErrors[0] == "VNC viewer limit reached", "limit mismatch: before=%d errors=%v", gotBefore, gotErrors)
	var wg sync.WaitGroup
	for i := range vncMaxSessions {
		id := "s-" + string(rune('a'+i))
		wg.Add(2)
		go func() { defer wg.Done(); _ = relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: id, Data: b64([]byte{3, 0, 0, 0, 0, 0, 0, 10, 0, 10})}) }()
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
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: "ordered-1", Data: b64([]byte("RFB 003.008\n"))}))
	gotData := make(chan []byte, 1)
	go func() { buf := make([]byte, 12); _, _ = serverSide.Read(buf); gotData <- buf }()
	close(releaseDial)
	check(t, awaitChan(t, readyCh, "timed out waiting for async vnc-ready") == "ordered-1", "unexpected ready id")
	check(t, string(awaitChan(t, gotData, "timed out waiting for ordered vnc-data")) == "RFB 003.008\n", "ordered vnc-data mismatch")

	raceCtx, raceCancel := context.WithCancel(context.Background())
	defer raceCancel()
	gate, raceReady := make(chan struct{}), make(chan string, vncMaxSessions+4)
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
		awaitChan(t, raceReady, "timed out waiting for concurrent vnc-ready")
	}
	raceRelay.mu.Lock()
	active := len(raceRelay.sessions)
	raceRelay.mu.Unlock()
	checkf(t, active == vncMaxSessions, "concurrent open exceeded vncMaxSessions: got %d", active)
}

func TestRecordingDiffAndCueMerging(t *testing.T) {
	w, h := 160, 80
	frameSize := w * h * 3 / 2
	base := make([]byte, frameSize)
	for i := range w * h {
		base[i] = 40
	}
	if reg, ratio := diffYUV420Frame(base, base, w, h); reg != nil || ratio != 0 {
		t.Fatalf("identical frames should not produce a diff: %+v %v", reg, ratio)
	}

	// Localized toast change in top-right quadrant.
	toast := append([]byte(nil), base...)
	for y := 8; y < 24; y++ {
		for x := 100; x < 148; x++ {
			toast[y*w+x] = 220
		}
	}
	reg, ratio := diffYUV420Frame(base, toast, w, h)
	check(t, reg != nil && reg.X >= 0.6 && reg.Y <= 0.15 && reg.Width > 0.25 && ratio > 0.04 && ratio < 0.2, "unexpected localized diff region", reg, ratio)

	// Full-screen change.
	full := append([]byte(nil), base...)
	for i := range w * h {
		full[i] = 210
	}
	_, fullRatio := diffYUV420Frame(base, full, w, h)
	check(t, fullRatio >= 0.99, "expected full-frame ratio", fullRatio)

	// Coalescing nearby diff cues + in-place thinning past cap + merging action/diff cues.
	var diffs []RecordingCue
	var window int64
	appendDiffCue(&diffs, &window, 500, &RecordingRegion{X: 0.1, Y: 0.1, Width: 0.1, Height: 0.1}, 0.05)
	appendDiffCue(&diffs, &window, 620, &RecordingRegion{X: 0.2, Y: 0.1, Width: 0.1, Height: 0.1}, 0.09)
	appendDiffCue(&diffs, &window, 1000, &RecordingRegion{X: 0.7, Y: 0.7, Width: 0.1, Height: 0.1}, 0.04)
	check(t, len(diffs) == 2 && diffs[0].Region.Width >= 0.19 && diffs[0].ChangedRatio == 0.09, "diff coalescing mismatch", diffs)

	// Long recording thinning keeps tail diffs instead of dropping them.
	var longDiffs []RecordingCue
	var longWin int64
	for i := range recordingMaxDiffCues + 20 {
		appendDiffCue(&longDiffs, &longWin, int64(i)*500, &RecordingRegion{X: 0.1, Y: 0.1, Width: 0.1, Height: 0.1}, 0.03)
	}
	check(t, len(longDiffs) <= recordingMaxDiffCues && longDiffs[len(longDiffs)-1].TimeMS == int64(recordingMaxDiffCues+19)*500, "long diff thinning dropped tail", len(longDiffs), longDiffs[len(longDiffs)-1].TimeMS)

	// Snapshot label extraction skips field values and truncates UTF-8 safely.
	snap := json.RawMessage(`{"content":[{"type":"text","text":"uid=1_1 button \"Änderungen speichern\"\nuid=1_2 textbox \"E-Mail\" value=\"secret@example.com\"\nuid=1_3 StaticText \"ignored\""}]}`)
	labels := extractSnapshotLabels(snap)
	check(t, labels["1_1"] == "Änderungen speichern" && labels["1_2"] == "E-Mail" && labels["1_3"] == "", "unexpected snapshot labels", labels)
	check(t, utf8.ValidString(sanitizeCueLabel(strings.Repeat("ä", 80))), "sanitizeCueLabel produced invalid UTF-8")
	check(t, normalizeDesktopRegion(1400, 100, 50, 50) == nil && normalizeDesktopRegion(math.Inf(1), 0, 10, 10) == nil, "off-screen or Inf region was not rejected")

	actions := []RecordingCue{
		{TimeMS: 500, Kind: "click", Region: &RecordingRegion{X: 0.1, Y: 0.2, Width: 0.1, Height: 0.05}, Label: "Save"},
		{TimeMS: 9000, Kind: "key", Label: "Enter"},
	}
	merged := mergeRecordingCues(actions, diffs, 2000)
	check(t, len(merged) == 4 && merged[0].Kind == "click" && merged[1].Kind == "diff" && merged[3].TimeMS == 2000, "unexpected merged cue order/clamping", merged)
}
