package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type browserDiscardInput struct{ io.Writer }

func (browserDiscardInput) Close() error { return nil }

type browserRecordingInput struct{ started chan struct{} }

func (i browserRecordingInput) Write(data []byte) (int, error) {
	i.started <- struct{}{}
	return len(data), nil
}
func (browserRecordingInput) Close() error { return nil }

func browserRuntimeFixture(t *testing.T) (*nativeBrowserWorker, browserRuntimeRequest) {
	t.Helper()
	w, b, _ := nativeBrowserUnitWorker(t, true)
	w.runtime.input, w.runtime.pageID, w.runtime.app = browserDiscardInput{io.Discard}, 0, ""
	scope := b.Scope
	scope.ExpiresAt, scope.Call = time.Now().Add(20*time.Second), browserToolCall{Name: "browser_open", Arguments: json.RawMessage(`{"app":"web"}`)}
	return w, scope
}

func browserScopeMessage(w *nativeBrowserWorker, scope browserRuntimeRequest, action string) protocol.Message {
	data, _ := json.Marshal(scope)
	return protocol.Message{Type: "operation-request", Action: action, OperationID: "operation-test", AttemptID: w.assignment.RuntimeAttemptID, Generation: w.assignment.Generation, Data: string(data)}
}

func writeAuthorityAtomic(t *testing.T, path, sessionID string, d time.Duration) {
	t.Helper()
	content, _ := json.Marshal(browserAuthority{SessionID: sessionID, ExpiresAt: time.Now().Add(d)})
	mustOK(t, os.WriteFile(path+".next", content, 0600))
	mustOK(t, os.Rename(path+".next", path))
}

func TestBrowserFailedNavigationDoesNotClaimCheckoutOrAppContext(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	rt.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Declared App navigation exceeded its deadline"}]}`)}
	w.observe = func(context.Context, browserRuntimeRequest, string) (*browserInspectionContext, error) {
		t.Error("failed navigation inspected Source")
		return nil, errors.New("unexpected inspection")
	}
	out, err := w.call(scope)
	mustOK(t, err)
	var res browserMCPContent
	checkf(t, json.Unmarshal([]byte(out), &res) == nil && res.IsError && res.StructuredContent == nil && len(res.Content) == 1 && res.Content[0].Text == "Declared App navigation exceeded its deadline", "claimed observation: %s", out)
	check(t, rt.pendingApp == "web" && rt.pageID == 0 && rt.app == "", "fabricated confirmed page")
	_, err = w.call(scope)
	check(t, err != nil && strings.Contains(err.Error(), "browser_snapshot"), "failed navigation replayed before observation", err)
}

func TestBrowserRecoveryRequiresExactlyOneSelectedDeclaredPage(t *testing.T) {
	for _, pages := range []string{
		`[]`, `[{"id":2,"url":"about:blank","selected":true}]`, `[{"id":2,"url":"http://foreign.kabiro.invalid/","selected":true}]`,
		`[{"id":2,"url":"http://web.kabiro.invalid.evil/","selected":true}]`, `[{"id":2,"url":"http://web.kabiro.invalid/","selected":false}]`,
		`[{"id":0,"url":"http://web.kabiro.invalid/","selected":true}]`, `[{"id":2,"url":"http://web.kabiro.invalid/","selected":true},{"id":3,"url":"http://web.kabiro.invalid/other","selected":true}]`,
	} {
		rt := &browserRuntime{pageID: 1, app: "previous", pendingApp: "web"}
		check(t, rt.selectDeclaredPage(json.RawMessage(`{"structuredContent":{"pages":`+pages+`}}`), "web") != nil && rt.pageID == 1 && rt.app == "previous" && rt.pendingApp == "web", "unconfirmed page adopted", pages)
	}
	rt := &browserRuntime{pendingApp: "web"}
	check(t, rt.selectDeclaredPage(json.RawMessage(`{"isError":true,"structuredContent":{"pages":[{"id":2,"url":"http://web.kabiro.invalid/slow","selected":true}]}}`), "web") != nil, "failed read claimed App")
	mustOK(t, rt.selectDeclaredPage(json.RawMessage(`{"structuredContent":{"pages":[{"id":1,"url":"about:blank","selected":false},{"id":2,"url":"http://web.kabiro.invalid/slow","selected":true}]}}`), "web"))
	check(t, rt.pageID == 2 && rt.app == "web" && rt.pendingApp == "", "exact declared page not adopted")
}

