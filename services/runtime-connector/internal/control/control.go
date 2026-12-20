package control

import (
	"cmp"
	"compress/flate"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type Connection struct {
	connection  *websocket.Conn
	readTimeout time.Duration
	writeLock   sync.Mutex
	readOnce    sync.Once
	incoming    chan controlFrame
	readerDone  chan struct{}
	closeOnce   sync.Once
	done        chan struct{}
}

type controlFrame struct {
	message protocol.Message
	err     error
}

const (
	wallClockWatchInterval     = 250 * time.Millisecond
	wallClockSkewJumpThreshold = 500 * time.Millisecond
	wallClockJumpThreshold     = 2 * time.Second
)

func Dial(ctx context.Context, a protocol.Assignment, role, token string) (*Connection, error) {
	headers := http.Header{
		"Authorization": {"Bearer " + token}, "X-Kabiro-Runtime-Attempt": {a.RuntimeAttemptID},
		"X-Kabiro-Runtime-Generation": {fmt.Sprint(a.Generation)}, "X-Kabiro-Connector-Role": {role},
	}
	if uid := cmp.Or(a.NativeActorUID(), os.Getenv("KABIRO_SUBSTRATE_ACTOR_UID")); uid != "" {
		headers.Set("X-Kabiro-Runtime-Actor-UID", uid)
	}
	tlsConfig, err := TLSConfig()
	if err != nil {
		return nil, err
	}
	dialer := websocket.Dialer{
		HandshakeTimeout: procutil.ControlHandshakeTimeout, Subprotocols: []string{protocol.ConnectorProtocol},
		Proxy: http.ProxyFromEnvironment, TLSClientConfig: tlsConfig, EnableCompression: true,
	}
	dialCtx, cancelDial := context.WithCancel(ctx)
	defer cancelDial()
	stopWatch := watchWake(dialCtx, nil, cancelDial)
	ws, resp, err := dialer.DialContext(dialCtx, a.ControlURL, headers)
	stopWatch()
	if resp != nil && resp.Body != nil {
		defer resp.Body.Close()
	}
	if err != nil {
		return nil, fmt.Errorf("connect to Kabiro: %w", err)
	}
	if ws.Subprotocol() != protocol.ConnectorProtocol {
		ws.Close()
		return nil, fmt.Errorf("Kabiro did not select %s", protocol.ConnectorProtocol)
	}
	ws.SetReadLimit(protocol.MaxControlBytes)
	_ = ws.SetCompressionLevel(flate.BestSpeed)
	conn := &Connection{connection: ws, done: make(chan struct{})}
	conn.ArmReadDeadline(procutil.ControlReadTimeout)
	go conn.KeepAlive(ctx, procutil.ControlPingInterval)
	watchWake(ctx, conn.done, func() { _ = conn.Close() })
	return conn, nil
}

func clockJumped(prev, now time.Time) bool {
	wallDelta := now.Round(0).Sub(prev.Round(0))
	return wallDelta-now.Sub(prev) > wallClockSkewJumpThreshold || wallDelta > wallClockJumpThreshold
}

func watchWake(ctx context.Context, done <-chan struct{}, onJump func()) func() {
	watchCtx, cancel := context.WithCancel(ctx)
	go func() {
		ticker := time.NewTicker(wallClockWatchInterval)
		defer ticker.Stop()
		for prev := time.Now(); ; {
			select {
			case <-watchCtx.Done():
				return
			case <-done:
				return
			case <-ticker.C:
				if now := time.Now(); clockJumped(prev, now) {
					onJump()
					return
				} else {
					prev = now
				}
			}
		}
	}()
	return cancel
}

func SleepWithWakeDetection(ctx context.Context, delay time.Duration, fatal <-chan error) (bool, error) {
	if ctx.Err() != nil {
		return false, nil
	}
	select {
	case err := <-fatal:
		return false, err
	default:
	}
	if delay <= 0 {
		return false, nil
	}
	deadline, ticker := time.NewTimer(delay), time.NewTicker(min(delay, 150*time.Millisecond))
	defer deadline.Stop()
	defer ticker.Stop()
	for prev := time.Now(); ; {
		select {
		case <-ctx.Done():
			return false, nil
		case err := <-fatal:
			return false, err
		case <-deadline.C:
			return false, nil
		case <-ticker.C:
			if now := time.Now(); clockJumped(prev, now) {
				return true, nil
			} else {
				prev = now
			}
		}
	}
}

func appendCertFile(pool *x509.CertPool, p, label string) error {
	pemBytes, err := os.ReadFile(p)
	if err != nil {
		return fmt.Errorf("read %s trust bundle: %w", label, err)
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return fmt.Errorf("invalid %s trust bundle", label)
	}
	return nil
}

func TLSConfig() (*tls.Config, error) {
	sslPath, kabiroPath := os.Getenv("SSL_CERT_FILE"), os.Getenv("KABIRO_CONNECTOR_CA_FILE")
	var roots *x509.CertPool
	if sslPath != "" {
		roots = x509.NewCertPool()
		if err := appendCertFile(roots, sslPath, "configured"); err != nil {
			return nil, err
		}
	} else {
		var err error
		if roots, err = x509.SystemCertPool(); err != nil {
			return nil, fmt.Errorf("read system trust: %w", err)
		}
	}
	if kabiroPath != "" && kabiroPath != sslPath {
		if err := appendCertFile(roots, kabiroPath, "Kabiro"); err != nil {
			return nil, err
		}
	}
	return &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}, nil
}

