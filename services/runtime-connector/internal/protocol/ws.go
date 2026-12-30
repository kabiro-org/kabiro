package protocol

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var WSUpgrader = websocket.Upgrader{
	CheckOrigin:       func(*http.Request) bool { return true },
	EnableCompression: true,
}

type SafeWS struct {
	Conn    *websocket.Conn
	Timeout time.Duration
	Mu      sync.Mutex
}

func (s *SafeWS) Write(mt int, data []byte) error {
	s.Mu.Lock()
	defer s.Mu.Unlock()
	if s.Timeout > 0 {
		_ = s.Conn.SetWriteDeadline(time.Now().Add(s.Timeout))
	}
	return s.Conn.WriteMessage(mt, data)
}

func (s *SafeWS) WriteJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return s.Write(websocket.TextMessage, b)
}

func (s *SafeWS) CloseWithCode(code int, reason string) {
	s.Mu.Lock()
	_ = s.Conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_ = s.Conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason))
	s.Mu.Unlock()
	_ = s.Conn.Close()
}

func (s *SafeWS) PingLoop(ctx context.Context, done <-chan struct{}, interval time.Duration, onErr func()) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ctx.Done():
			return
		case <-ticker.C:
			if s.Write(websocket.PingMessage, nil) != nil {
				if onErr != nil {
					onErr()
				}
				return
			}
		}
	}
}

func PipeWS(a, b *websocket.Conn, writeTimeout time.Duration) {
	copyDir := func(dst, src *websocket.Conn) {
		for {
			mt, data, err := src.ReadMessage()
			if err != nil {
				_ = dst.Close()
				return
			}
			if writeTimeout > 0 {
				_ = dst.SetWriteDeadline(time.Now().Add(writeTimeout))
			}
			if dst.WriteMessage(mt, data) != nil {
				_ = dst.Close()
				return
			}
		}
	}
	var wg sync.WaitGroup
	wg.Go(func() { copyDir(a, b) })
	copyDir(b, a)
	wg.Wait()
}

func CopyStreamToWS(r io.Reader, w *SafeWS, onEOF func()) {
	buf := make([]byte, 32<<10)
	for {
		n, err := r.Read(buf)
		if n > 0 && w.Write(websocket.BinaryMessage, buf[:n]) != nil {
			return
		}
		if err != nil {
			if onEOF != nil {
				onEOF()
			}
			return
		}
	}
}

func BridgeStreamWS(rw io.ReadWriteCloser, closeWrite func(), w *SafeWS) {
	var wg sync.WaitGroup
	wg.Go(func() {
		defer w.Conn.Close()
		CopyStreamToWS(rw, w, func() { _ = w.Write(websocket.TextMessage, []byte(`{"type":"eof"}`)) })
	})
	gracefulEOF := false
	for {
		mt, data, err := w.Conn.ReadMessage()
		if err != nil {
			break
		}
		// Keep reading after half-close to observe a disconnected client while
		// the peer is still producing output. Further input is no longer valid.
		if gracefulEOF {
			continue
		}
		if mt == websocket.TextMessage {
			var ctrl SSHExecControl
			if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "eof" {
				gracefulEOF = true
				if closeWrite != nil {
					closeWrite()
				}
				continue
			}
			continue
		}
		if mt == websocket.BinaryMessage && len(data) > 0 {
			if _, wErr := rw.Write(data); wErr != nil {
				break
			}
		}
	}
	_ = rw.Close()
	wg.Wait()
}
