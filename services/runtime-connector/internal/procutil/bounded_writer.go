package procutil

import (
	"bytes"
	"io"
	"sync"
)

// BoundedWriter caps bytes written to either an internal buffer (when target is
// nil) or a delegate io.Writer. When errOnOverflow is non-nil, writes that
// would exceed limit fail with errOnOverflow; otherwise excess bytes are
// discarded silently and Truncated reports true.
type BoundedWriter struct {
	mu            sync.Mutex
	target        io.Writer
	buf           bytes.Buffer
	limit         int
	written       int
	truncated     bool
	errOnOverflow error
}

// NewBoundedBuffer returns a thread-safe in-memory BoundedWriter that retains
// up to limit bytes and silently discards excess output.
func NewBoundedBuffer(limit int) *BoundedWriter {
	return &BoundedWriter{limit: limit}
}

// NewStrictBoundedBuffer returns a thread-safe in-memory BoundedWriter that
// fails writes with errOnOverflow once output would exceed limit bytes.
func NewStrictBoundedBuffer(limit int, errOnOverflow error) *BoundedWriter {
	return &BoundedWriter{limit: limit, errOnOverflow: errOnOverflow}
}

// NewCappedWriter wraps target so at most limit bytes are forwarded and excess
// bytes are discarded silently.
func NewCappedWriter(target io.Writer, limit int) *BoundedWriter {
	return &BoundedWriter{target: target, limit: limit}
}

func (w *BoundedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := w.limit - w.written
	if w.errOnOverflow != nil {
		if len(p) > remaining {
			w.truncated = true
			return 0, w.errOnOverflow
		}
		n, err := w.writeLocked(p)
		w.written += n
		return n, err
	}
	if remaining <= 0 {
		if len(p) > 0 {
			w.truncated = true
		}
		return len(p), nil
	}
	chunk := p
	if len(chunk) > remaining {
		chunk = chunk[:remaining]
		w.truncated = true
	}
	n, _ := w.writeLocked(chunk)
	w.written += n
	return len(p), nil
}

func (w *BoundedWriter) writeLocked(p []byte) (int, error) {
	if w.target != nil {
		return w.target.Write(p)
	}
	return w.buf.Write(p)
}

func (w *BoundedWriter) Bytes() []byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return bytes.Clone(w.buf.Bytes())
}

func (w *BoundedWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

func (w *BoundedWriter) Len() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.written
}

func (w *BoundedWriter) Truncated() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.truncated
}

// TailBuffer retains the most recent maxBytes of a byte stream alongside the
// total byte count, supporting cursor-based paged reads with loss detection.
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
		tail := data[len(data)-maxBytes:]
		if cap(t.Data) >= maxBytes {
			t.Data = t.Data[:maxBytes]
			copy(t.Data, tail)
			return
		}
		next := make([]byte, maxBytes, maxBytes*2)
		copy(next, tail)
		t.Data = next
		return
	}
	if len(t.Data)+len(data) <= maxBytes {
		t.Data = append(t.Data, data...)
		return
	}
	if len(t.Data)+len(data) <= cap(t.Data) {
		t.Data = append(t.Data, data...)
		t.Data = t.Data[len(t.Data)-maxBytes:]
		return
	}
	// Amortized O(1) sliding window: allocate 2*maxBytes so the next maxBytes
	// appended slide forward in-place without reallocating or copying the window.
	keep := maxBytes - len(data)
	next := make([]byte, maxBytes, maxBytes*2)
	copy(next, t.Data[len(t.Data)-keep:])
	copy(next[keep:], data)
	t.Data = next
}

// Read returns bytes starting at cursor (clamped to the retained window).
// If maxChunk > 0, at most maxChunk bytes are returned.
func (t *TailBuffer) Read(cursor, maxChunk uint64) (chunk []byte, from, next uint64, lost bool) {
	start := t.Total - uint64(len(t.Data))
	lost = cursor < start
	if cursor < start {
		cursor = start
	}
	if cursor > t.Total {
		cursor = t.Total
	}
	end := t.Total
	if maxChunk > 0 {
		end = min(end, cursor+maxChunk)
	}
	return append([]byte(nil), t.Data[cursor-start:end-start]...), cursor, end, lost
}
