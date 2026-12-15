package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type browserDiscardInput struct{ io.Writer }

func (browserDiscardInput) Close() error { return nil }

type browserSignalInput struct{ started chan struct{} }

func (i browserSignalInput) Write(d []byte) (int, error) { i.started <- struct{}{}; return len(d), nil }
func (browserSignalInput) Close() error                  { return nil }

type stubDesktopRecorder struct {
	started, stopped  int
	startErr, stopErr error
	onStop            func(context.Context)
	pos               int64
	hasPos            bool
}

func (s *stubDesktopRecorder) Start(context.Context) error { s.started++; return s.startErr }
func (s *stubDesktopRecorder) Stop(ctx context.Context) error {
	s.stopped++
	if s.onStop != nil {
		s.onStop(ctx)
	}
	return s.stopErr
}
func (s *stubDesktopRecorder) PositionMS() (int64, bool) { return s.pos, s.hasPos }

func browserWorkerFixture(t *testing.T) (*nativeBrowserWorker, RuntimeRequest) {
	t.Helper()
	w, b, _ := nativeBrowserUnitWorker(t, true)
	w.input, w.pageID, w.app = browserDiscardInput{io.Discard}, 0, ""
	scope := b.Scope
	scope.ExpiresAt, scope.Call = time.Now().Add(20*time.Second), ToolCall{Name: "browser_open", Arguments: json.RawMessage(`{"app":"web"}`)}
	return w, scope
}

func browserScopeMessage(w *nativeBrowserWorker, scope RuntimeRequest, action string) protocol.Message {
	data, _ := json.Marshal(scope)
	return protocol.Message{Type: "operation-request", Action: action, OperationID: "operation-test", AttemptID: w.assignment.RuntimeAttemptID, Generation: w.assignment.Generation, Data: string(data)}
}

