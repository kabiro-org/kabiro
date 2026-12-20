package procutil

import (
	"bytes"
	"errors"
	"io"
	"sync"
)

var (
	ErrQueueClosed = errors.New("stream queue is closed")
	ErrQueueFull   = errors.New("stream queue is full")
)

type WriteQueue[T any] struct {
	items     chan T
	done      chan struct{}
	closeOnce sync.Once
}

func NewWriteQueue[T any](capacity int) *WriteQueue[T] {
	return &WriteQueue[T]{items: make(chan T, capacity), done: make(chan struct{})}
}

func (q *WriteQueue[T]) Enqueue(item T) error {
	select {
	case <-q.done:
		return ErrQueueClosed
	default:
	}
	select {
	case <-q.done:
		return ErrQueueClosed
	case q.items <- item:
		return nil
	default:
		return ErrQueueFull
	}
}

func (q *WriteQueue[T]) Pop() (T, bool) {
	var zero T
	select {
	case <-q.done:
		return zero, false
	case item := <-q.items:
		if q.Closed() {
			return zero, false
		}
		return item, true
	}
}

func (q *WriteQueue[T]) Close()                { q.closeOnce.Do(func() { close(q.done) }) }
func (q *WriteQueue[T]) Done() <-chan struct{} { return q.done }
func (q *WriteQueue[T]) Closed() bool {
	select {
	case <-q.done:
		return true
	default:
		return false
	}
}

type BoundedWriter struct {
	mu             sync.Mutex
	target         io.Writer
	buf            bytes.Buffer
	limit, written int
	truncated      bool
	errOnOverflow  error
}

func NewStrictBoundedBuffer(limit int, errOnOverflow error) *BoundedWriter {
	return &BoundedWriter{limit: limit, errOnOverflow: errOnOverflow}
}

func NewCappedWriter(target io.Writer, limit int) *BoundedWriter {
	return &BoundedWriter{target: target, limit: limit}
}

func (w *BoundedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	rem := w.limit - w.written
	dst := w.target
	if dst == nil {
		dst = &w.buf
	}
	if w.errOnOverflow != nil {
		if len(p) > rem {
			w.truncated = true
			return 0, w.errOnOverflow
		}
		n, err := dst.Write(p)
		w.written += n
		return n, err
	}
	if rem <= 0 {
		w.truncated = w.truncated || len(p) > 0
		return len(p), nil
	}
	chunk := p
	if len(chunk) > rem {
		chunk, w.truncated = chunk[:rem], true
	}
	n, _ := dst.Write(chunk)
	w.written += n
	return len(p), nil
}

func (w *BoundedWriter) String() string  { w.mu.Lock(); defer w.mu.Unlock(); return w.buf.String() }
func (w *BoundedWriter) Truncated() bool { w.mu.Lock(); defer w.mu.Unlock(); return w.truncated }

type TailBuffer struct {
	Data  []byte
	Total uint64
}

func (t *TailBuffer) Append(data []byte, maxBytes int) {
	t.Total += uint64(len(data))
	if maxBytes <= 0 {
		t.Data = nil
		return
	}
	if len(data) >= maxBytes {
		t.Data = append(t.Data[:0], data[len(data)-maxBytes:]...)
		return
	}
	t.Data = append(t.Data, data...)
	if excess := len(t.Data) - maxBytes; excess > 0 {
		copy(t.Data, t.Data[excess:])
		t.Data = t.Data[:maxBytes]
	}
}

func (t *TailBuffer) Read(cursor, maxChunk uint64) (chunk []byte, from, next uint64, lost bool) {
	start := t.Total - uint64(len(t.Data))
	lost = cursor < start
	cursor = min(max(cursor, start), t.Total)
	end := t.Total
	if maxChunk > 0 {
		end = min(end, cursor+maxChunk)
	}
	return append([]byte(nil), t.Data[cursor-start:end-start]...), cursor, end, lost
}