func TestBrowserRenewalCanKeepAnInFlightCallAlive(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	scope.ExpiresAt = time.Now().Add(time.Second)
	in := browserRecordingInput{started: make(chan struct{}, 1)}
	rt.input = in
	mustOK(t, rt.renewAuthority(scope, false))
	lease, end, err := browserAuthorityContext(rt.ctx, filepath.Join(rt.directory, "config", "authority.json"))
	mustOK(t, err)
	defer end()
	go func() { <-lease.Done(); rt.cancel() }()
	done, joined := make(chan error, 1), false
	go func() { _, err := w.call(scope); done <- err }()
	defer func() {
		rt.cancel()
		if !joined {
			<-done
		}
	}()
	awaitSig(t, in.started, time.Second, "browser call did not start")
	renewal := scope
	renewal.ExpiresAt = time.Now().Add(25 * time.Second)
	renewed := make(chan protocol.Message, 1)
	go func() { renewed <- w.handle(context.Background(), browserScopeMessage(w, renewal, "browser-renew")) }()
	select {
	case resp := <-renewed:
		check(t, resp.Error == "", "renewal failed", resp.Error)
	case <-time.After(time.Second):
		t.Fatal("renewal blocked behind browser call")
	}
	rt.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"fixture observation"}]}`)}
	select {
	case err := <-done:
		joined = true
		mustOK(t, err)
	case <-time.After(time.Second):
		t.Fatal("renewed browser call did not settle")
	}
}

func TestBrowserOpenAllowsColdChromeStartupBeforeItsNavigationDeadline(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	replied := make(chan struct{})
	go func() {
		defer close(replied)
		select {
		case <-time.After(16 * time.Second):
			rt.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Known fixture navigation outcome after cold launch"}]}`)}
		case <-rt.ctx.Done():
		}
	}()
	defer func() { rt.cancel(); <-replied }()
	_, err := w.call(scope)
	mustOK(t, err)
}

func TestBrowserRuntimeExecutionScope(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	valid := browserScopeMessage(w, scope, "browser-call")
	_, err := decodeBrowserRuntimeRequest(valid, w.assignment)
	mustOK(t, err)
	for _, mutate := range []func(*protocol.Message){
		func(m *protocol.Message) { m.AttemptID = "other-attempt" },
		func(m *protocol.Message) { m.Generation++ },
		func(m *protocol.Message) { m.OperationID = "" },
		func(m *protocol.Message) { m.Data = strings.Replace(m.Data, scope.OwnerID, "raw-secret", 1) },
		func(m *protocol.Message) { m.Data = strings.Replace(m.Data, scope.SessionID, "../escape", 1) },
		func(m *protocol.Message) { m.Data += `{}` },
		func(m *protocol.Message) { m.Data = strings.Replace(m.Data, `"turnId"`, `"unapproved"`, 1) },
	} {
		inv := valid
		mutate(&inv)
		_, err := decodeBrowserRuntimeRequest(inv, w.assignment)
		checkf(t, err != nil, "accepted invalid scope: %+v", inv)
	}
	for _, expiry := range []time.Time{time.Now().Add(-time.Second), time.Now().Add(time.Minute)} {
		scope.ExpiresAt = expiry
		_, err := decodeBrowserRuntimeRequest(browserScopeMessage(w, scope, "browser-call"), w.assignment)
		check(t, err != nil, "accepted expired or excessive lease")
		_, err = decodeBrowserRuntimeRequest(browserScopeMessage(w, scope, "browser-close"), w.assignment)
		mustOK(t, err)
	}
}

