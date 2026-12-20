package connector

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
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
	maxSSHSessions        = 8
	maxSSHChannelsPerConn = 64
	sshChildQueueCap      = 1056
	sshChildRequestCap    = 64
	sshDirectDialTimeout  = 10 * time.Second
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
	for {
		fr, ok := s.queue.Pop()
		if !ok {
			return
		}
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
	sink, cancel := rt.streams[id], rt.httpCancels[id]
	delete(rt.streams, id)
	rt.streamLock.Unlock()
	if cancel != nil {
		cancel()
	}
	if sink != nil {
		sink.Close()
	}
}

func (rt *childRuntime) disconnectStreams() {
	rt.streamLock.Lock()
	streams, cancels := rt.streams, slices.Collect(maps.Values(rt.httpCancels))
	rt.streams = map[string]streamSink{}
	rt.streamLock.Unlock()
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

type sshMuxSession struct {
	streamID  string
	ctx       context.Context
	cancel    context.CancelFunc
	mu        sync.Mutex
	channels  map[uint32]*sshChildChannel
	closed    bool
	closeOnce sync.Once
}

func (s *sshMuxSession) closeChannels() {
	s.mu.Lock()
	s.closed = true
	chans := slices.Collect(maps.Values(s.channels))
	clear(s.channels)
	s.mu.Unlock()
	s.cancel()
	for _, ch := range chans {
		ch.close()
	}
}

func (s *sshMuxSession) removeChannel(id uint32) *sshChildChannel {
	s.mu.Lock()
	ch := s.channels[id]
	delete(s.channels, id)
	s.mu.Unlock()
	return ch
}

func (s *sshMuxSession) lookupChannel(id uint32) *sshChildChannel {
	s.mu.Lock()
	ch := s.channels[id]
	s.mu.Unlock()
	return ch
}

// SSHManager terminates multiplexed SSH channels directly inside the child connector.
type SSHManager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	sendBinary protocol.BinarySender
	mu         sync.Mutex
	sessions   map[string]*sshMuxSession
}

func NewSSHManager(ctx context.Context, a protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) *SSHManager {
	return &SSHManager{ctx: ctx, assignment: a, send: send, sendBinary: sendBinary, sessions: map[string]*sshMuxSession{}}
}

func (m *SSHManager) sendFrame(id string, frame []byte) error {
	if m.ctx.Err() != nil {
		return m.ctx.Err()
	}
	if m.sendBinary == nil {
		return errors.New("binary sender is unavailable")
	}
	return m.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, id, frame)
}

func (m *SSHManager) sendOpenErr(id string, chanID, reason uint32, msg string) {
	if fr, err := protocol.EncodeSSHJSON(protocol.SSHOpOpenErr, chanID, protocol.SSHErrorPayload{Reason: reason, Message: msg}); err == nil {
		_ = m.sendFrame(id, fr)
	}
}

func (m *SSHManager) sendReply(id string, chanID, reqID uint32, ok bool) {
	if reqID != 0 {
		if fr, err := protocol.EncodeSSHJSON(protocol.SSHOpReply, chanID, protocol.SSHReplyPayload{ReqID: reqID, OK: ok}); err == nil {
			_ = m.sendFrame(id, fr)
		}
	}
}

func (m *SSHManager) closeSession(s *sshMuxSession) {
	s.closeChannels()
	s.closeOnce.Do(func() { _ = m.send(protocol.Message{Type: "stream-close", StreamID: s.streamID}) })
}

func (m *SSHManager) Attach(msg protocol.Message) bool {
	if msg.StreamID == "" {
		return false
	}
	m.mu.Lock()
	var attachErr string
	switch {
	case m.ctx.Err() != nil:
		attachErr = "SSH server is stopping"
	case m.sessions[msg.StreamID] != nil:
		attachErr = "SSH stream already exists"
	case len(m.sessions) >= maxSSHSessions:
		attachErr = "SSH session limit reached"
	default:
		sCtx, cancel := context.WithCancel(m.ctx)
		m.sessions[msg.StreamID] = &sshMuxSession{streamID: msg.StreamID, ctx: sCtx, cancel: cancel, channels: map[uint32]*sshChildChannel{}}
	}
	m.mu.Unlock()
	if attachErr != "" {
		_ = m.send(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: attachErr})
		return false
	}
	if m.send(protocol.Message{Type: "websocket-ready", StreamID: msg.StreamID}) != nil {
		m.Detach(msg.StreamID)
		return false
	}
	return true
}

func (m *SSHManager) Write(msg protocol.Message) (bool, error) {
	m.mu.Lock()
	session := m.sessions[msg.StreamID]
	m.mu.Unlock()
	if session == nil {
		return false, nil
	}
	if msg.MessageType != websocket.BinaryMessage {
		return true, errors.New("SSH stream requires binary frames")
	}
	data, err := msg.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes {
		return true, errors.New("invalid SSH stream frame")
	}
	op, chanID, payload, err := protocol.DecodeSSHFrame(data)
	if err != nil {
		return true, err
	}
	return true, m.dispatchSSHFrame(session, op, chanID, payload)
}

func (m *SSHManager) Detach(id string) bool {
	m.mu.Lock()
	s := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if s == nil {
		return false
	}
	m.closeSession(s)
	return true
}

func (m *SSHManager) CloseAll() {
	m.mu.Lock()
	sessions := slices.Collect(maps.Values(m.sessions))
	clear(m.sessions)
	m.mu.Unlock()
	for _, s := range sessions {
		m.closeSession(s)
	}
}

func (m *SSHManager) dispatchSSHFrame(s *sshMuxSession, op byte, chanID uint32, payload []byte) error {
	switch op {
	case protocol.SSHOpOpen:
		var req protocol.SSHOpenPayload
		if json.Unmarshal(payload, &req) != nil {
			m.sendOpenErr(s.streamID, chanID, protocol.SSHReasonProhibited, "invalid channel open payload")
			return nil
		}
		m.openSSHChannel(s, chanID, req)
	case protocol.SSHOpRequest:
		if ch := s.lookupChannel(chanID); ch != nil && ch.reqQueue != nil {
			var req protocol.SSHRequestPayload
			if json.Unmarshal(payload, &req) == nil && errors.Is(ch.reqQueue.Enqueue(req), procutil.ErrQueueFull) {
				return errors.New("SSH request queue exceeded")
			}
		}
	case protocol.SSHOpData:
		if ch := s.lookupChannel(chanID); ch != nil && len(payload) > 0 && errors.Is(ch.inQueue.Enqueue(sshInItem{data: append([]byte(nil), payload...)}), procutil.ErrQueueFull) {
			return errors.New("SSH channel buffer exceeded")
		}
	case protocol.SSHOpEOF:
		if ch := s.lookupChannel(chanID); ch != nil && errors.Is(ch.inQueue.Enqueue(sshInItem{eof: true}), procutil.ErrQueueFull) {
			return errors.New("SSH channel buffer exceeded")
		}
	case protocol.SSHOpWindow:
		if ch := s.lookupChannel(chanID); ch != nil && len(payload) == 4 {
			ch.sendWin.Release(int(binary.BigEndian.Uint32(payload)))
		}
	case protocol.SSHOpClose:
		if ch := s.removeChannel(chanID); ch != nil {
			ch.close()
		}
	}
	return nil
}