func TestBrowserNavigationRecoveryRecordingAndConfig(t *testing.T) {
	// Failed navigation cancels speculative observe & blocks replay before snapshot; page recovery.
	w, scope := browserWorkerFixture(t)
	w.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Declared App navigation exceeded its deadline"}]}`)}
	obsCancelled := make(chan struct{}, 1)
	w.observe = func(ctx context.Context, _ RuntimeRequest, _ string) (*InspectionContext, error) {
		<-ctx.Done()
		obsCancelled <- struct{}{}
		return nil, ctx.Err()
	}
	out, err := w.call(scope)
	mustOK(t, err)
	awaitSig(t, obsCancelled, time.Second, "observe cancel")
	var res browserMCPContent
	check(t, json.Unmarshal([]byte(out), &res) == nil && res.IsError && res.StructuredContent == nil && w.pendingApp == "web" && w.pageID == 0 && w.app == "" && w.lastObs == nil, "failed nav")
	_, err = w.call(scope)
	check(t, err != nil && strings.Contains(err.Error(), "browser_snapshot"), err)

	for _, pages := range []string{
		`[]`, `[{"id":2,"url":"about:blank","selected":true}]`, `[{"id":2,"url":"http://foreign.kabiro.invalid/","selected":true}]`,
		`[{"id":2,"url":"http://web.kabiro.invalid.evil/","selected":true}]`, `[{"id":2,"url":"http://web.kabiro.invalid/","selected":false}]`,
		`[{"id":0,"url":"http://web.kabiro.invalid/","selected":true}]`, `[{"id":2,"url":"http://web.kabiro.invalid/","selected":true},{"id":3,"url":"http://web.kabiro.invalid/other","selected":true}]`,
	} {
		wp := &nativeBrowserWorker{pageID: 1, app: "previous", pendingApp: "web"}
		check(t, wp.selectDeclaredPage(json.RawMessage(`{"structuredContent":{"pages":`+pages+`}}`), "web") != nil && wp.pageID == 1 && wp.app == "previous", pages)
	}
	wp := &nativeBrowserWorker{pendingApp: "web"}
	check(t, wp.selectDeclaredPage(json.RawMessage(`{"isError":true,"structuredContent":{"pages":[{"id":2,"url":"http://web.kabiro.invalid/slow","selected":true}]}}`), "web") != nil, "isError")
	mustOK(t, wp.selectDeclaredPage(json.RawMessage(`{"structuredContent":{"pages":[{"id":1,"url":"about:blank","selected":false},{"id":2,"url":"http://web.kabiro.invalid/slow","selected":true}]}}`), "web"))
	check(t, wp.pageID == 2 && wp.app == "web" && wp.pendingApp == "", "selected")

	// Recording presentation position, pending finalization polling, native lock-free ReadAt chunks, single X11 primitive.
	wr, sr := browserWorkerFixture(t)
	wr.recordingDir, wr.pageID, wr.app, wr.recordingStarted = t.TempDir(), 1, "web", time.Now().Add(-7*time.Minute)
	wr.desktopRecorder = &stubDesktopRecorder{pos: 1600, hasPos: true}
	sr.Call = ToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	wr.observe = func(context.Context, RuntimeRequest, string) (*InspectionContext, error) {
		return &InspectionContext{SessionID: sr.SessionID, TurnID: sr.TurnID, AttemptID: wr.assignment.RuntimeAttemptID, Generation: wr.assignment.Generation, App: "web", HeadCommit: strings.Repeat("c", 40)}, nil
	}
	obsPos := func(seq int) *int64 {
		wr.responses <- browserMCPReply{ID: seq, Result: json.RawMessage(`{"content":[{"type":"text","text":"Snap"}]}`)}
		raw, err := wr.call(sr)
		var r browserMCPContent
		check(t, err == nil && json.Unmarshal([]byte(raw), &r) == nil && r.StructuredContent != nil, err)
		return r.StructuredContent.RecordingTimeMS
	}
	pos := obsPos(1)
	wr.recordingEnded = time.Now()
	check(t, pos != nil && *pos == 1600 && obsPos(2) == nil, "pos")

	wpol, spol := browserWorkerFixture(t)
	wpol.recordingDir, wpol.recordingFinishWait, wpol.pageID, wpol.recordingStarted = t.TempDir(), 25*time.Millisecond, 1, time.Now().Add(-time.Minute)
	mustOK(t, os.WriteFile(filepath.Join(wpol.recordingDir, browserRecordingFile), []byte("raw-webm"), 0600))
	started, runs := make(chan struct{}, 2), atomic.Int32{}
	wpol.desktopRecorder = &stubDesktopRecorder{pos: 1200, hasPos: true, onStop: func(ctx context.Context) { runs.Add(1); started <- struct{}{}; <-ctx.Done() }}
	poll := func() protocol.Message {
		ch := make(chan protocol.Message, 1)
		go func() {
			ch <- wpol.handle(context.Background(), browserScopeMessage(wpol, spol, "browser-recording-finish"))
		}()
		return awaitChan(t, ch, "poll")
	}
	check(t, poll().Data == `{"state":"pending"}`, "first pending")
	awaitSig(t, started, time.Second, "stop start")
	for range 3 {
		v := poll()
		check(t, v.Error == "" && v.Data == `{"state":"pending"}`, v)
	}
	spol.ExpiresAt = time.Now().Add(25 * time.Second)
	check(t, wpol.handle(context.Background(), browserScopeMessage(wpol, spol, "browser-renew")).Error == "", "renew")
	wpol.cancel()
	wpol.stateMu.Lock()
	fin := wpol.recordingFinish
	wpol.stateMu.Unlock()
	awaitSig(t, fin.done, time.Second, "join")
	check(t, runs.Load() == 1, "runs")

	wc, sc := browserWorkerFixture(t)
	wc.recordingDir, wc.pageID, wc.recordingStarted, wc.recordingEnded = t.TempDir(), 1, time.Now().Add(-10*time.Second), time.Now()
	payload := append(bytes.Repeat([]byte("A"), browserRecordingChunk), []byte("tail-bytes")...)
	mustOK(t, os.WriteFile(filepath.Join(wc.recordingDir, browserRecordingFile), payload, 0600))
	pMS := int64(1500)
	wc.recordingPosMS = &pMS
	resp := wc.handle(context.Background(), browserScopeMessage(wc, sc, "browser-recording-finish"))
	var meta struct{ Bytes, DurationMS int64 }
	check(t, resp.Error == "" && json.Unmarshal([]byte(resp.Data), &meta) == nil && meta.Bytes == int64(len(payload)) && meta.DurationMS == 1500, resp.Data)
	var assembled []byte
	var handle *os.File
	for _, off := range []int64{0, browserRecordingChunk} {
		sc.Call.Arguments = json.RawMessage(`{"offset":` + strconv.FormatInt(off, 10) + `}`)
		raw, err := wc.readRecordingChunk(sc)
		mustOK(t, err)
		if handle == nil {
			handle = wc.recordingFile
		}
		var ch struct {
			Offset int64
			Data   string
		}
		mustOK(t, json.Unmarshal([]byte(raw), &ch))
		dec, err := base64.StdEncoding.DecodeString(ch.Data)
		check(t, err == nil && handle != nil && wc.recordingFile == handle && ch.Offset == off, off)
		assembled = append(assembled, dec...)
	}
	check(t, bytes.Equal(assembled, payload), "reassembled")
	wc.mu.Lock()
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			s := sc
			s.Call.Arguments = json.RawMessage(`{"offset":` + strconv.Itoa(idx*1024) + `,"length":1024}`)
			o, e := wc.readRecordingChunk(s)
			check(t, e == nil && strings.Contains(o, `"offset":`+strconv.Itoa(idx*1024)), e)
		}(i)
	}
	wg.Wait()
	wc.mu.Unlock()
	sc.Call.Arguments = json.RawMessage(`{"offset":7,"length":13}`)
	uRaw, err := wc.readRecordingChunk(sc)
	var uCh struct {
		Offset int64
		Data   string
	}
	mustOK(t, err)
	mustOK(t, json.Unmarshal([]byte(uRaw), &uCh))
	uDec, _ := base64.StdEncoding.DecodeString(uCh.Data)
	check(t, uCh.Offset == 7 && bytes.Equal(uDec, payload[7:20]), "unaligned")
	for _, bad := range []string{`{"offset":-1}`, `{"offset":` + strconv.FormatInt(int64(len(payload)), 10) + `}`, `{"offset":0,"length":-1}`, `{"offset":0,"length":` + strconv.FormatInt(browserRecordingMaxChunk+1, 10) + `}`} {
		sc.Call.Arguments = json.RawMessage(bad)
		_, e := wc.readRecordingChunk(sc)
		check(t, e != nil, bad)
	}
	mustOK(t, wc.close())
	check(t, wc.recordingFile == nil, "handle leaked")

	wx, sx := browserWorkerFixture(t)
	wx.recordingDir, wx.pageID, wx.app = t.TempDir(), 1, "web"
	recPath := filepath.Join(wx.recordingDir, browserRecordingFile)
	var capturedOut string
	var rec *stubDesktopRecorder
	rec = &stubDesktopRecorder{onStop: func(context.Context) {
		mustOK(t, os.WriteFile(recPath, []byte("indexed-x11-webm"), 0600))
		rec.pos, rec.hasPos = 1200, true
	}}
	wx.newRecorder = func(_, out string) (desktopRecorder, error) { capturedOut = out; return rec, nil }
	sRaw, err := wx.runRecordingOperation(sx, "browser-recording-start")
	fRaw, err2 := wx.runRecordingOperation(sx, "browser-recording-finish")
	check(t, err == nil && err2 == nil && strings.Contains(sRaw, `"startedAt"`) && rec.started == 1 && capturedOut == recPath && rec.stopped == 1 && wx.desktopRecorder == nil && wx.sequence == 0 && strings.Contains(fRaw, `"durationMs":1200`), "x11")
	wu, su := browserWorkerFixture(t)
	wu.pageID, wu.app = 1, "web"
	wu.newRecorder = func(string, string) (desktopRecorder, error) {
		return nil, errors.New("virtual desktop X11 display is not reachable")
	}
	_, err = wu.runRecordingOperation(su, "browser-recording-start")
	check(t, err != nil && strings.Contains(err.Error(), "X11 display") && wu.sequence == 0 && wu.recordingStarted.IsZero(), "fail closed")

	// Screenshot framing, JPEG dimension bounds & fixed Chrome flags.
	data, err := os.ReadFile("testdata/browser-fast-jpeg.jpg")
	mustOK(t, err)
	line, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 9, "result": map[string]any{"structuredContent": map[string]any{"pageId": 3}, "content": []map[string]string{{"type": "text", "text": "Shot"}, {"type": "image", "mimeType": "image/jpeg", "data": base64.StdEncoding.EncodeToString(data)}}}})
	var buf bytes.Buffer
	writer := &browserScreenshotOutput{writer: &buf}
	stream := append(append([]byte(`{"jsonrpc":"2.0","method":"notification"}`+"\n"), line...), '\n')
	for _, ch := range [][]byte{stream[:15], stream[15:71], stream[71:]} {
		n, e := writer.Write(ch)
		check(t, e == nil && n == len(ch), e)
	}
	canceled := false
	_, floodErr := (&browserScreenshotOutput{writer: &bytes.Buffer{}, cancel: func() { canceled = true }}).Write(append(bytes.Repeat([]byte("x"), (3<<20)+1), '\n'))
	check(t, bytes.Equal(buf.Bytes(), stream) && len(writer.pending) == 0 && floodErr != nil && canceled, "screenshot writer")
	canceled = false
	_, pipeErr := (&browserScreenshotOutput{writer: errWriter{}, cancel: func() { canceled = true }}).Write([]byte("{}\n"))
	check(t, pipeErr == io.ErrClosedPipe && canceled, "failed output")

	imgMsg := func(b []byte) []byte {
		raw, _ := json.Marshal(map[string]any{"content": []map[string]string{{"type": "image", "mimeType": "image/jpeg", "data": base64.StdEncoding.EncodeToString(b)}}})
		return raw
	}
	_, err = boundBrowserResult("browser_screenshot", imgMsg(data))
	mustOK(t, err)
	var ov bytes.Buffer
	_ = jpeg.Encode(&ov, image.NewRGBA(image.Rect(0, 0, 1281, 1)), nil)
	for _, bad := range [][]byte{[]byte("not a JPEG"), ov.Bytes()} {
		_, e := boundBrowserResult("browser_screenshot", imgMsg(bad))
		check(t, e != nil, "bad jpeg")
	}

	args, err := browserWorkerArguments([]protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}})
	mustOK(t, err)
	flags := strings.Join(args, "\n")
	check(t, args[0] == "/opt/kabiro/browser-mcp/entrypoint.js", "launcher")
	for _, exp := range []string{
		"--isolated", "--chrome-arg=--window-size=1280,720", "--chrome-arg=--window-position=0,0",
		"--chrome-arg=--force-renderer-accessibility", "--no-javascript-evaluation", "--no-usage-statistics", "--no-category-network",
		"--no-category-performance", "--no-category-extensions", "--no-category-experimental-webmcp", "--no-category-experimental-third-party",
		"--proxy-server=http://127.0.0.1:3128", "--chrome-arg=--proxy-bypass-list=<-loopback>", "--screenshot-max-width=1280",
		"--screenshot-max-height=720", "--allowed-url-pattern=http://web.kabiro.invalid/*", "--allowed-url-pattern=http://127.0.0.1:3000/*",
	} {
		check(t, strings.Contains(flags, exp), exp)
	}
	for _, forb := range []string{"--headless", "--experimental-screencast", "--experimental-ffmpeg-path", "--experimental-screencast-fps"} {
		check(t, !strings.Contains(flags, forb), forb)
	}
	for _, ch := range [][]protocol.Channel{nil, {{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096"}}, {{Name: "web", Kind: "app", Target: "http://169.254.169.254:80"}}, {{Name: "web*", Kind: "app", Target: "http://127.0.0.1:3000"}}, {{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "web", Kind: "app", Target: "http://127.0.0.1:3001"}}} {
		_, e := browserWorkerArguments(ch)
		check(t, e != nil, ch)
	}

	// Cold Chrome startup allowance exceeds 15s before navigation deadline.
	wc2, sc2 := browserWorkerFixture(t)
	replied := make(chan struct{})
	go func() {
		defer close(replied)
		select {
		case <-time.After(16 * time.Second):
			wc2.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"cold launch"}]}`)}
		case <-wc2.ctx.Done():
		}
	}()
	defer func() { wc2.cancel(); <-replied }()
	_, err = wc2.call(sc2)
	mustOK(t, err)
}

type errWriter struct{}

func (errWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }
