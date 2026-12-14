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
	"sync/atomic"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type browserDiscardInput struct{ io.Writer }

func (browserDiscardInput) Close() error { return nil }

type browserSignalInput struct{ started chan struct{} }

func (i browserSignalInput) Write(data []byte) (int, error) {
	i.started <- struct{}{}
	return len(data), nil
}
func (browserSignalInput) Close() error { return nil }

type stubDesktopRecorder struct {
	started  int
	stopped  int
	startErr error
	stopErr  error
	onStop   func()
	pos      int64
	hasPos   bool
}

func (s *stubDesktopRecorder) Start(context.Context) error {
	s.started++
	return s.startErr
}

func (s *stubDesktopRecorder) Stop(context.Context) error {
	s.stopped++
	if s.onStop != nil {
		s.onStop()
	}
	return s.stopErr
}

func (s *stubDesktopRecorder) PositionMS() (int64, bool) {
	return s.pos, s.hasPos
}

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
	return protocol.Message{
		Type: "operation-request", Action: action, OperationID: "operation-test",
		AttemptID: w.assignment.RuntimeAttemptID, Generation: w.assignment.Generation, Data: string(data),
	}
}

func TestBrowserFailedNavigationDoesNotClaimCheckoutOrAppContext(t *testing.T) {
	w, scope := browserWorkerFixture(t)
	w.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Declared App navigation exceeded its deadline"}]}`)}
	w.observe = func(context.Context, RuntimeRequest, string) (*InspectionContext, error) {
		t.Error("failed navigation inspected Source")
		return nil, errors.New("unexpected inspection")
	}
	out, err := w.call(scope)
	mustOK(t, err)
	var res browserMCPContent
	checkf(t, json.Unmarshal([]byte(out), &res) == nil && res.IsError && res.StructuredContent == nil && len(res.Content) == 1 && res.Content[0].Text == "Declared App navigation exceeded its deadline", "claimed observation: %s", out)
	check(t, w.pendingApp == "web" && w.pageID == 0 && w.app == "", "fabricated confirmed page")
	_, err = w.call(scope)
	check(t, err != nil && strings.Contains(err.Error(), "browser_snapshot"), "failed navigation replayed before observation", err)
}

func TestBrowserRecoveryRequiresExactlyOneSelectedDeclaredPage(t *testing.T) {
	for _, pages := range []string{
		`[]`, `[{"id":2,"url":"about:blank","selected":true}]`, `[{"id":2,"url":"http://foreign.kabiro.invalid/","selected":true}]`,
		`[{"id":2,"url":"http://web.kabiro.invalid.evil/","selected":true}]`, `[{"id":2,"url":"http://web.kabiro.invalid/","selected":false}]`,
		`[{"id":0,"url":"http://web.kabiro.invalid/","selected":true}]`, `[{"id":2,"url":"http://web.kabiro.invalid/","selected":true},{"id":3,"url":"http://web.kabiro.invalid/other","selected":true}]`,
	} {
		w := &nativeBrowserWorker{pageID: 1, app: "previous", pendingApp: "web"}
		check(t, w.selectDeclaredPage(json.RawMessage(`{"structuredContent":{"pages":`+pages+`}}`), "web") != nil && w.pageID == 1 && w.app == "previous" && w.pendingApp == "web", "unconfirmed page adopted", pages)
	}
	w := &nativeBrowserWorker{pendingApp: "web"}
	check(t, w.selectDeclaredPage(json.RawMessage(`{"isError":true,"structuredContent":{"pages":[{"id":2,"url":"http://web.kabiro.invalid/slow","selected":true}]}}`), "web") != nil, "failed read claimed App")
	mustOK(t, w.selectDeclaredPage(json.RawMessage(`{"structuredContent":{"pages":[{"id":1,"url":"about:blank","selected":false},{"id":2,"url":"http://web.kabiro.invalid/slow","selected":true}]}}`), "web"))
	check(t, w.pageID == 2 && w.app == "web" && w.pendingApp == "", "exact declared page not adopted")
}

