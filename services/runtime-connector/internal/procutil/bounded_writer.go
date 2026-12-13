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
