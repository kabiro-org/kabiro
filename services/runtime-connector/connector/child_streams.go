package connector

import (
	"context"
	"net/http"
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

type wsFrame struct {
	messageType int
	data        []byte
}

type wsStream struct {
	conn      *websocket.Conn
	writes    chan wsFrame
	done      chan struct{}
	closeOnce sync.Once
}

func newWSStream(conn *websocket.Conn) *wsStream {
	return &wsStream{
		conn:   conn,
		writes: make(chan wsFrame, childWSWriteQueueSize),
		done:   make(chan struct{}),
	}
}

func (stream *wsStream) enqueue(frame wsFrame) bool {
	select {
	case <-stream.done:
		return false
	default:
	}
	select {
	case <-stream.done:
		return false
	case stream.writes <- frame:
		return true
	default:
		return false
	}
}

func (stream *wsStream) close() {
	stream.closeOnce.Do(func() {
		close(stream.done)
		_ = stream.conn.Close()
	})
}

func (stream *wsStream) writeLoop(onFailure func()) {
	for {
		select {
		case <-stream.done:
			return
		case frame := <-stream.writes:
			select {
			case <-stream.done:
				return
			default:
			}
			if err := stream.conn.SetWriteDeadline(time.Now().Add(childWSWriteTimeout)); err != nil {
				onFailure()
				return
			}
			if err := stream.conn.WriteMessage(frame.messageType, frame.data); err != nil {
				onFailure()
				return
			}
		}
	}
}

func (runtime *childRuntime) openWebSocket(ctx context.Context, message protocol.Message) {
	if message.StreamID == "" {
		return
	}
	assignment, _, mgrs := runtime.snapshot()
	channel, ok := assignment.Channel(message.Channel)
	// Validate the dedicated App-only credential before dialing or attaching
	// any non-App capability (notably the separately routed terminal).
	if message.AppAuthorization != "" && (!ok || channel.Kind != "app" ||
		message.Channel == "terminal" || message.Channel == "language" || message.Channel == "ssh" ||
		!protocol.ValidAppAuthorization(message.AppAuthorization)) {
		runtime.sendError(message.StreamID, "invalid App authorization")
		return
	}
	if message.Channel == "terminal" {
		if mgrs.terminals == nil {
			runtime.sendError(message.StreamID, "terminal is unavailable")
			return
		}
		mgrs.terminals.SetBinarySender(runtime.sendBinary)
		mgrs.terminals.Attach(message)
		return
	}
	if message.Channel == "ssh" {
		if mgrs.ssh == nil {
			runtime.sendError(message.StreamID, "SSH is only available in development Workspaces")
			return
		}
		mgrs.ssh.SetBinarySender(runtime.sendBinary)
		mgrs.ssh.Attach(message)
		return
	}
	if !ok {
		runtime.sendError(message.StreamID, "unknown channel")
		return
	}
	target, err := channelURL(channel, message.Path, true)
	if err != nil {
		runtime.sendError(message.StreamID, err.Error())
		return
	}
	headers := http.Header{}
	for name, value := range message.Headers {
		lower := strings.ToLower(name)
		if allowedRequestHeader(name) && !strings.HasPrefix(lower, "x-kabiro-") &&
			!strings.HasPrefix(lower, "ate-") && !strings.HasPrefix(lower, "proxy-") {
			headers.Set(name, value)
		}
	}
	if channel.Kind == "app" {
		host, err := applyAppRequestHeaders(channel, message, headers)
		if err != nil {
			runtime.sendError(message.StreamID, err.Error())
			return
		}
		if host != "" {
			headers.Set("Host", host)
		}
		if err := runtime.ensureLazyChannelReady(ctx, assignment, channel); err != nil {
			runtime.sendError(message.StreamID, "channel WebSocket failed")
			return
		}
	}
	dialer := websocket.Dialer{HandshakeTimeout: procutil.ControlHandshakeTimeout}
	if message.Protocol != "" {
		dialer.Subprotocols = []string{message.Protocol}
	}
	connection, response, err := dialer.DialContext(ctx, target, headers)
	if response != nil && response.Body != nil {
		defer response.Body.Close()
	}
	if err != nil {
		runtime.sendError(message.StreamID, "channel WebSocket failed")
		return
	}
	connection.SetReadLimit(protocol.MaxMessageBytes)
	stream := newWSStream(connection)
	runtime.streamLock.Lock()
	if runtime.streams == nil {
		runtime.streams = make(map[string]*wsStream)
	}
	if _, exists := runtime.streams[message.StreamID]; exists {
		runtime.streamLock.Unlock()
		connection.Close()
		runtime.sendError(message.StreamID, "stream already exists")
		return
	}
	runtime.streams[message.StreamID] = stream
	runtime.streamLock.Unlock()
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		stream.writeLoop(func() { runtime.closeWebSocketStream(message.StreamID, stream) })
	}()
	defer func() {
		runtime.closeWebSocketStream(message.StreamID, stream)
		<-writeDone
	}()
	if err := runtime.send(protocol.Message{Type: "websocket-ready", StreamID: message.StreamID, Protocol: connection.Subprotocol()}); err != nil {
		return
	}
	for {
		messageType, data, err := connection.ReadMessage()
		if err != nil {
			break
		}
		if len(data) > protocol.MaxMessageBytes {
			break
		}
		flags := protocol.BinaryFlagWSText
		if messageType == websocket.BinaryMessage {
			flags = protocol.BinaryFlagWSBinary
		} else if messageType != websocket.TextMessage {
			break
		}
		if err := runtime.sendBinary(protocol.BinaryOpWebSocketMessage, flags, message.StreamID, data); err != nil {
			break
		}
	}
	runtime.closeWebSocketStream(message.StreamID, stream)
	<-writeDone
	_ = runtime.send(protocol.Message{Type: "stream-close", StreamID: message.StreamID})
}

