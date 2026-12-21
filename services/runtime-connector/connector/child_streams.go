package connector

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	childWSWriteQueueSize = 32
	childWSWriteTimeout   = 10 * time.Second
)

var errStreamClosed = errors.New("stream closed")

type streamSink interface {
	Write(protocol.Message) error
	Close()
}

type managedStream struct {
	write        func(protocol.Message) (bool, error)
	close        func()
	closeOnError bool
}

func (m *managedStream) Write(msg protocol.Message) error {
	if handled, err := m.write(msg); !handled {
		return errors.New("unknown stream")
	} else {
		return err
	}
}
func (m *managedStream) Close() { m.close() }

type wsFrame struct {
	messageType int
	data        []byte
}

type wsStream struct {
	conn      *websocket.Conn
	queue     *procutil.WriteQueue[wsFrame]
	closeOnce sync.Once
}

func newWSStream(conn *websocket.Conn) *wsStream {
	return &wsStream{conn: conn, queue: procutil.NewWriteQueue[wsFrame](childWSWriteQueueSize)}
}

func (s *wsStream) Write(msg protocol.Message) error {
	data, err := msg.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes || (msg.MessageType != websocket.TextMessage && msg.MessageType != websocket.BinaryMessage) {
		return errors.New("invalid WebSocket message")
	}
	if s.queue.Enqueue(wsFrame{msg.MessageType, data}) != nil {
		s.Close()
		return errStreamClosed
	}
	return nil
}

func (s *wsStream) Close() { s.closeOnce.Do(func() { s.queue.Close(); _ = s.conn.Close() }) }

func (s *wsStream) writeLoop(onFailure func()) {
	for fr, ok := s.queue.Pop(); ok; fr, ok = s.queue.Pop() {
		if s.conn.SetWriteDeadline(time.Now().Add(childWSWriteTimeout)) != nil || s.conn.WriteMessage(fr.messageType, fr.data) != nil {
			onFailure()
			return
		}
	}
}

func (rt *childRuntime) registerStream(id string, sink streamSink) bool {
	rt.streamLock.Lock()
	defer rt.streamLock.Unlock()
	if rt.streams == nil {
		rt.streams = map[string]streamSink{}
	}
	if _, exists := rt.streams[id]; exists {
		return false
	}
	rt.streams[id] = sink
	return true
}

func (rt *childRuntime) removeStream(id string, sink streamSink) {
	rt.streamLock.Lock()
	if rt.streams[id] == sink {
		delete(rt.streams, id)
	}
	rt.streamLock.Unlock()
}

func (rt *childRuntime) attachManagedStream(id string, sink *managedStream, attach func() bool) {
	if !rt.registerStream(id, sink) {
		rt.sendError(id, "stream already exists")
		return
	}
	if !attach() {
		rt.removeStream(id, sink)
	}
}

