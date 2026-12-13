package connector

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func (runtime *childRuntime) startHTTPRequest(ctx context.Context, message protocol.Message) {
	if message.StreamID == "" {
		return
	}
	assignment, _, _ := runtime.snapshot()
	channel, declared := assignment.Channel(message.Channel)
	mutation := declared && channel.Kind == "agent" && message.Method != http.MethodGet && message.Method != http.MethodHead
	ordered := mutation || (declared && channel.Kind == "agent" && isAgentRecoveryRead(message.Method, message.Path))
	var requestContext context.Context
	var cancel context.CancelFunc
	if ordered {
		// Bound observation, not model execution. A mutation timeout before
		// headers is unknown admission and blocks later mutations while still
		// allowing read-only recovery reads to observe runtime state.
		requestContext, cancel = context.WithTimeout(ctx, procutil.OrderedRequestTimeout)
	} else {
		requestContext, cancel = context.WithCancel(ctx)
	}
	runtime.streamLock.Lock()
	if runtime.httpCancels == nil {
		runtime.httpCancels = make(map[string]context.CancelFunc)
	}
	if _, exists := runtime.httpCancels[message.StreamID]; exists {
		runtime.streamLock.Unlock()
		cancel()
		runtime.sendError(message.StreamID, "stream already exists")
		return
	}
	runtime.httpCancels[message.StreamID] = cancel
	if mutation {
		if runtime.agentMutations == nil {
			runtime.agentMutations = make(map[string]bool)
		}
		runtime.agentMutations[message.StreamID] = true
	}
	runtime.streamLock.Unlock()
	execute := func() {
		defer func() {
			cancel()
			runtime.unregisterHTTPStream(message.StreamID)
		}()
		if mutation && runtime.agentUncertain {
			runtime.sendError(message.StreamID, "Agent request outcome is uncertain; runtime recovery is required")
			return
		}
		uncertain := runtime.handleHTTPRequest(requestContext, message)
		if mutation && uncertain {
			runtime.agentUncertain = true
		}
	}
	if !ordered {
		go execute()
		return
	}
	// Enqueue synchronously in control-frame order. A Stop must not overtake
	// the durable admission of a previously forwarded OpenCode prompt.
	select {
	case runtime.agentRequests <- execute:
	default:
		cancel()
		runtime.unregisterHTTPStream(message.StreamID)
		runtime.sendError(message.StreamID, "Agent request queue is full")
	}
}

func (runtime *childRuntime) unregisterHTTPStream(streamID string) {
	runtime.streamLock.Lock()
	delete(runtime.httpCancels, streamID)
	delete(runtime.agentMutations, streamID)
	runtime.streamLock.Unlock()
}

func (runtime *childRuntime) forwardAgentRequests(ctx context.Context) {
	for {
		if ctx.Err() != nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case execute := <-runtime.agentRequests:
			execute()
		}
	}
}

// Native Inbox, retained-message and session reads establish recovery/Stop
// facts. They must observe prior mutations; live log subscriptions must not
// hold the admission queue for their lifetime.
func isAgentRecoveryRead(method, rawPath string) bool {
	if method != http.MethodGet {
		return false
	}
	path, err := url.ParseRequestURI(rawPath)
	if err != nil {
		return false
	}
	return (strings.HasPrefix(path.Path, "/api/session/") || path.Path == "/api/session") &&
		!strings.HasSuffix(path.Path, "/log")
}

