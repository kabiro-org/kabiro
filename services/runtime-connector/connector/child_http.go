package connector

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const maxSourceBodyChunks = 1088

type sourceBodyReader struct {
	ch     chan []byte
	done   chan struct{}
	mu     sync.Mutex
	closed bool
	err    error
	cur    []byte
}

func (r *sourceBodyReader) Push(chunk []byte) bool {
	if len(chunk) == 0 {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	select {
	case r.ch <- append([]byte(nil), chunk...):
		return true
	default:
		r.closed, r.err = true, errors.New("source stream queue overflow")
		close(r.done)
		close(r.ch)
		return false
	}
}

func (r *sourceBodyReader) Close(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.closed {
		r.closed, r.err = true, err
		if err != nil {
			close(r.done)
		}
		close(r.ch)
	} else if err != nil && r.err == nil {
		r.err = err
		close(r.done)
	}
}

func (r *sourceBodyReader) Read(p []byte) (int, error) {
	for len(r.cur) == 0 {
		select {
		case <-r.done:
			r.mu.Lock()
			err := r.err
			r.mu.Unlock()
			if err != nil {
				return 0, err
			}
			return 0, io.EOF
		case chunk, ok := <-r.ch:
			if !ok {
				r.mu.Lock()
				err := r.err
				r.mu.Unlock()
				if err != nil {
					return 0, err
				}
				return 0, io.EOF
			}
			r.cur = chunk
		}
	}
	n := copy(p, r.cur)
	r.cur = r.cur[n:]
	return n, nil
}

type sourceResponseWriter struct {
	rt              *childRuntime
	streamID        string
	header          http.Header
	ctx             context.Context
	started, failed bool
}

func (w *sourceResponseWriter) Header() http.Header { return w.header }
func (w *sourceResponseWriter) Flush()              { w.WriteHeader(http.StatusOK) }
func (w *sourceResponseWriter) WriteHeader(status int) {
	if !w.started {
		w.started = true
		w.failed = w.rt.send(protocol.Message{Type: "http-response", StreamID: w.streamID, Status: status, Headers: protocol.FlattenHeaders(w.header)}) != nil
	}
}
func (w *sourceResponseWriter) Write(data []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return protocol.WriteChunks(data, 32<<10, func(chunk []byte) error {
		if w.failed || w.ctx.Err() != nil || w.rt.sendBinary(protocol.BinaryOpStreamData, 0, w.streamID, chunk) != nil {
			w.failed = true
			return errors.New("Source stream closed")
		}
		return nil
	})
}

func (rt *childRuntime) writeSourceBody(id string, chunk []byte) {
	rt.streamLock.Lock()
	body, cancel := rt.sourceBodies[id], rt.httpCancels[id]
	rt.streamLock.Unlock()
	if body != nil && len(chunk) > 0 && !body.Push(chunk) && cancel != nil {
		cancel()
	}
}

func (rt *childRuntime) endSourceBody(id string) {
	rt.streamLock.Lock()
	body := rt.sourceBodies[id]
	rt.streamLock.Unlock()
	if body != nil {
		body.Close(nil)
	}
}

func (rt *childRuntime) startHTTPRequest(ctx context.Context, msg protocol.Message) {
	if msg.StreamID == "" {
		return
	}
	reqCtx, cancel := context.WithCancel(ctx)
	var bodyStream *sourceBodyReader
	if msg.Channel == "source" && msg.BodyStream {
		bodyStream = &sourceBodyReader{ch: make(chan []byte, maxSourceBodyChunks), done: make(chan struct{})}
	}
	rt.streamLock.Lock()
	if rt.httpCancels == nil {
		rt.httpCancels = map[string]context.CancelFunc{}
	}
	if _, exists := rt.httpCancels[msg.StreamID]; exists {
		rt.streamLock.Unlock()
		cancel()
		rt.sendError(msg.StreamID, "stream already exists")
		return
	}
	rt.httpCancels[msg.StreamID] = cancel
	if bodyStream != nil {
		if rt.sourceBodies == nil {
			rt.sourceBodies = map[string]*sourceBodyReader{}
		}
		rt.sourceBodies[msg.StreamID] = bodyStream
	}
	rt.streamLock.Unlock()
	go func() {
		defer func() {
			cancel()
			if bodyStream != nil {
				bodyStream.Close(nil)
			}
			rt.streamLock.Lock()
			delete(rt.httpCancels, msg.StreamID)
			delete(rt.sourceBodies, msg.StreamID)
			rt.streamLock.Unlock()
		}()
		if msg.Channel == "source" {
			rt.handleSourceRequest(reqCtx, msg, bodyStream)
			return
		}
		rt.handleHTTPRequest(reqCtx, msg)
	}()
}

func (rt *childRuntime) handleSourceRequest(ctx context.Context, msg protocol.Message, streamBody *sourceBodyReader) {
	assignment, _, _ := rt.snapshot()
	handler := assignment.NativeSource()
	parsed, err := url.ParseRequestURI(msg.Path)
	if handler == nil || len(msg.StreamID) > 64 || err != nil || parsed.IsAbs() ||
		parsed.Host != "" || parsed.RawQuery != "" || parsed.Fragment != "" ||
		!strings.HasPrefix(parsed.Path, "/v1/workspaces/") || (msg.Method != http.MethodPost && msg.Method != http.MethodGet) {
		rt.sendError(msg.StreamID, "Source request is unavailable")
		return
	}
	var bodyReader io.Reader
	if streamBody != nil {
		bodyReader = streamBody
		stopWatch := context.AfterFunc(ctx, func() { streamBody.Close(ctx.Err()) })
		defer stopWatch()
	} else {
		body, bErr := msg.PayloadBytes()
		if bErr != nil || len(body) > 4<<20 {
			rt.sendError(msg.StreamID, "Source request is unavailable")
			return
		}
		bodyReader = bytes.NewReader(body)
	}
	w := &sourceResponseWriter{rt: rt, streamID: msg.StreamID, header: http.Header{}, ctx: ctx}
	handler(ctx, protocol.SourceRequest{Method: msg.Method, Path: parsed.Path, Headers: msg.Headers, Body: bodyReader}, w)
	w.WriteHeader(http.StatusOK)
	if !w.failed {
		_ = rt.send(protocol.Message{Type: "stream-end", StreamID: msg.StreamID})
	}
}

func (rt *childRuntime) handleHTTPRequest(ctx context.Context, msg protocol.Message) {
	if msg.StreamID == "" {
		return
	}
	assignment, _, _ := rt.snapshot()
	ch, ok := assignment.Channel(msg.Channel)
	if !ok {
		rt.sendError(msg.StreamID, "unknown channel")
		return
	}
	if msg.AppAuthorization != "" && (ch.Kind != "app" || !protocol.ValidAppAuthorization(msg.AppAuthorization)) {
		rt.sendError(msg.StreamID, "invalid App authorization")
		return
	}
	if err := rt.ensureLazyChannelReady(ctx, ch); err != nil {
		rt.sendError(msg.StreamID, err.Error())
		return
	}
	reqURL, err := channelURL(ch, msg.Path, false)
	if err != nil {
		rt.sendError(msg.StreamID, err.Error())
		return
	}
	body, err := base64.StdEncoding.DecodeString(msg.Data)
	if err != nil || len(body) > protocol.MaxMessageBytes {
		rt.sendError(msg.StreamID, "invalid request body")
		return
	}
	req, err := http.NewRequestWithContext(ctx, msg.Method, reqURL, bytes.NewReader(body))
	if err != nil {
		rt.sendError(msg.StreamID, "invalid request")
		return
	}
	copyRequestHeaders(req.Header, msg.Headers)
	if ch.Kind == "app" {
		host, err := applyAppRequestHeaders(ch, msg, req.Header)
		if err != nil {
			rt.sendError(msg.StreamID, err.Error())
			return
		}
		if host != "" {
			req.Host = host
		}
	}
	authorizeAgentRequest(req, ch, assignment)
	resp, err := rt.httpClient.Do(req)
	if err != nil {
		rt.sendError(msg.StreamID, "channel request failed")
		return
	}
	defer resp.Body.Close()
	cookies := resp.Header.Values("Set-Cookie")
	if !protocol.ValidResponseCookies(cookies) {
		rt.sendError(msg.StreamID, "invalid channel response cookies")
		return
	}
	headers := protocol.FlattenHeaders(resp.Header)
	delete(headers, "Set-Cookie")
	if rt.send(protocol.Message{Type: "http-response", StreamID: msg.StreamID, Status: resp.StatusCode, Headers: headers, Cookies: cookies}) != nil {
		return
	}
	maxBytes := int64(protocol.MaxResponseBytes)
	if isNativeAgentEventStream(ch, msg.Method, req, resp) {
		maxBytes = 0
	}
	sendFailed := false
	if err := protocol.StreamChunks(resp.Body, 32<<10, maxBytes, func(chunk []byte) error {
		if err := rt.sendBinary(protocol.BinaryOpStreamData, 0, msg.StreamID, chunk); err != nil {
			sendFailed = true
			return err
		}
		return nil
	}); err != nil {
		if !sendFailed {
			if errors.Is(err, protocol.ErrResponseTooLarge) {
				rt.sendError(msg.StreamID, err.Error())
			} else {
				rt.sendError(msg.StreamID, "read channel response")
			}
		}
		return
	}
	_ = rt.send(protocol.Message{Type: "stream-end", StreamID: msg.StreamID})
}

type lazyStartWaiter struct {
	done chan struct{}
	err  error
}

func (rt *childRuntime) ensureLazyChannelReady(ctx context.Context, ch protocol.Channel) error {
	if ch.Kind != "app" && ch.Kind != "agent" {
		return nil
	}
	assignment, _, mgrs := rt.snapshot()
	cur, ok := assignment.Channel(ch.Name)
	if !ok {
		return errors.New("unknown channel")
	}
	proc, ok := assignment.Process(cur.Name)
	if !ok || proc.ShouldAutoStart() || mgrs.processes == nil {
		return nil
	}
	rt.streamLock.Lock()
	state, _, _ := mgrs.processes.State(proc.Name)
	waiter := rt.lazyStarting[cur.Name]
	if waiter == nil && state == "running" {
		rt.streamLock.Unlock()
		return nil
	}
	if waiter == nil {
		waiter = &lazyStartWaiter{done: make(chan struct{})}
		if rt.lazyStarting == nil {
			rt.lazyStarting = map[string]*lazyStartWaiter{}
		}
		rt.lazyStarting[cur.Name] = waiter
		rt.streamLock.Unlock()
		waitCtx := rt.ctx
		if waitCtx == nil {
			waitCtx = ctx
		}
		go func() {
			err := mgrs.processes.EnsureRunning(proc.Name)
			if err == nil {
				wCtx, cancel := context.WithTimeout(waitCtx, procutil.OnDemandChannelReadinessTimeout)
				err = waitForSingleChannelWithClient(wCtx, assignment, cur, mgrs.processes, &http.Client{Timeout: 2 * time.Second}, false)
				cancel()
			}
			rt.streamLock.Lock()
			waiter.err = err
			if rt.lazyStarting[cur.Name] == waiter {
				delete(rt.lazyStarting, cur.Name)
			}
			close(waiter.done)
			rt.streamLock.Unlock()
		}()
	} else {
		rt.streamLock.Unlock()
	}
	select {
	case <-waiter.done:
		return waiter.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func isNativeAgentEventStream(ch protocol.Channel, method string, req *http.Request, resp *http.Response) bool {
	if ch.Kind != "agent" || method != http.MethodGet || resp.StatusCode != http.StatusOK ||
		!strings.EqualFold(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]), "text/event-stream") {
		return false
	}
	if req.URL.Path == "/api/event" {
		return true
	}
	parts := strings.Split(req.URL.Path, "/")
	return len(parts) == 5 && parts[1] == "api" && parts[2] == "session" && parts[3] != "" && parts[4] == "log" && req.URL.Query().Get("follow") == "true"
}

func waitForChannels(ctx context.Context, a protocol.Assignment, procs *processes.Manager) error {
	return waitForChannelsWithClient(ctx, a, procs, &http.Client{Timeout: 2 * time.Second})
}

func waitForChannelsWithClient(ctx context.Context, a protocol.Assignment, procs *processes.Manager, client *http.Client) error {
	required := make([]protocol.Channel, 0, len(a.Channels))
	for _, ch := range a.Channels {
		if ch.Kind == "ide" {
			return nil
		}
		if proc, ok := a.Process(ch.Name); ok && !proc.ShouldAutoStart() {
			continue
		}
		required = append(required, ch)
	}
	if len(required) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.ChannelReadinessTimeout)
	defer cancel()
	if len(required) == 1 {
		return waitForSingleChannelWithClient(ctx, a, required[0], procs, client, true)
	}
	probeCtx, cancelProbes := context.WithCancel(ctx)
	defer cancelProbes()
	var (
		wg           sync.WaitGroup
		firstErrOnce sync.Once
		firstErr     error
	)
	for _, ch := range required {
		wg.Go(func() {
			if err := waitForSingleChannelWithClient(probeCtx, a, ch, procs, client, true); err != nil {
				firstErrOnce.Do(func() { firstErr = err; cancelProbes() })
			}
		})
	}
	wg.Wait()
	return firstErr
}