func (rt *childRuntime) openWebSocket(ctx context.Context, msg protocol.Message) {
	if msg.StreamID == "" {
		return
	}
	assignment, _, mgrs := rt.snapshot()
	ch, ok := assignment.Channel(msg.Channel)
	if msg.AppAuthorization != "" && (!ok || ch.Kind != "app" ||
		msg.Channel == "terminal" || msg.Channel == "language" || msg.Channel == "ssh" ||
		!protocol.ValidAppAuthorization(msg.AppAuthorization)) {
		rt.sendError(msg.StreamID, "invalid App authorization")
		return
	}
	switch msg.Channel {
	case "terminal":
		if mgrs.terminals == nil {
			rt.sendError(msg.StreamID, "terminal is unavailable")
			return
		}
		rt.attachManagedStream(msg.StreamID, &managedStream{write: mgrs.terminals.Write, close: func() { mgrs.terminals.Detach(msg.StreamID) }}, func() bool { return mgrs.terminals.Attach(msg) })
		return
	case "ssh":
		if mgrs.ssh == nil {
			rt.sendError(msg.StreamID, "SSH is only available in development Workspaces")
			return
		}
		rt.attachManagedStream(msg.StreamID, &managedStream{write: mgrs.ssh.Write, close: func() { mgrs.ssh.Detach(msg.StreamID) }, closeOnError: true}, func() bool { return mgrs.ssh.Attach(msg) })
		return
	case "language":
		if mgrs.languages == nil {
			rt.sendError(msg.StreamID, "language tools are unavailable")
			return
		}
		rt.attachManagedStream(msg.StreamID, &managedStream{write: mgrs.languages.Write, close: func() { mgrs.languages.Close(msg.StreamID) }, closeOnError: true}, func() bool { return mgrs.languages.Attach(msg) })
		return
	}
	if !ok {
		rt.sendError(msg.StreamID, "unknown channel")
		return
	}
	target, err := channelURL(ch, msg.Path, true)
	if err != nil {
		rt.sendError(msg.StreamID, err.Error())
		return
	}
	headers := http.Header{}
	for name, val := range msg.Headers {
		lower := strings.ToLower(name)
		if allowedRequestHeader(name) && !strings.HasPrefix(lower, "x-kabiro-") && !strings.HasPrefix(lower, "ate-") && !strings.HasPrefix(lower, "proxy-") {
			headers.Set(name, val)
		}
	}
	if ch.Kind == "app" {
		host, err := applyAppRequestHeaders(ch, msg, headers)
		if err != nil {
			rt.sendError(msg.StreamID, err.Error())
			return
		}
		if host != "" {
			headers.Set("Host", host)
		}
		if rt.ensureLazyChannelReady(ctx, ch) != nil {
			rt.sendError(msg.StreamID, "channel WebSocket failed")
			return
		}
	}
	dialer := websocket.Dialer{HandshakeTimeout: procutil.ControlHandshakeTimeout}
	if msg.Protocol != "" {
		dialer.Subprotocols = []string{msg.Protocol}
	}
	conn, resp, err := dialer.DialContext(ctx, target, headers)
	if resp != nil && resp.Body != nil {
		defer resp.Body.Close()
	}
	if err != nil {
		rt.sendError(msg.StreamID, "channel WebSocket failed")
		return
	}
	conn.SetReadLimit(protocol.MaxMessageBytes)
	stream := newWSStream(conn)
	if !rt.registerStream(msg.StreamID, stream) {
		conn.Close()
		rt.sendError(msg.StreamID, "stream already exists")
		return
	}
	closeWS := func() { rt.removeStream(msg.StreamID, stream); stream.Close() }
	writeDone := make(chan struct{})
	go func() { defer close(writeDone); stream.writeLoop(closeWS) }()
	defer func() { closeWS(); <-writeDone }()
	if rt.send(protocol.Message{Type: "websocket-ready", StreamID: msg.StreamID, Protocol: conn.Subprotocol()}) != nil {
		return
	}
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil || len(data) > protocol.MaxMessageBytes {
			break
		}
		flags := protocol.BinaryFlagWSText
		if mt == websocket.BinaryMessage {
			flags = protocol.BinaryFlagWSBinary
		} else if mt != websocket.TextMessage {
			break
		}
		if rt.sendBinary(protocol.BinaryOpWebSocketMessage, flags, msg.StreamID, data) != nil {
			break
		}
	}
	closeWS()
	<-writeDone
	_ = rt.send(protocol.Message{Type: "stream-close", StreamID: msg.StreamID})
}

func (rt *childRuntime) writeWebSocket(msg protocol.Message) {
	rt.streamLock.Lock()
	sink := rt.streams[msg.StreamID]
	rt.streamLock.Unlock()
	if sink == nil {
		data, err := msg.PayloadBytes()
		if err != nil || len(data) > protocol.MaxMessageBytes || (msg.MessageType != websocket.TextMessage && msg.MessageType != websocket.BinaryMessage) {
			rt.sendError(msg.StreamID, "invalid WebSocket message")
			return
		}
		rt.sendError(msg.StreamID, "unknown stream")
		return
	}
	if err := sink.Write(msg); err != nil {
		if errors.Is(err, errStreamClosed) {
			rt.removeStream(msg.StreamID, sink)
			return
		}
		rt.sendError(msg.StreamID, err.Error())
		if ms, ok := sink.(*managedStream); ok && ms.closeOnError {
			rt.removeStream(msg.StreamID, sink)
			ms.Close()
		}
	}
}

func (rt *childRuntime) closeStream(id string) {
	rt.streamLock.Lock()
	sink, cancel, body := rt.streams[id], rt.httpCancels[id], rt.sourceBodies[id]
	delete(rt.streams, id)
	rt.streamLock.Unlock()
	if body != nil {
		body.Close(errors.New("source stream closed"))
	}
	if cancel != nil {
		cancel()
	}
	if sink != nil {
		sink.Close()
	}
}

func (rt *childRuntime) disconnectStreams() {
	rt.streamLock.Lock()
	streams, cancels, bodies := rt.streams, slices.Collect(maps.Values(rt.httpCancels)), slices.Collect(maps.Values(rt.sourceBodies))
	rt.streams = map[string]streamSink{}
	rt.streamLock.Unlock()
	disconnectErr := errors.New("control disconnected")
	for _, body := range bodies {
		if body != nil {
			body.Close(disconnectErr)
		}
	}
	for _, cancel := range cancels {
		if cancel != nil {
			cancel()
		}
	}
	for _, sink := range streams {
		if sink != nil {
			sink.Close()
		}
	}
	_, _, mgrs := rt.snapshot()
	if mgrs.terminals != nil {
		mgrs.terminals.DetachAll()
	}
	if mgrs.languages != nil {
		mgrs.languages.CloseAll()
	}
	if mgrs.ssh != nil {
		mgrs.ssh.CloseAll()
	}
}

func runDecodedOperation[T any](raw string, fn func(T) (protocol.CommandView, error)) (protocol.CommandView, error) {
	var in T
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return protocol.CommandView{}, err
	}
	return fn(in)
}