func TestBrowserRuntimeDisconnectedRequestCannotCreate(t *testing.T) {
	w, b, _ := nativeBrowserUnitWorker(t, false)
	scope := b.Scope
	scope.ExpiresAt, scope.Call = time.Now().Add(20*time.Second), browserToolCall{Name: "browser_open", Arguments: json.RawMessage(`{"app":"web"}`)}
	conn, disconnect := context.WithCancel(context.Background())
	disconnect()
	resp := w.handle(conn, browserScopeMessage(w, scope, "browser-call"))
	_, statErr := os.Stat(w.runtime.directory)
	check(t, resp.Error != "" && os.IsNotExist(statErr) && w.runtime.command == nil && w.runtime.expiresAt.IsZero(), "late request created state or execution")
}

func TestBrowserRuntimeCleanupRejectsForeignOwnerAndCannotRevive(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	foreign := scope
	foreign.OwnerID = strings.Repeat("e", 64)
	check(t, w.handle(context.Background(), browserScopeMessage(w, foreign, "browser-close")).Error != "" && w.runtime.ctx.Err() == nil && !w.runtime.closed, "foreign owner closed worker")
	for range 2 {
		check(t, w.handle(context.Background(), browserScopeMessage(w, scope, "browser-close")).Error == "", "owned close failed")
	}
	check(t, w.handle(context.Background(), browserScopeMessage(w, scope, "browser-call")).Error != "", "closed session revived")
}

func TestRecordingPresentationPositionDoesNotUseDelayedEncoderOutput(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	rt.recordingDir = t.TempDir()
	rt.pageID, rt.app, rt.recordingStarted = 1, "web", time.Now().Add(-7*time.Minute)
	scope.Call = browserToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
	mustOK(t, os.WriteFile(filepath.Join(rt.recordingDir, browserRecordingPosFile), []byte("1600\n"), 0600))
	mustOK(t, os.WriteFile(filepath.Join(rt.recordingDir, browserRecordingProgFile), []byte("frame=1\nout_time_us=100000\nframe=2\nout_time_us=200999\n"), 0600))
	w.command = func(_ context.Context, exe string, args ...string) ([]byte, error) {
		t.Fatalf("unexpected subprocess for recording position read: %s %v", exe, args)
		return nil, nil
	}
	w.observe = func(context.Context, browserRuntimeRequest, string) (*browserInspectionContext, error) {
		return &browserInspectionContext{SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: w.assignment.RuntimeAttemptID, Generation: w.assignment.Generation, App: "web", HeadCommit: strings.Repeat("c", 40)}, nil
	}
	observe := func(seq int) *int64 {
		t.Helper()
		rt.responses <- browserMCPReply{ID: seq, Result: json.RawMessage(`{"content":[{"type":"text","text":"Current App snapshot"}]}`)}
		raw, err := w.call(scope)
		var res browserMCPContent
		check(t, err == nil && json.Unmarshal([]byte(raw), &res) == nil && res.StructuredContent != nil, "recording observation unavailable", raw, err)
		return res.StructuredContent.RecordingTimeMS
	}
	pos := observe(1)
	check(t, pos != nil && *pos == 1600, "wrong presentation position", pos)
	prog := readBrowserRecordingPosition(rt.recordingDir, true)
	check(t, prog != nil && *prog == 200, "encoder progress mismatch", prog)
	rt.recordingEnded = time.Now()
	check(t, observe(2) == nil, "ended recording emitted position")
}