func (c *Connection) ArmReadDeadline(timeout time.Duration) {
	c.readTimeout = timeout
	extend := func() error { return c.connection.SetReadDeadline(time.Now().Add(timeout)) }
	_ = extend()
	c.connection.SetPongHandler(func(string) error { return extend() })
	c.connection.SetPingHandler(func(data string) error {
		_ = extend()
		if err := c.connection.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(procutil.ControlWriteTimeout)); err != websocket.ErrCloseSent {
			return err
		}
		return nil
	})
}

func ReadMessage(conn *websocket.Conn, message *protocol.Message) error {
	mt, raw, err := conn.ReadMessage()
	if err != nil {
		return err
	}
	if mt == websocket.BinaryMessage {
		decoded, err := protocol.DecodeBinaryFrame(raw)
		if err != nil {
			return err
		}
		*message = decoded
		return nil
	}
	*message = protocol.Message{}
	return json.Unmarshal(raw, message)
}

func (c *Connection) StartReader() {
	c.readOnce.Do(func() {
		c.incoming, c.readerDone = make(chan controlFrame, procutil.ControlReadQueueLimit), make(chan struct{})
		go func() {
			defer close(c.readerDone)
			defer c.Close()
			for {
				select {
				case <-c.done:
					return
				default:
				}
				if c.readTimeout > 0 {
					_ = c.connection.SetReadDeadline(time.Now().Add(c.readTimeout))
				}
				var fr controlFrame
				fr.err = ReadMessage(c.connection, &fr.message)
				select {
				case c.incoming <- fr:
				case <-c.done:
					return
				}
				if fr.err != nil {
					return
				}
			}
		}()
	})
}

func (c *Connection) Done() <-chan struct{} { return c.done }

func (c *Connection) Read(message *protocol.Message) error {
	c.StartReader()
	var fr controlFrame
	select {
	case fr = <-c.incoming:
	default:
		select {
		case fr = <-c.incoming:
		case <-c.done:
			select {
			case fr = <-c.incoming:
			default:
				return net.ErrClosed
			}
		}
	}
	*message = fr.message
	return fr.err
}

type Backoff struct{ attempt int }

func (b *Backoff) Next() time.Duration {
	delay := min(procutil.ControlReconnectMin<<min(b.attempt, 20), procutil.ControlReconnectMax)
	b.attempt++
	return delay + time.Duration(rand.Int64N(int64(delay/2)+1))
}

func (b *Backoff) Reset() { b.attempt = 0 }

func (c *Connection) writeLocked(fn func() error) error {
	c.writeLock.Lock()
	defer c.writeLock.Unlock()
	select {
	case <-c.done:
		return net.ErrClosed
	default:
	}
	c.StartReader()
	if err := c.connection.SetWriteDeadline(time.Now().Add(procutil.ControlWriteTimeout)); err != nil {
		return err
	}
	return fn()
}

func (c *Connection) Write(msg protocol.Message) error {
	return c.writeLocked(func() error { return c.connection.WriteJSON(msg) })
}

func (c *Connection) WriteBinary(op, flags byte, id string, payload []byte) error {
	fr, err := protocol.EncodeBinaryFrame(op, flags, id, payload)
	if err != nil {
		return err
	}
	return c.writeLocked(func() error { return c.connection.WriteMessage(websocket.BinaryMessage, fr) })
}

func (c *Connection) Close() error {
	if c == nil {
		return nil
	}
	var err error
	c.closeOnce.Do(func() {
		close(c.done)
		if c.connection != nil {
			err = c.connection.Close()
		}
	})
	return err
}

func (c *Connection) KeepAlive(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.done:
			return
		case <-ticker.C:
			if c.connection.WriteControl(websocket.PingMessage, nil, time.Now().Add(procutil.ControlWriteTimeout)) != nil {
				c.Close()
				return
			}
		}
	}
}