func (rt *childRuntime) handleOperation(msg protocol.Message) {
	assignment, _, mgrs := rt.snapshot()
	switch msg.Action {
	case "workspace-git", "skills-install", "git-prepare-commit", "git-prepare-integration", "git-push", "browser-inspection":
		if !isReadOnlySourceOperation(msg) {
			rt.gitWriteMu.Lock()
			defer rt.gitWriteMu.Unlock()
		}
		opCtx := rt.ctx
		if opCtx == nil {
			opCtx = context.Background()
		}
		_ = rt.send(handleSourceOperation(opCtx, assignment, msg))
		return
	}
	resp := protocol.Message{
		Type: "operation-response", OperationID: msg.OperationID,
		Action: msg.Action, Process: msg.Process, TerminalID: msg.TerminalID,
	}
	dev := mgrs.processes != nil && mgrs.processes.Development()
	switch {
	case msg.OperationID == "":
		resp.Error = "operation identity is required"
	case strings.HasPrefix(msg.Action, "process-"):
		if mgrs.processes == nil {
			resp.Error = "process manager is unavailable"
		} else {
			resp.Error = protocol.ErrorText(mgrs.processes.Action(msg.Process, msg.Action))
		}
	case msg.Action == "terminal-close":
		if mgrs.terminals == nil {
			resp.Error = "terminal is unavailable"
		} else {
			resp.Error = protocol.ErrorText(mgrs.terminals.Close(msg.TerminalID))
		}
	case strings.HasPrefix(msg.Action, "command-") && dev && mgrs.commands != nil:
		var view protocol.CommandView
		var err error
		switch msg.Action {
		case "command-start":
			view, err = runDecodedOperation(msg.Data, mgrs.commands.Start)
		case "command-read":
			view, err = runDecodedOperation(msg.Data, mgrs.commands.Read)
		case "command-cancel":
			view, err = runDecodedOperation(msg.Data, func(in protocol.CommandRead) (protocol.CommandView, error) { return mgrs.commands.Cancel(in.ID) })
		default:
			err = errors.New("unsupported command operation")
		}
		if err == nil {
			var data []byte
			data, err = json.Marshal(view)
			resp.Data = string(data)
		}
		resp.Error = protocol.ErrorText(err)
	default:
		resp.Error = "unsupported operation"
	}
	_ = rt.send(resp)
}

func applyAppRequestHeaders(ch protocol.Channel, msg protocol.Message, headers http.Header) (string, error) {
	var host string
	if ch.Kind == "app" {
		h, proto := msg.Headers["x-forwarded-host"], msg.Headers["x-forwarded-proto"]
		if h != "" || proto != "" {
			if proto != "http" && proto != "https" {
				return "", errors.New("invalid App proxy authority")
			}
			val, err := url.Parse(proto + "://" + h)
			if err != nil || val.Hostname() == "" || val.Host != h || val.User != nil ||
				val.Path != "" || val.RawQuery != "" || val.ForceQuery || val.Fragment != "" {
				return "", errors.New("invalid App proxy authority")
			}
			host = h
		}
	}
	if cookie := msg.Headers["cookie"]; cookie != "" {
		headers.Set("Cookie", cookie)
	}
	if msg.AppAuthorization != "" {
		headers.Set("Authorization", msg.AppAuthorization)
	}
	return host, nil
}

func authorizeAgentRequest(req *http.Request, ch protocol.Channel, a protocol.Assignment) {
	if ch.Kind != "agent" {
		return
	}
	for _, proc := range a.Processes {
		if proc.Name == ch.Name {
			if pw := proc.Env["OPENCODE_PASSWORD"]; pw != "" {
				req.SetBasicAuth("opencode", pw)
			}
			return
		}
	}
}

func channelURL(ch protocol.Channel, p string, ws bool) (string, error) {
	if ch.Kind == "ide" || protocol.ValidateTarget(ch.Target) != nil {
		return "", errors.New("channel has no HTTP endpoint")
	}
	ref, err := url.Parse(p)
	if p == "" || !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || err != nil || ref.IsAbs() || ref.Host != "" {
		return "", errors.New("invalid channel path")
	}
	base, _ := url.Parse(ch.Target)
	base.Path, base.RawPath, base.RawQuery = ref.Path, ref.RawPath, ref.RawQuery
	if ws {
		base.Scheme = "ws"
	}
	return base.String(), nil
}

func copyRequestHeaders(dst http.Header, src map[string]string) {
	for k, v := range src {
		if allowedRequestHeader(k) {
			dst.Set(k, v)
		}
	}
}

func (rt *childRuntime) sendBinary(op, flags byte, id string, payload []byte) error {
	_, ctrl, _ := rt.snapshot()
	if ctrl == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return ctrl.WriteBinary(op, flags, id, payload)
}

func allowedRequestHeader(name string) bool {
	switch strings.ToLower(name) {
	case "authorization", "cookie", "connection", "host", "proxy-authorization", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "upgrade":
		return false
	default:
		return true
	}
}