func TestBrowserOpenAllowsColdChromeStartupBeforeItsNavigationDeadline(t *testing.T) {
	w, scope := browserWorkerFixture(t)
	replied := make(chan struct{})
	go func() {
		defer close(replied)
		select {
		case <-time.After(16 * time.Second):
			w.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Known fixture navigation outcome after cold launch"}]}`)}
		case <-w.ctx.Done():
		}
	}()
	defer func() { w.cancel(); <-replied }()
	_, err := w.call(scope)
	mustOK(t, err)
}

func TestRecordingPresentationPositionDoesNotUseDelayedEncoderOutput(t *testing.T) {
	w, scope := browserWorkerFixture(t)
	w.recordingDir = t.TempDir()
	w.pageID, w.app, w.recordingStarted = 1, "web", time.Now().Add(-7*time.Minute)
	w.desktopRecorder = &stubDesktopRecorder{pos: 1600, hasPos: true}
	scope.Call = ToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	w.command = func(_ context.Context, exe string, args ...string) ([]byte, error) {
		t.Fatalf("unexpected subprocess for recording position read: %s %v", exe, args)
		return nil, nil
	}
	w.observe = func(context.Context, RuntimeRequest, string) (*InspectionContext, error) {
		return &InspectionContext{SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: w.assignment.RuntimeAttemptID, Generation: w.assignment.Generation, App: "web", HeadCommit: strings.Repeat("c", 40)}, nil
	}
	observe := func(seq int) *int64 {
		t.Helper()
		w.responses <- browserMCPReply{ID: seq, Result: json.RawMessage(`{"content":[{"type":"text","text":"Current App snapshot"}]}`)}
		raw, err := w.call(scope)
		var res browserMCPContent
		check(t, err == nil && json.Unmarshal([]byte(raw), &res) == nil && res.StructuredContent != nil, "recording observation unavailable", raw, err)
		return res.StructuredContent.RecordingTimeMS
	}
	pos := observe(1)
	check(t, pos != nil && *pos == 1600, "wrong presentation position", pos)
	w.recordingEnded = time.Now()
	check(t, observe(2) == nil, "ended recording emitted position")
}

func TestRecordingFinishPollsOnceAndCancellationEndsIt(t *testing.T) {
	w, scope := browserWorkerFixture(t)
	w.recordingDir = t.TempDir()
	w.pageID, w.recordingStarted, w.recordingEnded = 1, time.Now().Add(-time.Minute), time.Now()
	mustOK(t, os.WriteFile(filepath.Join(w.recordingDir, browserRecordingFile), []byte("raw-webm"), 0600))
	started := make(chan struct{}, 2)
	var runs atomic.Int32
	w.command = func(ctx context.Context, _ string, _ ...string) ([]byte, error) {
		runs.Add(1)
		started <- struct{}{}
		<-ctx.Done()
		return nil, ctx.Err()
	}
	poll := func() protocol.Message {
		t.Helper()
		res := make(chan protocol.Message, 1)
		go func() {
			res <- w.handle(context.Background(), browserScopeMessage(w, scope, "browser-recording-finish"))
		}()
		select {
		case v := <-res:
			return v
		case <-time.After(time.Second):
			w.cancel()
			<-res
			t.Fatal("recording finalization blocked status")
			return protocol.Message{}
		}
	}
	check(t, poll().Data == `{"state":"pending"}`, "unfinished encoder not pending")
	awaitSig(t, started, time.Second, "recording finalization did not start")
	for range 3 {
		v := poll()
		check(t, v.Error == "" && v.Data == `{"state":"pending"}`, "polling unfinished encoder", v)
	}
	renewal := scope
	renewal.ExpiresAt = time.Now().Add(25 * time.Second)
	check(t, w.handle(context.Background(), browserScopeMessage(w, renewal, "browser-renew")).Error == "", "renewing encoder failed")
	w.cancel()
	w.stateMu.Lock()
	finish := w.recordingFinish
	w.stateMu.Unlock()
	awaitSig(t, finish.done, time.Second, "cancelled finalization did not join")
	check(t, runs.Load() == 1, "finalization was repeated", runs.Load())
}