func TestRecordingFinishPollsOneNativeStopAndCancellationEndsIt(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	rt.recordingDir = t.TempDir()
	w.command = func(context.Context, string, ...string) ([]byte, error) { return nil, nil }
	in := browserRecordingInput{started: make(chan struct{}, 10)}
	rt.input, rt.pageID, rt.recordingStarted = in, 1, time.Now().Add(-time.Minute)
	poll := func() protocol.Message {
		t.Helper()
		res := make(chan protocol.Message, 1)
		go func() { res <- w.handle(context.Background(), browserScopeMessage(w, scope, "browser-recording-finish")) }()
		select {
		case v := <-res:
			return v
		case <-time.After(time.Second):
			rt.cancel()
			select {
			case <-res:
			case <-time.After(time.Second):
				t.Fatal("cancelled recording status did not join")
			}
			t.Fatal("recording finalization blocked status")
			return protocol.Message{}
		}
	}
	check(t, poll().Data == `{"state":"pending"}`, "unfinished encoder not pending")
	awaitSig(t, in.started, time.Second, "screencast_stop did not start")
	for range 3 {
		v := poll()
		check(t, v.Error == "" && v.Data == `{"state":"pending"}`, "polling unfinished encoder", v)
	}
	renewal := scope
	renewal.ExpiresAt = time.Now().Add(25 * time.Second)
	check(t, w.handle(context.Background(), browserScopeMessage(w, renewal, "browser-renew")).Error == "", "renewing encoder failed")
	foreign := renewal
	foreign.OwnerID = strings.Repeat("d", 64)
	check(t, w.handle(context.Background(), browserScopeMessage(w, foreign, "browser-recording-finish")).Error != "", "another owner observed finalization")
	rt.cancel()
	rt.recordingMu.Lock()
	finish := rt.recordingFinish
	rt.recordingMu.Unlock()
	awaitSig(t, finish.done, time.Second, "cancelled finalization did not join")
	rt.mu.Lock()
	defer rt.mu.Unlock()
	check(t, rt.sequence == 1, "screencast_stop was repeated", rt.sequence)
}

