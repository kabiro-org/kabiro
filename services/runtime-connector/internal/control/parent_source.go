package control

import (
	"bytes"
	"context"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxParentSourceStreams = 128
	maxBodyStreamChunks    = 1088
)

type streamBodyReader struct {
	ch     chan []byte
	done   chan struct{}
	mu     sync.Mutex
	closed bool
	err    error
	cur    []byte
}

func (r *streamBodyReader) Push(chunk []byte) bool {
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

func (r *streamBodyReader) Close(err error) {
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

func (s *ParentSourceStreams) get(id string) *activeSourceStream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

func (s *ParentSourceStreams) Close(id string) {
	if e := s.get(id); e != nil {
		if e.body != nil {
			e.body.Close(errors.New("source stream closed"))
		}
		e.cancel()
	}
}

func (s *ParentSourceStreams) CloseAll() {
	s.mu.Lock()
	entries := slices.Collect(maps.Values(s.streams))
	s.mu.Unlock()
	err := errors.New("source control disconnected")
	for _, e := range entries {
		if e.body != nil {
			e.body.Close(err)
		}
		e.cancel()
	}
}

func (s *ParentSourceStreams) WriteBody(id string, chunk []byte) {
	if e := s.get(id); e != nil && e.body != nil && len(chunk) > 0 && !e.body.Push(chunk) {
		e.cancel()
	}
}

func (s *ParentSourceStreams) EndBody(id string) {
	if e := s.get(id); e != nil && e.body != nil {
		e.body.Close(nil)
	}
}

func (s *ParentSourceStreams) Start(ctx context.Context, ctrl *Connection, msg protocol.Message) {
	fail := func() {
		_ = ctrl.Write(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: "Source request is unavailable"})
	}
	parsed, err := url.ParseRequestURI(msg.Path)
	if s.handler == nil || msg.Channel != "source" || msg.StreamID == "" || len(msg.StreamID) > 64 ||
		err != nil || parsed.IsAbs() || parsed.Host != "" || parsed.RawQuery != "" || parsed.Fragment != "" ||
		!strings.HasPrefix(parsed.Path, "/v1/workspaces/") || (msg.Method != http.MethodPost && msg.Method != http.MethodGet) {
		fail()
		return
	}
	var bodyReader io.Reader
	var streamBody *streamBodyReader
	if msg.BodyStream {
		streamBody = &streamBodyReader{ch: make(chan []byte, maxBodyStreamChunks), done: make(chan struct{})}
		bodyReader = streamBody
	} else {
		body, bErr := msg.PayloadBytes()
		if bErr != nil || len(body) > 4<<20 {
			fail()
			return
		}
		bodyReader = bytes.NewReader(body)
	}
	ctx, cancel := context.WithCancel(ctx)
	s.mu.Lock()
	if _, dup := s.streams[msg.StreamID]; dup || len(s.streams) >= maxParentSourceStreams {
		s.mu.Unlock()
		cancel()
		fail()
		return
	}
	s.streams[msg.StreamID] = &activeSourceStream{cancel: cancel, body: streamBody}
	s.mu.Unlock()

	go func() {
		var stopWatch func() bool
		if streamBody != nil {
			stopWatch = context.AfterFunc(ctx, func() { streamBody.Close(ctx.Err()) })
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
				streamBody.Close(nil)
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
		if w.failed || w.ctx.Err() != nil || w.control.WriteBinary(protocol.BinaryOpStreamData, 0, w.streamID, chunk) != nil {
			w.failed = true
			return errors.New("Source stream closed")
		}
		return nil
	})
}