func TestRecordingFinishAndChunksUseNativeFileIO(t *testing.T) {
	w, scope := browserWorkerFixture(t)
	w.recordingDir = t.TempDir()
	w.pageID, w.recordingStarted, w.recordingEnded = 1, time.Now().Add(-10*time.Second), time.Now()
	recPath := filepath.Join(w.recordingDir, browserRecordingFile)
	indexedPath := filepath.Join(w.recordingDir, browserRecordingIndexedFile)
	payload := append(bytes.Repeat([]byte("A"), browserRecordingChunk), []byte("tail-bytes")...)
	mustOK(t, os.WriteFile(recPath, []byte("raw-webm"), 0600))
	pos := int64(1500)
	w.recordingPosMS = &pos

	var seenExes []string
	w.command = func(_ context.Context, exe string, args ...string) ([]byte, error) {
		seenExes = append(seenExes, exe)
		switch exe {
		case "/usr/bin/ffmpeg":
			mustOK(t, os.WriteFile(indexedPath, payload, 0600))
			return nil, nil
		case "/usr/bin/ffprobe":
			return []byte("1.500\n"), nil
		default:
			t.Fatalf("unexpected non-media subprocess: %s %v", exe, args)
			return nil, nil
		}
	}

	raw, err := w.runRecordingOperation(scope, "browser-recording-finish")
	mustOK(t, err)
	check(t, len(seenExes) == 2 && seenExes[0] == "/usr/bin/ffmpeg" && seenExes[1] == "/usr/bin/ffprobe", "expected only ffmpeg and ffprobe subprocesses", seenExes)
	var meta struct {
		Bytes      int64 `json:"bytes"`
		DurationMS int64 `json:"durationMs"`
	}
	mustOK(t, json.Unmarshal([]byte(raw), &meta))
	check(t, meta.Bytes == int64(len(payload)) && meta.DurationMS == 1500, "unexpected finish metadata", meta)

	// Read both chunks purely via native Go I/O without invoking w.command.
	w.command = func(_ context.Context, exe string, args ...string) ([]byte, error) {
		t.Fatalf("chunk read spawned subprocess: %s %v", exe, args)
		return nil, nil
	}
	var assembled []byte
	var handle *os.File
	for _, offset := range []int64{0, browserRecordingChunk} {
		scope.Call.Arguments = json.RawMessage(`{"offset":` + strconv.FormatInt(offset, 10) + `}`)
		chunkRaw, err := w.runRecordingOperation(scope, "browser-recording-chunk")
		mustOK(t, err)
		if handle == nil {
			handle = w.recordingFile
		}
		check(t, handle != nil && w.recordingFile == handle, "chunk read did not reuse recording file handle")
		var chunk struct {
			Offset int64  `json:"offset"`
			Data   string `json:"data"`
		}
		mustOK(t, json.Unmarshal([]byte(chunkRaw), &chunk))
		decoded, err := base64.StdEncoding.DecodeString(chunk.Data)
		mustOK(t, err)
		check(t, chunk.Offset == offset, "chunk offset mismatch", chunk.Offset, offset)
		assembled = append(assembled, decoded...)
	}
	check(t, bytes.Equal(assembled, payload), "reassembled recording bytes mismatch")

	// Unaligned offsets with custom lengths are allowed; out-of-range offsets and oversized lengths are rejected.
	scope.Call.Arguments = json.RawMessage(`{"offset":7,"length":13}`)
	unalignedRaw, err := w.runRecordingOperation(scope, "browser-recording-chunk")
	mustOK(t, err)
	var unaligned struct {
		Offset int64  `json:"offset"`
		Data   string `json:"data"`
	}
	mustOK(t, json.Unmarshal([]byte(unalignedRaw), &unaligned))
	decodedUnaligned, err := base64.StdEncoding.DecodeString(unaligned.Data)
	mustOK(t, err)
	check(t, unaligned.Offset == 7 && bytes.Equal(decodedUnaligned, payload[7:20]), "unaligned recording chunk mismatch")
	for _, badArgs := range []string{
		`{"offset":-1}`,
		`{"offset":` + strconv.FormatInt(int64(len(payload)), 10) + `}`,
		`{"offset":0,"length":-1}`,
		`{"offset":0,"length":` + strconv.FormatInt(browserRecordingMaxChunk+1, 10) + `}`,
	} {
		scope.Call.Arguments = json.RawMessage(badArgs)
		_, err := w.runRecordingOperation(scope, "browser-recording-chunk")
		check(t, err != nil, "invalid recording chunk args accepted", badArgs)
	}
	mustOK(t, w.close())
	check(t, w.recordingFile == nil, "worker close did not release recording file handle")
}