func TestRecordingDrainRequiresActualEncoderProgress(t *testing.T) {
	for _, advancing := range []bool{false, true} {
		t.Run(strconv.FormatBool(advancing), func(t *testing.T) {
			w, _ := browserRuntimeFixture(t)
			rt := w.runtime
			rt.recordingDir = t.TempDir()
			rt.input, rt.pageID, rt.recordingStarted = browserRecordingInput{started: make(chan struct{}, 10)}, 1, time.Now().Add(-time.Minute)
			progPath := filepath.Join(rt.recordingDir, browserRecordingProgFile)
			mustOK(t, os.WriteFile(progPath, []byte("out_time_us=0\n"), 0600))
			done := make(chan struct{})
			if advancing {
				go func() {
					defer close(done)
					for step := 1; step <= 8; step++ {
						time.Sleep(25 * time.Millisecond)
						_ = os.WriteFile(progPath, []byte("out_time_us="+strconv.Itoa(step*1000)+"\n"), 0600)
						if step == 6 {
							rt.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"content":[]}`)}
						}
					}
				}()
			} else {
				close(done)
			}
			started := time.Now()
			data, err := stopBrowserRecording(rt, 120*time.Millisecond)
			<-done
			if advancing {
				check(t, err == nil && string(data) == `{"content":[]}` && time.Since(started) > 120*time.Millisecond, "advancing encoder cut off", string(data), err)
			} else {
				check(t, err != nil && err.Error() == "recording encoder stopped making progress", "stalled encoder did not end", err)
			}
			check(t, rt.sequence == 1, "draining repeated stop command", rt.sequence)
		})
	}
}

func TestRecordingFinishAndChunksUseNativeFileIO(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	rt.recordingDir = t.TempDir()
	rt.pageID, rt.recordingStarted = 1, time.Now().Add(-10*time.Second)
	rt.recordingEnded = time.Now()
	recPath := filepath.Join(rt.recordingDir, browserRecordingFile)
	indexedPath := filepath.Join(rt.recordingDir, browserRecordingIndexedFile)
	payload := append(bytes.Repeat([]byte("A"), browserRecordingChunk), []byte("tail-bytes")...)
	mustOK(t, os.WriteFile(recPath, []byte("raw-webm"), 0600))
	mustOK(t, os.WriteFile(filepath.Join(rt.recordingDir, browserRecordingPosFile), []byte("1500\n"), 0600))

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

	raw, err := runBrowserRecordingOperation(rt, scope, "browser-recording-finish", w.command)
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
	for _, offset := range []int64{0, browserRecordingChunk} {
		scope.Call.Arguments = json.RawMessage(`{"offset":` + strconv.FormatInt(offset, 10) + `}`)
		chunkRaw, err := runBrowserRecordingOperation(rt, scope, "browser-recording-chunk", w.command)
		mustOK(t, err)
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
}

func TestBrowserAuthorityRejectsExpiredOverlongChangedAndUnknownScope(t *testing.T) {
	path := filepath.Join(t.TempDir(), "authority.json")
	for _, inv := range []browserAuthority{
		{SessionID: "browser-proof", ExpiresAt: time.Now().Add(-time.Second)},
		{SessionID: "browser-proof", ExpiresAt: time.Now().Add(time.Minute)},
		{SessionID: "../other", ExpiresAt: time.Now().Add(time.Second)},
	} {
		b, _ := json.Marshal(inv)
		mustOK(t, os.WriteFile(path, b, 0600))
		_, err := readBrowserAuthority(path)
		check(t, err != nil, "invalid browser lease accepted")
	}
	mustOK(t, os.WriteFile(path, []byte(`{"sessionId":"browser-proof","expiresAt":"2099-01-01T00:00:00Z","command":"anything"}`), 0600))
	_, err := readBrowserAuthority(path)
	check(t, err != nil, "unknown lease fields accepted")
}

func TestBrowserAuthorityEndsOnLeaseExpiryOrScopeReplacement(t *testing.T) {
	for _, tc := range []struct {
		name    string
		initial time.Duration
		replace bool
	}{
		{"expiry", 150 * time.Millisecond, false},
		{"scope replacement", 150 * time.Millisecond, true},
		{"long lease scope replacement", 5 * time.Second, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "authority.json")
			writeAuthorityAtomic(t, path, "browser-proof", tc.initial)
			ctx, cancel, err := browserAuthorityContext(context.Background(), path)
			mustOK(t, err)
			defer cancel()
			if tc.replace {
				writeAuthorityAtomic(t, path, "different-browser", time.Second)
			}
			awaitSig(t, ctx.Done(), browserAuthorityPollInterval+time.Second, "authority survived expiry or replacement")
		})
	}
}

func TestBrowserAuthorityCanRenewOnlyTheSameLiveSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "authority.json")
	writeAuthorityAtomic(t, path, "browser-proof", 250*time.Millisecond)
	ctx, cancel, err := browserAuthorityContext(context.Background(), path)
	mustOK(t, err)
	defer cancel()
	writeAuthorityAtomic(t, path, "browser-proof", 800*time.Millisecond)
	select {
	case <-ctx.Done():
		t.Fatal("live same-session renewal rejected")
	case <-time.After(400 * time.Millisecond):
	}
	cancel()
	<-ctx.Done()
	writeAuthorityAtomic(t, path, "browser-proof", time.Second)
	check(t, ctx.Err() != nil, "renewal revived canceled authority")
}

func TestDelayedBrowserCallCannotReplaceNewerExplicitRenewal(t *testing.T) {
	for _, recording := range []bool{false, true} {
		t.Run(map[bool]string{false: "App observation", true: "recording"}[recording], func(t *testing.T) {
			w, scope := browserRuntimeFixture(t)
			scope.ExpiresAt = time.Now().Add(500 * time.Millisecond)
			rt := w.runtime
			rt.expiresAt, rt.app, rt.pageID = scope.ExpiresAt, "web", 1
			renewal := scope
			renewal.ExpiresAt = time.Now().Add(2 * time.Second)
			check(t, w.handle(context.Background(), browserScopeMessage(w, renewal, "browser-renew")).Error == "", "renewal failed")
			leasePath := filepath.Join(rt.directory, "config", "authority.json")
			lease, end, err := browserAuthorityContext(rt.ctx, leasePath)
			mustOK(t, err)
			defer end()
			scope.Call = browserToolCall{Name: "browser_snapshot", Arguments: json.RawMessage(`{}`)}
			rt.responses <- browserMCPReply{ID: 1, Result: json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"Known fixture observation"}]}`)}
			if recording {
				check(t, w.handle(context.Background(), browserScopeMessage(w, scope, "browser-recording-start")).Error == "recording encoder outcome unavailable", "recording outcome mismatch")
			} else {
				_, err := w.call(scope)
				mustOK(t, err)
			}
			cur, err := readBrowserAuthority(leasePath)
			checkf(t, err == nil && cur.ExpiresAt.Equal(renewal.ExpiresAt), "delayed call replaced renewal: got %v want %v err %v", cur.ExpiresAt, renewal.ExpiresAt, err)
			select {
			case <-lease.Done():
				t.Fatal("renewal expired at older deadline")
			case <-time.After(time.Until(scope.ExpiresAt) + 100*time.Millisecond):
			}
			rt.cancel()
			awaitSig(t, lease.Done(), time.Second, "cancellation did not end lease")
			renewal.ExpiresAt = time.Now().Add(time.Second)
			check(t, w.handle(context.Background(), browserScopeMessage(w, renewal, "browser-renew")).Error != "", "renewal revived cancelled execution")
		})
	}
}

func TestExplicitBrowserRenewalCanStillShortenAndCannotReviveExpiredAuthority(t *testing.T) {
	w, scope := browserRuntimeFixture(t)
	rt := w.runtime
	rt.expiresAt = scope.ExpiresAt
	shorter := scope
	shorter.ExpiresAt = time.Now().Add(250 * time.Millisecond)
	check(t, w.handle(context.Background(), browserScopeMessage(w, shorter, "browser-renew")).Error == "", "shorten renewal failed")
	path := filepath.Join(rt.directory, "config", "authority.json")
	cur, err := readBrowserAuthority(path)
	check(t, err == nil && cur.ExpiresAt.Equal(shorter.ExpiresAt), "renewal could not shorten", cur, err)
	lease, end, err := browserAuthorityContext(rt.ctx, path)
	mustOK(t, err)
	defer end()
	awaitSig(t, lease.Done(), time.Second, "shortened authority survived deadline")
	scope.ExpiresAt = time.Now().Add(time.Second)
	check(t, w.handle(context.Background(), browserScopeMessage(w, scope, "browser-renew")).Error != "", "late renewal revived expired authority")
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

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func jpegFirstScanComponents(data []byte) int {
	if len(data) < 2 || data[0] != 0xff || data[1] != 0xd8 {
		return 0
	}
	for off := 2; off+4 < len(data); {
		if data[off] != 0xff {
			return 0
		}
		marker, length := data[off+1], int(data[off+2])<<8|int(data[off+3])
		if length < 2 || off+2+length > len(data) {
			return 0
		}
		if marker == 0xda {
			return int(data[off+4])
		}
		off += 2 + length
	}
	return 0
}

func TestBrowserWorkerNormalizesFastJPEGWithoutChangingItsEnvelope(t *testing.T) {
	data, err := os.ReadFile("testdata/browser-fast-jpeg.jpg")
	mustOK(t, err)
	check(t, jpegFirstScanComponents(data) == 1, "fixture must have 1-component scan")
	line := browserScreenshotReply(t, data)
	normalized, err := normalizeBrowserScreenshot(line)
	mustOK(t, err)
	var before, after map[string]any
	_ = json.Unmarshal(line, &before)
	_ = json.Unmarshal(normalized, &after)
	item := after["result"].(map[string]any)["content"].([]any)[1].(map[string]any)
	encoded, err := base64.StdEncoding.DecodeString(item["data"].(string))
	check(t, err == nil && jpegFirstScanComponents(encoded) == 3, "must use interleaved color scan")
	decoded, err := jpeg.Decode(bytes.NewReader(encoded))
	check(t, err == nil && decoded.Bounds() == image.Rect(0, 0, 1280, 720), "dimensions/JPEG changed", err)
	for y, exp := range map[int][3]int{90: {240, 240, 240}, 270: {220, 30, 30}, 450: {30, 30, 220}, 630: {240, 240, 240}} {
		r, g, b, _ := decoded.At(640, y).RGBA()
		checkf(t, absInt(int(r>>8)-exp[0]) <= 5 && absInt(int(g>>8)-exp[1]) <= 5 && absInt(int(b>>8)-exp[2]) <= 5, "pixels changed at row %d", y)
	}
	item["data"] = before["result"].(map[string]any)["content"].([]any)[1].(map[string]any)["data"]
	beforeB, _ := json.Marshal(before)
	afterB, _ := json.Marshal(after)
	check(t, bytes.Equal(beforeB, afterB), "normalization changed non-image MCP content")
	var output bytes.Buffer
	writer := &browserScreenshotOutput{writer: &output}
	stream := append(append([]byte(`{"jsonrpc":"2.0","method":"notification"}`+"\n"), line...), '\n')
	for _, chunk := range [][]byte{stream[:15], stream[15:71], stream[71:]} {
		n, err := writer.Write(chunk)
		check(t, err == nil && n == len(chunk), "fragmented MCP stream failed", n, err)
	}
	expected := append(append([]byte(`{"jsonrpc":"2.0","method":"notification"}`+"\n"), normalized...), '\n')
	check(t, bytes.Equal(output.Bytes(), expected) && len(writer.pending) == 0, "fragmented output mismatch")
}

func TestBrowserWorkerScreenshotOutputRejectsInvalidImagesAndEndsAuthority(t *testing.T) {
	var oversize bytes.Buffer
	_ = jpeg.Encode(&oversize, image.NewRGBA(image.Rect(0, 0, 1281, 1)), nil)
	for name, line := range map[string][]byte{"invalid-jpeg": browserScreenshotReply(t, []byte("not a JPEG")), "oversize": browserScreenshotReply(t, oversize.Bytes()), "flood": bytes.Repeat([]byte("x"), (3<<20)+1)} {
		t.Run(name, func(t *testing.T) {
			var output bytes.Buffer
			canceled := false
			w := &browserScreenshotOutput{writer: &output, cancel: func() { canceled = true }}
			_, err := w.Write(append(line, '\n'))
			check(t, err != nil && canceled && output.Len() == 0, "invalid screenshot retained authority or published bytes")
		})
	}
}

func TestBrowserWorkerScreenshotOutputLeavesOtherRepliesUntouched(t *testing.T) {
	for _, line := range []string{
		`{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"version":"1.13.0"}}}`,
		`{"jsonrpc":"2.0","id":2,"result":{"isError":true,"content":[{"type":"text","text":"App unavailable"}]}}`,
		`{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"image","mimeType":"image/png","data":"opaque"}]}}`,
	} {
		out, err := normalizeBrowserScreenshot([]byte(line))
		check(t, err == nil && string(out) == line, "non-JPEG reply changed", err)
	}
}

type browserFailedOutput struct{}

func (browserFailedOutput) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestBrowserWorkerScreenshotOutputFailureEndsAuthority(t *testing.T) {
	canceled := false
	_, err := (&browserScreenshotOutput{writer: browserFailedOutput{}, cancel: func() { canceled = true }}).Write([]byte("{}\n"))
	check(t, err == io.ErrClosedPipe && canceled, "failed output must end authority")
}

func TestBrowserWorkerFixedConfiguration(t *testing.T) {
	args, err := browserWorkerArguments([]protocol.Channel{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}})
	mustOK(t, err)
	check(t, args[0] == "/opt/kabiro/browser-mcp/entrypoint.js", "wrong launcher")
	flags := strings.Join(args, "\n")
	for _, exp := range []string{
		"--isolated", "--headless", "--no-javascript-evaluation", "--no-usage-statistics", "--no-category-network",
		"--no-category-performance", "--no-category-extensions", "--no-category-experimental-webmcp", "--no-category-experimental-third-party",
		"--proxy-server=http://127.0.0.1:3128", "--chrome-arg=--proxy-bypass-list=<-loopback>", "--screenshot-max-width=1280",
		"--screenshot-max-height=720", "--allowed-url-pattern=http://web.kabiro.invalid/*", "--allowed-url-pattern=http://127.0.0.1:3000/*",
	} {
		checkf(t, strings.Contains(flags, exp), "missing fixed flag %s", exp)
	}
}

func TestBrowserWorkerRejectsNonAppAndInvalidAssignments(t *testing.T) {
	for _, ch := range [][]protocol.Channel{
		nil, {{Name: "agent", Kind: "agent", Target: "http://127.0.0.1:4096"}},
		{{Name: "web", Kind: "app", Target: "http://169.254.169.254:80"}}, {{Name: "web*", Kind: "app", Target: "http://127.0.0.1:3000"}},
		{{Name: "web", Kind: "app", Target: "http://127.0.0.1:3000"}, {Name: "web", Kind: "app", Target: "http://127.0.0.1:3001"}},
	} {
		_, err := browserWorkerArguments(ch)
		checkf(t, err != nil, "unexpected browser authority for %+v", ch)
	}
}

func TestBrowserWorkerNativeRetainedScreenshots(t *testing.T) {
	dir := os.Getenv("KABIRO_BROWSER_RENDERING_NATIVE_RETAINED")
	if dir == "" {
		t.Skip("requires the three owned review JPEGs extracted from the verified archive")
	}
	uid, err := os.ReadFile("/run/ate/identity/uid")
	check(t, err == nil && len(strings.TrimSpace(string(uid))) == 36 && os.Geteuid() == 0, "owned Actor identity and root required")
	for i := range 3 {
		data, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("review-archived-%d.jpg", i)))
		mustOK(t, err)
		check(t, jpegFirstScanComponents(data) == 1, "original JPEG not 1-component")
		var output bytes.Buffer
		_, err = (&browserScreenshotOutput{writer: &output}).Write(append(browserScreenshotReply(t, data), '\n'))
		mustOK(t, err)
		var reply struct {
			Result struct{ Content []struct{ Type, Data string } }
		}
		mustOK(t, json.Unmarshal(output.Bytes(), &reply))
		normalized, err := base64.StdEncoding.DecodeString(reply.Result.Content[1].Data)
		check(t, err == nil && jpegFirstScanComponents(normalized) == 3, "normalization failed", err)
		before, err := jpeg.Decode(bytes.NewReader(data))
		mustOK(t, err)
		after, err := jpeg.Decode(bytes.NewReader(normalized))
		check(t, err == nil && before.Bounds() == after.Bounds(), "dimensions changed", err)
		bad, samples := 0, 0
		for y := 8; y < before.Bounds().Dy(); y += 8 {
			for x := 8; x < before.Bounds().Dx(); x += 8 {
				r1, g1, b1, _ := before.At(x, y).RGBA()
				r2, g2, b2, _ := after.At(x, y).RGBA()
				samples++
				if absInt(int(r1>>8)-int(r2>>8)) > 20 || absInt(int(g1>>8)-int(g2>>8)) > 20 || absInt(int(b1>>8)-int(b2>>8)) > 20 {
					bad++
				}
			}
		}
		checkf(t, bad <= samples/100, "too many pixels changed: %d/%d", bad, samples)
		mustOK(t, os.WriteFile(filepath.Join(dir, fmt.Sprintf("review-normalized-%d.jpg", i)), normalized, 0600))
	}
}
