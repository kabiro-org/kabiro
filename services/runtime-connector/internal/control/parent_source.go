package control

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxParentSourceStreams = 128
	maxBodyStreamChunks    = 1088
)

// streamBodyReader decouples the single control WebSocket read loop from disk I/O.
// Write never blocks the control loop; context cancellation or CloseWithError immediately unblocks Read.
type streamBodyReader struct {
	ch     chan []byte
	done   chan struct{}
	mu     sync.Mutex
	closed bool
	err    error
	cur    []byte
}

func newStreamBodyReader() *streamBodyReader {
	return &streamBodyReader{
		ch:   make(chan []byte, maxBodyStreamChunks),
		done: make(chan struct{}),
	}
}

func (r *streamBodyReader) Push(chunk []byte) bool {
	if len(chunk) == 0 {
		return true
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return false
	}
	copied := append([]byte(nil), chunk...)
	select {
	case r.ch <- copied:
		r.mu.Unlock()
		return true
	default:
		r.closed = true
		r.err = errors.New("source stream queue overflow")
		close(r.done)
		close(r.ch)
		r.mu.Unlock()
		return false
	}
}

func (r *streamBodyReader) CloseEOF() {
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		close(r.ch)
	}
	r.mu.Unlock()
}

func (r *streamBodyReader) CloseWithError(err error) {
	if err == nil {
		err = errors.New("source stream closed")
	}
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		r.err = err
		close(r.done)
		close(r.ch)
	} else if r.err == nil {
		r.err = err
		select {
		case <-r.done:
		default:
			close(r.done)
		}
	}
	r.mu.Unlock()
}

func (r *streamBodyReader) Read(p []byte) (int, error) {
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

type activeSourceStream struct {
	cancel context.CancelFunc
	body   *streamBodyReader
}

type ParentSourceStreams struct {
	handler protocol.SourceHandler
	mu      sync.Mutex
	streams map[string]*activeSourceStream
}

func NewParentSourceStreams(handler protocol.SourceHandler) *ParentSourceStreams {
	return &ParentSourceStreams{handler: handler, streams: map[string]*activeSourceStream{}}
}

func ParentChannels(a protocol.Assignment) []protocol.Channel {
	if a.NativeSource() == nil {
		return nil
	}
	return []protocol.Channel{{Name: "source", Kind: "source"}}
}

func (s *ParentSourceStreams) Close(id string) {
	s.mu.Lock()
	entry := s.streams[id]
	s.mu.Unlock()
	if entry != nil {
		if entry.body != nil {
			entry.body.CloseWithError(errors.New("source stream closed"))
		}
		entry.cancel()
	}
}

func (s *ParentSourceStreams) CloseAll() {
	s.mu.Lock()
	entries := make([]*activeSourceStream, 0, len(s.streams))
	for _, entry := range s.streams {
		entries = append(entries, entry)
	}
	s.mu.Unlock()
	err := errors.New("source control disconnected")
	for _, entry := range entries {
		if entry.body != nil {
			entry.body.CloseWithError(err)
		}
		entry.cancel()
	}
}

func (s *ParentSourceStreams) WriteBody(id string, chunk []byte) {
	s.mu.Lock()
	entry := s.streams[id]
	s.mu.Unlock()
	if entry == nil || entry.body == nil || len(chunk) == 0 {
		return
	}
	if !entry.body.Push(chunk) {
		entry.cancel()
	}
}

func (s *ParentSourceStreams) EndBody(id string) {
	s.mu.Lock()
	entry := s.streams[id]
	s.mu.Unlock()
	if entry != nil && entry.body != nil {
		entry.body.CloseEOF()
	}
}

func (s *ParentSourceStreams) Start(ctx context.Context, ctrl *Connection, msg protocol.Message) {
	fail := func() {
		_ = ctrl.Write(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: "Source request is unavailable"})
	}
	parsed, err := url.ParseRequestURI(msg.Path)
	var bodyReader io.Reader
	var streamBody *streamBodyReader
	if msg.BodyStream {
		streamBody = newStreamBodyReader()
		bodyReader = streamBody
	} else {
		body, bErr := msg.PayloadBytes()
		if bErr != nil || len(body) > 4<<20 {
			fail()
			return
		}
		bodyReader = bytes.NewReader(body)
	}
	if s.handler == nil || msg.Channel != "source" || msg.StreamID == "" || len(msg.StreamID) > 64 ||
		err != nil || parsed.IsAbs() || parsed.Host != "" || parsed.RawQuery != "" || parsed.Fragment != "" ||
		!strings.HasPrefix(parsed.Path, "/v1/workspaces/") || (msg.Method != http.MethodPost && msg.Method != http.MethodGet) {
		if streamBody != nil {
			streamBody.CloseEOF()
		}
		fail()
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	s.mu.Lock()
	if s.streams == nil {
		s.streams = map[string]*activeSourceStream{}
	}
	if _, dup := s.streams[msg.StreamID]; dup || len(s.streams) >= maxParentSourceStreams {
		s.mu.Unlock()
		if streamBody != nil {
			streamBody.CloseEOF()
		}
		cancel()
		fail()
		return
	}
	entry := &activeSourceStream{cancel: cancel, body: streamBody}
	s.streams[msg.StreamID] = entry
	s.mu.Unlock()

	go func() {
		var stopWatch func() bool
		if streamBody != nil {
			stopWatch = context.AfterFunc(ctx, func() {
				streamBody.CloseWithError(ctx.Err())
			})
		}
		defer func() {
			if stopWatch != nil {
				stopWatch()
			}
			cancel()
			s.mu.Lock()
			delete(s.streams, msg.StreamID)
			s.mu.Unlock()
			if streamBody != nil {
				streamBody.CloseEOF()
			}
		}()
		w := &sourceControlWriter{control: ctrl, streamID: msg.StreamID, header: http.Header{}, ctx: ctx}
		s.handler(ctx, protocol.SourceRequest{Method: msg.Method, Path: parsed.Path, Headers: msg.Headers, Body: bodyReader}, w)
		w.WriteHeader(http.StatusOK)
		if !w.failed {
			_ = ctrl.Write(protocol.Message{Type: "stream-end", StreamID: msg.StreamID})
		}
	}()
}

type sourceControlWriter struct {
	control         *Connection
	streamID        string
	header          http.Header
	ctx             context.Context
	started, failed bool
}

func (w *sourceControlWriter) Header() http.Header { return w.header }
func (w *sourceControlWriter) Flush()              { w.WriteHeader(http.StatusOK) }
func (w *sourceControlWriter) WriteHeader(status int) {
	if !w.started {
		w.started = true
		w.failed = w.control.Write(protocol.Message{Type: "http-response", StreamID: w.streamID, Status: status, Headers: protocol.FlattenHeaders(w.header)}) != nil
	}
}
func (w *sourceControlWriter) Write(data []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return protocol.WriteChunks(data, 32<<10, func(chunk []byte) error {
		if w.failed || w.ctx.Err() != nil {
			return errors.New("Source stream closed")
		}
		if w.control.WriteBinary(protocol.BinaryOpStreamData, 0, w.streamID, chunk) != nil {
			w.failed = true
			return errors.New("Source stream closed")
		}
		return nil
	})
}