func browserScreenshotReply(t *testing.T, data []byte) []byte {
	t.Helper()
	reply, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 9, "trace": "preserved",
		"result": map[string]any{
			"structuredContent": map[string]any{"pageId": 3},
			"content":           []map[string]string{{"type": "text", "text": "Screenshot of the declared App"}, {"type": "image", "mimeType": "image/jpeg", "data": base64.StdEncoding.EncodeToString(data)}},
		},
	})
	mustOK(t, err)
	return reply
}

type browserFailedOutput struct{}

func (browserFailedOutput) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestBrowserWorkerScreenshotOutputBoundingAndResultValidation(t *testing.T) {
	data, err := os.ReadFile("testdata/browser-fast-jpeg.jpg")
	mustOK(t, err)
	line := browserScreenshotReply(t, data)

	var output bytes.Buffer
	writer := &browserScreenshotOutput{writer: &output}
	stream := append(append([]byte(`{"jsonrpc":"2.0","method":"notification"}`+"\n"), line...), '\n')
	for _, chunk := range [][]byte{stream[:15], stream[15:71], stream[71:]} {
		n, err := writer.Write(chunk)
		check(t, err == nil && n == len(chunk), "fragmented MCP stream failed", n, err)
	}
	check(t, bytes.Equal(output.Bytes(), stream) && len(writer.pending) == 0, "fragmented output mismatch")

	canceled := false
	floodWriter := &browserScreenshotOutput{writer: &bytes.Buffer{}, cancel: func() { canceled = true }}
	_, err = floodWriter.Write(append(bytes.Repeat([]byte("x"), (3<<20)+1), '\n'))
	check(t, err != nil && canceled, "oversized MCP line retained authority")

	canceled = false
	_, err = (&browserScreenshotOutput{writer: browserFailedOutput{}, cancel: func() { canceled = true }}).Write([]byte("{}\n"))
	check(t, err == io.ErrClosedPipe && canceled, "failed output must end authority")

	// boundBrowserResult accepts bounded JPEG and rejects invalid/oversized dimensions.
	validResult, err := json.Marshal(map[string]any{
		"content": []map[string]string{{"type": "image", "mimeType": "image/jpeg", "data": base64.StdEncoding.EncodeToString(data)}},
	})
	mustOK(t, err)
	_, err = boundBrowserResult("browser_screenshot", validResult)
	mustOK(t, err)

	var oversize bytes.Buffer
	_ = jpeg.Encode(&oversize, image.NewRGBA(image.Rect(0, 0, 1281, 1)), nil)
	for _, bad := range [][]byte{[]byte("not a JPEG"), oversize.Bytes()} {
		raw, _ := json.Marshal(map[string]any{
			"content": []map[string]string{{"type": "image", "mimeType": "image/jpeg", "data": base64.StdEncoding.EncodeToString(bad)}},
		})
		_, err := boundBrowserResult("browser_screenshot", raw)
		check(t, err != nil, "invalid or oversized screenshot accepted")
	}
}

