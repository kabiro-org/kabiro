package browser

import (
	"bytes"
	"context"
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

func TestDesktopDriverX11StatePrivilegeDropAndVNC(t *testing.T) {
	// Agent desktop driver mapping & flag-injection rejections.
	driver := newAgentDesktopDriver("qa-session")
	check(t, driver.Name() == "agent-desktop", driver.Name())
	for _, tc := range []struct {
		tool, raw string
		want      []string
	}{
		{"desktop_snapshot", `{"app":"Chromium"}`, []string{"--headed", "--session", "qa-session", "snapshot", "--app", "Chromium", "-i", "--compact"}},
		{"desktop_click", `{"ref":"@s1:e4"}`, []string{"--headed", "--session", "qa-session", "click", "@s1:e4"}},
		{"desktop_click", `{"ref":"@s1:e4","double":true}`, []string{"--headed", "--session", "qa-session", "double-click", "@s1:e4"}},
		{"desktop_click", `{"x":320,"y":180,"button":"right"}`, []string{"--headed", "--session", "qa-session", "mouse-click", "--xy", "320,180", "--button", "right"}},
		{"desktop_type", `{"ref":"@s1:e9","text":"hello"}`, []string{"--headed", "--session", "qa-session", "type", "@s1:e9", "hello"}},
		{"desktop_type", `{"ref":"@s1:e9","text":"--dash"}`, []string{"--headed", "--session", "qa-session", "type", "--", "@s1:e9", "--dash"}},
		{"desktop_scroll", `{"direction":"down","amount":5}`, []string{"--headed", "--session", "qa-session", "scroll", "--direction", "down", "--amount", "5"}},
	} {
		got, err := driver.commandArgsFor(driver.effectiveState(), tc.tool, json.RawMessage(tc.raw))
		check(t, err == nil && slices.Equal(got, tc.want), tc.tool, got)
	}
	for _, tc := range [][2]string{
		{"desktop_snapshot", `{"app":"--exec"}`}, {"desktop_snapshot", `{"windowId":"-w"}`}, {"desktop_click", `{"ref":"--help"}`},
		{"desktop_click", `{"x":10,"y":20,"button":"--bad"}`}, {"desktop_click", `{"x":-5,"y":10}`}, {"desktop_type", `{"ref":"--bad","text":"hello"}`},
		{"desktop_press_key", `{"key":"--version"}`}, {"desktop_scroll", `{"direction":"--up"}`}, {"desktop_scroll", `{"direction":"down","ref":"-r"}`},
		{"desktop_screenshot", `{"windowId":"--all"}`}, {"desktop_launch", `{"app":"--evil"}`},
	} {
		_, err := driver.commandArgsFor(driver.effectiveState(), tc[0], json.RawMessage(tc[1]))
		check(t, err != nil, tc[0], tc[1])
	}
	badDrv := newAgentDesktopDriver("--evil-session")
	_, err := badDrv.commandArgsFor(badDrv.effectiveState(), "desktop_snapshot", nil)
	check(t, err != nil, "invalid session ID")

	// X11 capture args, cgroup threads, Xvnc readiness, raw compaction & strided YUV420 diff.
	grabA, encA := desktopX11CaptureArgs(":99", 16)
	grab, enc := strings.Join(grabA, " "), strings.Join(encA, " ")
	_, oneCPU := desktopX11CaptureArgs(":99", 1)
	xvnc := strings.Join(xvncArgs(":99", 5900), " ")
	check(t, strings.Contains(grab, "-f x11grab") && strings.Contains(grab, "-draw_mouse 1") && strings.Contains(grab, ":99.0") && strings.Contains(grab, "-pix_fmt yuv420p") && strings.Contains(grab, "-f rawvideo") && strings.Contains(enc, "-filter_threads 2") && strings.Count(enc, "-threads ") == 1 && strings.Contains(enc, "-vcodec libvpx -threads 2 -deadline realtime -cpu-used 8 -static-thresh 1000") && strings.Contains(enc, "-cues_to_front 1 -f webm") && strings.Contains(strings.Join(oneCPU, " "), "-threads 1") && strings.Contains(xvnc, "-nolisten tcp") && strings.Contains(xvnc, "-localhost") && strings.Contains(xvnc, "-rfbport 5900") && x11SocketPath(":99") == "/tmp/.X11-unix/X99" && x11LockPath(":99") == "/tmp/.X99-lock", "x11/xvnc args")

	dir := t.TempDir()
	for _, tc := range []struct {
		n, body string
		want    int
	}{{"1.5", "150000 100000\n", 2}, {"1", "100000 100000\n", 1}, {"half", "50000 100000\n", 1}, {"8cap", "800000 100000\n", 2}, {"max", "max 100000\n", 2}} {
		p := filepath.Join(dir, tc.n)
		mustOK(t, os.WriteFile(p, []byte(tc.body), 0600))
		check(t, parseCgroupCPUThreads(p) == tc.want, tc.n)
	}
	check(t, parseCgroupCPUThreads(filepath.Join(dir, "missing")) == 2, "default 2")

	rawF := func(fill byte) []byte { return bytes.Repeat([]byte{fill}, 24) }
	first, changed := rawF(0x11), rawF(0x22)
	var in, out bytes.Buffer
	in.Write(bytes.Repeat(first, 300))
	in.Write(changed)
	in.Write(bytes.Repeat(first, 150))
	var positions []int64
	mustOK(t, compactRawRecording(&in, &out, len(first), func(p int64) { positions = append(positions, p) }))
	check(t, bytes.Equal(out.Bytes(), append(append(bytes.Repeat(first, recordingMaxStillFrames), changed...), bytes.Repeat(first, recordingMaxStillFrames)...)), "compaction")
	for i, pos := range positions {
		check(t, pos == int64(i+1)*1000/recordingFPS, positions)
	}
	w, h := 64, 32
	yuvSize := w * h * 3 / 2
	fA, fB := make([]byte, yuvSize), make([]byte, yuvSize)
	for i := range w * h {
		fA[i], fB[i] = 30, 200
	}
	var yIn, yOut bytes.Buffer
	yIn.Write(bytes.Repeat(fA, recordingMaxStillFrames+5))
	yIn.Write(fB)
	diffN := 0
	mustOK(t, compactRawRecordingWithDiff(&yIn, &yOut, yuvSize, w, h, nil, func(int64, *RecordingRegion, float64) { diffN++ }))
	check(t, diffN == 1 && yOut.Len() == (recordingMaxStillFrames+1)*yuvSize, "yuv diff")
	for _, tc := range []struct {
		b []byte
		n int
	}{{rawF(1), 0}, {rawF(1), recordingMaxRawFrameBytes + 1}, {rawF(1)[:10], 24}} {
		var bad bytes.Buffer
		check(t, compactRawRecording(bytes.NewReader(tc.b), &bad, tc.n, nil) != nil && bad.Len() == 0, tc.n)
	}

	exited := make(chan error, 1)
	exited <- errors.New("exit status 1")
	start := time.Now()
	err = waitForXvncSocketReady(context.Background(), "127.0.0.1:1", "/tmp/nonexistent-x11-sock", 2*time.Second, exited)
	check(t, err != nil && strings.Contains(err.Error(), "exited before ready") && time.Since(start) < 500*time.Millisecond, err)
	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	mustOK(t, err)
	defer tcpLn.Close()
	sockDir, err := os.MkdirTemp("/tmp", "kabiro-x11-")
	mustOK(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "X99")
	check(t, waitForXvncSocketReady(context.Background(), tcpLn.Addr().String(), sockPath, 80*time.Millisecond, nil) != nil, "no X11 sock")
	unixLn, err := net.Listen("unix", sockPath)
	mustOK(t, err)
	defer unixLn.Close()
	mustOK(t, waitForXvncSocketReady(context.Background(), tcpLn.Addr().String(), sockPath, time.Second, nil))

	// Session state persistence, symlink/malformed rejection & subprocess privilege-drop fail-closed.
	stPath := filepath.Join(dir, "desktop-display.json")
	want := desktopSessionState{Display: ":99", DBusAddress: "unix:path=/tmp/kabiro-dbus-session.sock", AgentSessionID: "run-12345", RFBAddress: "127.0.0.1:5900"}
	mustOK(t, writeDesktopSessionState(stPath, want))
	got, ok := readDesktopSessionState(stPath)
	check(t, ok && got == want, got)
	for _, e := range []string{"DISPLAY=:99", "ACCESSIBILITY_ENABLED=1", "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/kabiro-dbus-session.sock", "AGENT_DESKTOP_SESSION=run-12345"} {
		check(t, slices.Contains(got.env(), e), e)
	}
	sd := newAgentDesktopDriverFromState(got)
	args, err := sd.commandArgsFor(sd.effectiveState(), "desktop_snapshot", nil)
	check(t, err == nil && slices.Contains(args, "run-12345"), args)
	linkPath := filepath.Join(dir, "link.json")
	mustOK(t, os.Symlink(stPath, linkPath))
	_, ok = readDesktopSessionState(linkPath)
	check(t, !ok, "symlink")
	for i, body := range []string{
		`{"display":"evil:99","rfbAddress":"127.0.0.1:5900"}`, `{"display":":99\nFOO=bar","rfbAddress":"127.0.0.1:5900"}`,
		`{"display":":99","agentSessionId":"--evil","rfbAddress":"127.0.0.1:5900"}`, `{"display":":99","agentSessionId":"bad id","rfbAddress":"127.0.0.1:5900"}`,
		`{"display":":99","dbusAddress":"tcp:host=1.2.3.4,port=1234","rfbAddress":"127.0.0.1:5900"}`, `{"display":":99","dbusAddress":"unix:path=/tmp/sock\nEVIL=1","rfbAddress":"127.0.0.1:5900"}`,
		`{"display":":99","dbusAddress":"unix:path=/tmp/../etc/passwd","rfbAddress":"127.0.0.1:5900"}`, `{"display":":99","rfbAddress":"10.0.0.1:5900"}`,
		`{"display":":99","rfbAddress":"127.0.0.1:5900","extra":1}`,
	} {
		p := filepath.Join(dir, "bad"+string(rune('a'+i))+".json")
		mustOK(t, os.WriteFile(p, []byte(body), 0600))
		_, ok := readDesktopSessionState(p)
		check(t, !ok, body)
	}

	origPrepare := prepareDesktopProcess
	t.Cleanup(func() { prepareDesktopProcess = origPrepare })
	called := 0
	prepareDesktopProcess = func(*exec.Cmd) error { called++; return errors.New("drop privilege failed") }
	_, e1 := runDisposableShellInDir(context.Background(), "", json.RawMessage(`{"command":"echo nope"}`))
	fakeBin := filepath.Join(dir, "fake-agent-desktop")
	mustOK(t, os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0755))
	drv := newAgentDesktopDriver("qa-session")
	drv.binary = fakeBin
	_, e2 := drv.Execute(context.Background(), "desktop_snapshot", nil)
	e3 := newDesktopX11Recorder(":99", filepath.Join(dir, "out.webm")).Start(context.Background())
	check(t, e1 != nil && e2 != nil && e3 != nil && called == 3, "privilege drop fail closed")

	prepareDesktopProcess = func(*exec.Cmd) error { called++; return nil }
	res, err := runDisposableShellInDir(context.Background(), "", json.RawMessage(`{"command":"dd if=/dev/zero bs=4096 count=128 2>/dev/null | tr '\\0' 'A'"}`))
	var parsed struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}
	check(t, err == nil && json.Unmarshal([]byte(res), &parsed) == nil && strings.HasSuffix(parsed.Output, "\n[output truncated]\n") && len(parsed.Output) <= desktopShellMaxBytes+len("\n[output truncated]\n"), "cap")
	realDir, symDir := filepath.Join(dir, "real"), filepath.Join(dir, "sym")
	mustOK(t, os.Mkdir(realDir, 0700))
	mustOK(t, os.Symlink(realDir, symDir))
	_, sErr := runDisposableShellInDir(context.Background(), symDir, json.RawMessage(`{"command":"pwd"}`))
	dOut, dErr := drv.Execute(context.Background(), "desktop_snapshot", nil)
	check(t, sErr != nil && dErr == nil && strings.TrimSpace(string(dOut)) == "ok", "sandbox/driver")

	// VNC relay interactive ordered bridge, max sessions, overflow error & concurrent open cap.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dialStarted, releaseDial := make(chan struct{}), make(chan struct{})
	srvConn, cliConn := net.Pipe()
	defer srvConn.Close()
	defer cliConn.Close()
	readyCh, dataCh := make(chan string, 4), make(chan []byte, 4)
	relay := newVNCRelay(ctx, "", func(fr nativeBrowserFrame) error {
		if fr.Type == "vnc-ready" {
			readyCh <- fr.ID
		} else if fr.Type == "vnc-data" {
			dataCh <- append([]byte(nil), fr.RawData...)
		}
		return nil
	})
	relay.dial = func(dCtx context.Context) (net.Conn, error) {
		close(dialStarted)
		select {
		case <-releaseDial:
			return cliConn, nil
		case <-dCtx.Done():
			return nil, dCtx.Err()
		}
	}
	defer relay.closeAll()
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: "s1"}))
	<-dialStarted
	clientPayload := append(append([]byte("RFB 003.008\n"), 1, 1, 5, 1, 0, 50, 0, 50), 3, 0, 0, 0, 0, 0, 0x05, 0x00, 0x02, 0xd0)
	mustOK(t, relay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: "s1", RawData: clientPayload}))
	gotClient := make(chan []byte, 1)
	go func() { buf := make([]byte, len(clientPayload)); _, _ = srvConn.Read(buf); gotClient <- buf }()
	close(releaseDial)
	go func() { _, _ = srvConn.Write([]byte("RFB 003.008\n")) }()
	check(t, awaitChan(t, readyCh, "vnc-ready") == "s1" && bytes.Equal(awaitChan(t, gotClient, "client"), clientPayload) && string(awaitChan(t, dataCh, "banner")) == "RFB 003.008\n", "vnc bridge")

	var mu sync.Mutex
	var errs []string
	var beforeCalls int
	limReady, gate := make(chan string, vncMaxSessions+4), make(chan struct{})
	limRelay := newVNCRelay(ctx, "", func(fr nativeBrowserFrame) error {
		if fr.Type == "vnc-ready" {
			limReady <- fr.ID
		} else if fr.Type == "vnc-close" && fr.Error != "" {
			mu.Lock()
			errs = append(errs, fr.Error)
			mu.Unlock()
		}
		return nil
	})
	limRelay.onBeforeDial = func(context.Context) error { mu.Lock(); beforeCalls++; mu.Unlock(); return nil }
	limRelay.dial = func(context.Context) (net.Conn, error) {
		<-gate
		a, b := net.Pipe()
		go func() {
			defer a.Close()
			for buf := make([]byte, 64); ; {
				if _, e := a.Read(buf); e != nil {
					return
				}
			}
		}()
		return b, nil
	}
	defer limRelay.closeAll()
	var wg sync.WaitGroup
	for i := range vncMaxSessions + 4 {
		wg.Add(1)
		id := "r-" + string(rune('a'+i))
		go func() { defer wg.Done(); _ = limRelay.dispatch(nativeBrowserFrame{Type: "vnc-open", ID: id}) }()
	}
	wg.Wait()
	close(gate)
	for range vncMaxSessions {
		awaitChan(t, limReady, "ready")
	}
	limRelay.mu.Lock()
	active := len(limRelay.sessions)
	limRelay.mu.Unlock()
	mu.Lock()
	check(t, active == vncMaxSessions && beforeCalls == vncMaxSessions && len(errs) == 4 && errs[0] == "VNC viewer limit reached", active, beforeCalls, errs)
	mu.Unlock()
	for i := range vncMaxSessions {
		id := "r-" + string(rune('a'+i))
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = limRelay.dispatch(nativeBrowserFrame{Type: "vnc-data", ID: id, RawData: []byte{3, 0, 0, 0, 0, 0, 0, 10, 0, 10}})
		}()
		go func() { defer wg.Done(); _ = limRelay.dispatch(nativeBrowserFrame{Type: "vnc-close", ID: id}) }()
	}
	wg.Wait()
}