func (runtime *childRuntime) writeWebSocket(message protocol.Message) {
	runtime.streamLock.Lock()
	stream := runtime.streams[message.StreamID]
	runtime.streamLock.Unlock()
	if stream != nil {
		data, err := message.PayloadBytes()
		if err != nil || len(data) > protocol.MaxMessageBytes || (message.MessageType != websocket.TextMessage && message.MessageType != websocket.BinaryMessage) {
			runtime.sendError(message.StreamID, "invalid WebSocket message")
			return
		}
		if !stream.enqueue(wsFrame{messageType: message.MessageType, data: data}) {
			runtime.closeWebSocketStream(message.StreamID, stream)
		}
		return
	}
	if message.RawData != nil {
		if len(message.RawData) > protocol.MaxMessageBytes || (message.MessageType != websocket.TextMessage && message.MessageType != websocket.BinaryMessage) {
			runtime.sendError(message.StreamID, "invalid WebSocket message")
			return
		}
	}
	_, _, mgrs := runtime.snapshot()
	if mgrs.languages != nil {
		mgrs.languages.SetBinarySender(runtime.sendBinary)
		if language, err := mgrs.languages.Write(message); language {
			if err != nil {
				runtime.sendError(message.StreamID, err.Error())
				mgrs.languages.Close(message.StreamID)
			}
			return
		}
	}
	if mgrs.ssh != nil {
		if handled, err := mgrs.ssh.Write(message); handled {
			if err != nil {
				runtime.sendError(message.StreamID, err.Error())
				mgrs.ssh.Detach(message.StreamID)
			}
			return
		}
	}
	if mgrs.terminals != nil {
		if terminal, err := mgrs.terminals.Write(message); terminal {
			if err != nil {
				runtime.sendError(message.StreamID, err.Error())
			}
			return
		}
	}
	data, err := message.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes || (message.MessageType != websocket.TextMessage && message.MessageType != websocket.BinaryMessage) {
		runtime.sendError(message.StreamID, "invalid WebSocket message")
		return
	}
	runtime.sendError(message.StreamID, "unknown stream")
}

func (runtime *childRuntime) closeWebSocketStream(streamID string, stream *wsStream) {
	runtime.streamLock.Lock()
	if runtime.streams[streamID] == stream {
		delete(runtime.streams, streamID)
	}
	runtime.streamLock.Unlock()
	stream.close()
}

func (runtime *childRuntime) closeStream(streamID string) {
	_, _, mgrs := runtime.snapshot()
	if mgrs.languages != nil && mgrs.languages.Close(streamID) {
		return
	}
	if mgrs.ssh != nil && mgrs.ssh.Detach(streamID) {
		return
	}
	if mgrs.terminals != nil && mgrs.terminals.Detach(streamID) {
		return
	}
	runtime.streamLock.Lock()
	stream := runtime.streams[streamID]
	cancel := runtime.httpCancels[streamID]
	if runtime.agentMutations[streamID] {
		// OpenCode admission is uninterruptible. Keep observing its response
		// even after Kabiro HTTP consumer detaches, or Stop could pass it.
		// Ordered reads have no external effect and must release this queue
		// when their consumer times out or disconnects.
		cancel = nil
	}
	delete(runtime.streams, streamID)
	runtime.streamLock.Unlock()
	if cancel != nil {
		cancel()
	}
	if stream != nil {
		stream.close()
	}
}

func (runtime *childRuntime) disconnectStreams() {
	runtime.streamLock.Lock()
	streams := runtime.streams
	cancels := make([]context.CancelFunc, 0, len(runtime.httpCancels))
	for streamID, cancel := range runtime.httpCancels {
		if !runtime.agentMutations[streamID] {
			cancels = append(cancels, cancel)
		}
	}
	runtime.streams = make(map[string]*wsStream)
	runtime.streamLock.Unlock()
	for _, cancel := range cancels {
		if cancel != nil {
			cancel()
		}
	}
	for _, stream := range streams {
		if stream != nil {
			stream.close()
		}
	}
	_, _, mgrs := runtime.snapshot()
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