func TestRecordingUsesSingleDesktopX11PrimitiveWithoutMCPFallback(t *testing.T) {
	t.Run("start-and-finish-lifecycle", func(t *testing.T) {
		w, scope := browserWorkerFixture(t)
		w.recordingDir = t.TempDir()
		w.pageID, w.app = 1, "web"
		recPath := filepath.Join(w.recordingDir, browserRecordingFile)
		indexedPath := filepath.Join(w.recordingDir, browserRecordingIndexedFile)
		var capturedOutput string
		var rec *stubDesktopRecorder
		rec = &stubDesktopRecorder{
			onStop: func() {
				mustOK(t, os.WriteFile(recPath, []byte("raw-x11-webm"), 0600))
				rec.pos, rec.hasPos = 1200, true
			},
		}
		w.newRecorder = func(_ string, outputPath string) (desktopRecorder, error) {
			capturedOutput = outputPath
			return rec, nil
		}
		w.command = func(_ context.Context, exe string, _ ...string) ([]byte, error) {
			switch exe {
			case "/usr/bin/ffmpeg":
				mustOK(t, os.WriteFile(indexedPath, []byte("indexed-x11-webm"), 0600))
				return nil, nil
			case "/usr/bin/ffprobe":
				return []byte("1.200\n"), nil
			default:
				t.Fatalf("unexpected subprocess: %s", exe)
				return nil, nil
			}
		}

		startRaw, err := w.runRecordingOperation(scope, "browser-recording-start")
		mustOK(t, err)
		check(t, strings.Contains(startRaw, `"startedAt"`) && rec.started == 1 && capturedOutput == recPath && w.sequence == 0,
			"recording start did not use single desktop X11 primitive", startRaw, rec.started, w.sequence)

		finishRaw, err := w.runRecordingOperation(scope, "browser-recording-finish")
		mustOK(t, err)
		check(t, rec.stopped == 1 && w.desktopRecorder == nil && w.sequence == 0 && strings.Contains(finishRaw, `"durationMs":1200`),
			"recording finish did not stop desktop recorder without MCP RPC", finishRaw, rec.stopped, w.sequence)
	})

	t.Run("fails-closed-when-desktop-unavailable", func(t *testing.T) {
		w, scope := browserWorkerFixture(t)
		w.pageID, w.app = 1, "web"
		w.newRecorder = func(string, string) (desktopRecorder, error) {
			return nil, errors.New("virtual desktop X11 display is not reachable")
		}
		_, err := w.runRecordingOperation(scope, "browser-recording-start")
		check(t, err != nil && strings.Contains(err.Error(), "X11 display") && w.sequence == 0 && w.recordingStarted.IsZero(),
			"unavailable desktop fell back to MCP or claimed start", err, w.sequence)
	})
}

func TestBrowserWorkerFixedConfigurationAndChannelValidation(t *testing.T) {
	args, err := browserWorkerArguments([]protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}})
	mustOK(t, err)
	check(t, args[0] == "/opt/kabiro/browser-mcp/entrypoint.js", "wrong launcher")
	flags := strings.Join(args, "\n")
	for _, exp := range []string{
		"--isolated", "--chrome-arg=--window-size=1280,720", "--chrome-arg=--window-position=0,0",
		"--chrome-arg=--force-renderer-accessibility", "--no-javascript-evaluation", "--no-usage-statistics", "--no-category-network",
		"--no-category-performance", "--no-category-extensions", "--no-category-experimental-webmcp", "--no-category-experimental-third-party",
		"--proxy-server=http://127.0.0.1:3128", "--chrome-arg=--proxy-bypass-list=<-loopback>", "--screenshot-max-width=1280",
		"--screenshot-max-height=720", "--allowed-url-pattern=http://web.kabiro.invalid/*", "--allowed-url-pattern=http://127.0.0.1:3000/*",
	} {
		checkf(t, strings.Contains(flags, exp), "missing fixed flag %s", exp)
	}
	for _, forbidden := range []string{"--headless", "--experimental-screencast", "--experimental-ffmpeg-path", "--experimental-screencast-fps"} {
		checkf(t, !strings.Contains(flags, forbidden), "removed fallback flag still present: %s", forbidden)
	}
	for _, ch := range [][]protocol.Channel{
		nil, {{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096"}},
		{{Name: "web", Kind: "app", Target: "http://169.254.169.254:80"}}, {{Name: "web*", Kind: "app", Target: "http://127.0.0.1:3000"}},
		{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "web", Kind: "app", Target: "http://127.0.0.1:3001"}},
	} {
		_, err := browserWorkerArguments(ch)
		checkf(t, err != nil, "unexpected browser authority for %+v", ch)
	}
}