type advancingDesktopRecorder struct {
	stubDesktopRecorder
	mu        sync.Mutex
	positions []int64
	idx       int
}

func (r *advancingDesktopRecorder) PositionMS() (int64, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.positions) == 0 {
		return 0, false
	}
	i := min(r.idx, len(r.positions)-1)
	r.idx++
	return r.positions[i], true
}

func TestRecordingDiffCueMergingAndPostRPCTimestamp(t *testing.T) {
	makeY := func(w, h int, v byte) []byte {
		b := make([]byte, w*h*3/2)
		for i := range w * h {
			b[i] = v
		}
		return b
	}
	paint := func(src []byte, w, x0, y0, x1, y1 int, v byte) []byte {
		dst := append([]byte(nil), src...)
		for y := y0; y < y1; y++ {
			for x := x0; x < x1; x++ {
				dst[y*w+x] = v
			}
		}
		return dst
	}

	// Small frame & 1280x720 desktop diffs: identical, toast, full-screen, cursor ignored, button detected.
	w, h := 160, 80
	base := makeY(w, h, 40)
	reg0, rat0 := diffYUV420Frame(base, base, w, h)
	reg1, rat1 := diffYUV420Frame(base, paint(base, w, 100, 8, 148, 24, 220), w, h)
	_, fullRat := diffYUV420Frame(base, makeY(w, h, 210), w, h)
	dw, dh := recordingDesktopWidth, recordingDesktopHeight
	dBase := makeY(dw, dh, 40)
	cReg, cRat := diffYUV420Frame(dBase, paint(dBase, dw, 200, 100, 224, 124, 220), dw, dh)
	bReg, bRat := diffYUV420Frame(dBase, paint(dBase, dw, 200, 100, 320, 136, 220), dw, dh)
	check(t, reg0 == nil && rat0 == 0 && reg1 != nil && reg1.X >= 0.6 && reg1.Y <= 0.15 && reg1.Width > 0.25 && rat1 > 0.04 && rat1 < 0.2 && fullRat >= 0.99 && cReg == nil && cRat == 0 && bReg != nil && bRat >= recordingMinDiffRatio, "diffs")

	// Diff coalescing, long-recording thinning keeping tail, cue merging, balanced 256-cue budgets.
	var diffs, longDiffs []RecordingCue
	var win, longWin int64
	appendDiffCue(&diffs, &win, 500, &RecordingRegion{X: 0.1, Y: 0.1, Width: 0.1, Height: 0.1}, 0.05)
	appendDiffCue(&diffs, &win, 620, &RecordingRegion{X: 0.2, Y: 0.1, Width: 0.1, Height: 0.1}, 0.09)
	appendDiffCue(&diffs, &win, 1000, &RecordingRegion{X: 0.7, Y: 0.7, Width: 0.1, Height: 0.1}, 0.04)
	for i := range recordingMaxDiffCues + 20 {
		appendDiffCue(&longDiffs, &longWin, int64(i)*500, &RecordingRegion{X: 0.1, Y: 0.1, Width: 0.1, Height: 0.1}, 0.03)
	}
	merged := mergeRecordingCues([]RecordingCue{{TimeMS: 500, Kind: "click", Region: &RecordingRegion{X: 0.1, Y: 0.2, Width: 0.1, Height: 0.05}, Label: "Save"}, {TimeMS: 9000, Kind: "key", Label: "Enter"}}, diffs, 2000)
	check(t, len(diffs) == 2 && diffs[0].Region.Width >= 0.19 && diffs[0].ChangedRatio == 0.09 && len(longDiffs) <= recordingMaxDiffCues && longDiffs[len(longDiffs)-1].TimeMS == int64(recordingMaxDiffCues+19)*500 && len(merged) == 4 && merged[0].Kind == "click" && merged[1].Kind == "diff" && merged[3].TimeMS == 2000, "cues")

	manyAct, manyDiff := make([]RecordingCue, recordingMaxCues+40), make([]RecordingCue, recordingMaxDiffCues)
	for i := range manyAct {
		manyAct[i] = RecordingCue{TimeMS: int64(i * 100), Kind: "click", Label: "Step"}
	}
	for i := range manyDiff {
		manyDiff[i] = RecordingCue{TimeMS: int64(i*150 + 50), Kind: "diff", Region: &RecordingRegion{X: 0.1, Y: 0.1, Width: 0.1, Height: 0.1}, ChangedRatio: 0.04}
	}
	bal := mergeRecordingCues(manyAct, manyDiff, 40000)
	actN, diffN := 0, 0
	for _, c := range bal {
		if c.Kind == "diff" {
			diffN++
		} else {
			actN++
		}
	}
	check(t, len(bal) == recordingMaxCues && actN == recordingMaxCues/2 && diffN == recordingMaxCues/2, actN, diffN)

	// Snapshot label extraction (escapes + secret omission), UTF-8 sanitization, region bounds & post-RPC cue timestamp.
	snap := json.RawMessage(`{"content":[{"type":"text","text":"uid=1_1 button \"Änderungen speichern\"\nuid=1_2 textbox \"E-Mail\" value=\"secret@example.com\"\nuid=1_3 StaticText \"ignored\"\nuid=1_4 textbox \"foo\\\\\" value=\"secret-token\"\nuid=1_5 button \"Say \\\"Hi\\\"\" value=\"hidden\"\nuid=1_6 textbox \"a\\\\\\\"b\" value=\"hidden\"\nuid=1_7 textbox \"\" value=\"secret-only\""}]}`)
	labels := extractSnapshotLabels(snap)
	check(t, labels["1_1"] == "Änderungen speichern" && labels["1_2"] == "E-Mail" && labels["1_3"] == "" && labels["1_4"] == `foo\` && labels["1_5"] == `Say "Hi"` && labels["1_6"] == `a\"b` && labels["1_7"] == "" && utf8.ValidString(sanitizeCueLabel(strings.Repeat("ä", 80))) && normalizeDesktopRegion(1400, 100, 50, 50) == nil && normalizeDesktopRegion(math.Inf(1), 0, 10, 10) == nil, labels)

	wk, scope := browserWorkerFixture(t)
	wk.app, wk.pageID, wk.recordingStarted, wk.snapshotLabels = "web", 1, time.Now(), map[string]string{"1_9": "Save"}
	wk.desktopRecorder = &advancingDesktopRecorder{positions: []int64{1000, 2200}}
	wk.observe = func(context.Context, RuntimeRequest, string) (*InspectionContext, error) {
		return &InspectionContext{SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: wk.assignment.RuntimeAttemptID, Generation: wk.assignment.Generation, App: "web", HeadCommit: strings.Repeat("c", 40)}, nil
	}
	scope.Call = ToolCall{Name: "browser_click", Arguments: json.RawMessage(`{"uid":"1_9"}`)}
	wk.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"content":[{"type":"text","text":"Clicked"}]}`)}
	raw, err := wk.call(scope)
	var res browserMCPContent
	check(t, err == nil && json.Unmarshal([]byte(raw), &res) == nil && res.StructuredContent != nil && *res.StructuredContent.RecordingTimeMS == 1000 && len(wk.recordingCues) == 1 && wk.recordingCues[0].Kind == "click" && wk.recordingCues[0].Label == "Save" && wk.recordingCues[0].TimeMS == 2200, "post-RPC cue")
}