// Only loss before response headers leaves upstream admission unknown. All
// pinned OpenCode mutation handlers complete their durable operation before
// responding. Stream delivery failure does not undo that admission.
func (runtime *childRuntime) handleHTTPRequest(ctx context.Context, message protocol.Message) bool {
	if message.StreamID == "" {
		return false
	}
	assignment, _, _ := runtime.snapshot()
	channel, ok := assignment.Channel(message.Channel)
	if !ok {
		runtime.sendError(message.StreamID, "unknown channel")
		return false
	}
	if message.AppAuthorization != "" && (channel.Kind != "app" || !protocol.ValidAppAuthorization(message.AppAuthorization)) {
		runtime.sendError(message.StreamID, "invalid App authorization")
		return false
	}
	if err := runtime.ensureLazyChannelReady(ctx, assignment, channel); err != nil {
		runtime.sendError(message.StreamID, err.Error())
		return false
	}
	requestURL, err := channelURL(channel, message.Path, false)
	if err != nil {
		runtime.sendError(message.StreamID, err.Error())
		return false
	}
	body, err := base64.StdEncoding.DecodeString(message.Data)
	if err != nil || len(body) > protocol.MaxMessageBytes {
		runtime.sendError(message.StreamID, "invalid request body")
		return false
	}
	request, err := http.NewRequestWithContext(ctx, message.Method, requestURL, bytes.NewReader(body))
	if err != nil {
		runtime.sendError(message.StreamID, "invalid request")
		return false
	}
	copyRequestHeaders(request.Header, message.Headers)
	if channel.Kind == "app" {
		host, err := applyAppRequestHeaders(channel, message, request.Header)
		if err != nil {
			runtime.sendError(message.StreamID, err.Error())
			return false
		}
		if host != "" {
			request.Host = host
		}
	}
	authorizeAgentRequest(request, channel, assignment)
	response, err := runtime.httpClient.Do(request)
	if err != nil {
		runtime.sendError(message.StreamID, "channel request failed")
		return true
	}
	defer response.Body.Close()
	cookies := response.Header.Values("Set-Cookie")
	if !protocol.ValidResponseCookies(cookies) {
		runtime.sendError(message.StreamID, "invalid channel response cookies")
		return false
	}
	headers := protocol.FlattenHeaders(response.Header)
	delete(headers, "Set-Cookie")
	if err := runtime.send(protocol.Message{
		Type:     "http-response",
		StreamID: message.StreamID,
		Status:   response.StatusCode,
		Headers:  headers,
		Cookies:  cookies,
	}); err != nil {
		return false
	}
	// Native subscriptions have no lifetime byte limit. Each frame is still
	// bounded and synchronously forwarded; Kabiro cancels slow readers at its
	// bounded receive buffer. Ordinary responses retain their total byte limit.
	nativeStream := isNativeAgentEventStream(channel, message.Method, request, response)
	var reader io.Reader = response.Body
	if !nativeStream {
		reader = io.LimitReader(response.Body, protocol.MaxResponseBytes+1)
	}
	buffer := make([]byte, 32<<10)
	total := 0
	for {
		count, readErr := reader.Read(buffer)
		if count > 0 {
			if !nativeStream {
				total += count
				if total > protocol.MaxResponseBytes {
					runtime.sendError(message.StreamID, "channel response exceeded limit")
					return false
				}
			}
			if err := runtime.send(protocol.Message{
				Type:     "stream-data",
				StreamID: message.StreamID,
				Data:     base64.StdEncoding.EncodeToString(buffer[:count]),
			}); err != nil {
				return false
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			runtime.sendError(message.StreamID, "read channel response")
			return false
		}
	}
	_ = runtime.send(protocol.Message{Type: "stream-end", StreamID: message.StreamID})
	return false
}

type lazyStartWaiter struct {
	done chan struct{}
	err  error
}

func (runtime *childRuntime) ensureLazyChannelReady(ctx context.Context, _ protocol.Assignment, channel protocol.Channel) error {
	if channel.Kind != "app" {
		return nil
	}
	runtime.reloadMu.RLock()
	releaseReload := true
	defer func() {
		if releaseReload {
			runtime.reloadMu.RUnlock()
		}
	}()

	assignment, _, mgrs := runtime.snapshot()
	currentChannel, ok := assignment.Channel(channel.Name)
	if !ok {
		return errors.New("unknown channel")
	}
	proc, ok := assignment.Process(currentChannel.Name)
	if !ok || proc.ShouldAutoStart() {
		return nil
	}
	procs := mgrs.processes
	if procs == nil {
		return nil
	}
	runtime.streamLock.Lock()
	state, _, _ := procs.State(proc.Name)
	if waiter := runtime.lazyStarting[currentChannel.Name]; waiter != nil {
		runtime.streamLock.Unlock()
		select {
		case <-waiter.done:
			return waiter.err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if state == "running" {
		runtime.streamLock.Unlock()
		return nil
	}
	waiter := &lazyStartWaiter{done: make(chan struct{})}
	if runtime.lazyStarting == nil {
		runtime.lazyStarting = make(map[string]*lazyStartWaiter)
	}
	runtime.lazyStarting[currentChannel.Name] = waiter
	runtime.streamLock.Unlock()

	waitCtx := runtime.ctx
	if waitCtx == nil {
		waitCtx = ctx
	}
	releaseReload = false
	go func() {
		defer runtime.reloadMu.RUnlock()
		err := procs.EnsureRunning(proc.Name)
		if err == nil {
			err = waitForSingleChannel(waitCtx, assignment, currentChannel, procs)
		}
		runtime.streamLock.Lock()
		waiter.err = err
		delete(runtime.lazyStarting, currentChannel.Name)
		close(waiter.done)
		runtime.streamLock.Unlock()
	}()
	select {
	case <-waiter.done:
		return waiter.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func isNativeAgentEventStream(channel protocol.Channel, method string, request *http.Request, response *http.Response) bool {
	if channel.Kind != "agent" || method != http.MethodGet || response.StatusCode != http.StatusOK {
		return false
	}
	mediaType := strings.TrimSpace(strings.Split(response.Header.Get("Content-Type"), ";")[0])
	if !strings.EqualFold(mediaType, "text/event-stream") {
		return false
	}
	if request.URL.Path == "/api/event" {
		return true
	}
	parts := strings.Split(request.URL.Path, "/")
	return len(parts) == 5 && parts[1] == "api" && parts[2] == "session" &&
		parts[3] != "" && parts[4] == "log" && request.URL.Query().Get("follow") == "true"
}
