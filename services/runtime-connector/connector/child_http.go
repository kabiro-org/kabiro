package connector

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func (rt *childRuntime) startHTTPRequest(ctx context.Context, msg protocol.Message) {
	if msg.StreamID == "" {
		return
	}
	reqCtx, cancel := context.WithCancel(ctx)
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
	rt.streamLock.Unlock()
	go func() {
		defer func() {
			cancel()
			rt.streamLock.Lock()
			delete(rt.httpCancels, msg.StreamID)
			rt.streamLock.Unlock()
		}()
		rt.handleHTTPRequest(reqCtx, msg)
	}()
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
				err = waitForSingleChannel(waitCtx, assignment, cur, mgrs.processes)
			}
			rt.streamLock.Lock()
			waiter.err = err
			delete(rt.lazyStarting, cur.Name)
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