func waitForSingleChannelWithClient(ctx context.Context, a protocol.Assignment, ch protocol.Channel, procs *processes.Manager, client *http.Client, checkAll bool) error {
	hp := ch.HealthPath
	if hp == "" {
		hp = "/"
	}
	healthURL, lastFailure, failA := strings.TrimSuffix(ch.Target, "/")+hp, "health endpoint has not responded", a
	if !checkAll {
		failA.Channels = []protocol.Channel{ch}
	}
	for attempt := 0; ; attempt++ {
		if procs != nil {
			if err := procs.StartupFailure(failA); err != nil {
				return err
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, healthURL, nil)
		if err != nil {
			return fmt.Errorf("create health request for channel %q: %w", ch.Name, err)
		}
		authorizeAgentRequest(req, ch, a)
		if resp, err := client.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
			resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 400 {
				return nil
			}
			lastFailure = fmt.Sprintf("last health response was HTTP %d", resp.StatusCode)
		} else if ctx.Err() == nil {
			lastFailure = "health connection failed"
		}
		delay := procutil.ChannelReadinessPollInterval
		if attempt == 0 {
			delay = 20 * time.Millisecond
		} else if attempt == 1 {
			delay = 50 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			detail := lastFailure
			if procs != nil {
				if out := procs.StartupDiagnostic(ch.Name, a); out != "" {
					detail += "; " + out
				}
			}
			return fmt.Errorf("channel %q did not become ready: %s: %w", ch.Name, detail, ctx.Err())
		case <-time.After(delay):
		}
	}
}
