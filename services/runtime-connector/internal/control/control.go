package control

import (
	"cmp"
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

func Dial(ctx context.Context, assignment protocol.Assignment, role, token string) (*Connection, error) {
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	headers.Set("X-Kabiro-Runtime-Attempt", assignment.RuntimeAttemptID)
	headers.Set("X-Kabiro-Runtime-Generation", fmt.Sprint(assignment.Generation))
	headers.Set("X-Kabiro-Connector-Role", role)
	if uid := cmp.Or(assignment.NativeActorUID(), os.Getenv("KABIRO_SUBSTRATE_ACTOR_UID")); uid != "" {
		headers.Set("X-Kabiro-Runtime-Actor-UID", uid)
	}
	tlsConfig, err := TLSConfig()
	if err != nil {
		return nil, err
	}
	dialer := websocket.Dialer{
		HandshakeTimeout: procutil.ControlHandshakeTimeout,
		Subprotocols:     []string{protocol.ConnectorProtocol},
		Proxy:            http.ProxyFromEnvironment,
		TLSClientConfig:  tlsConfig,
	}
	dialCtx, cancelDial := context.WithCancel(ctx)
	defer cancelDial()
	stopDialWatch := watchWallClockJump(dialCtx, nil, wallClockWatchInterval, wallClockJumpThreshold, cancelDial)
	connection, response, err := dialer.DialContext(dialCtx, assignment.ControlURL, headers)
	stopDialWatch()
	if response != nil && response.Body != nil {
		defer response.Body.Close()
	}
	if err != nil {
		return nil, fmt.Errorf("connect to Kabiro: %w", err)
	}
	if connection.Subprotocol() != protocol.ConnectorProtocol {
		connection.Close()
		return nil, fmt.Errorf("Kabiro did not select %s", protocol.ConnectorProtocol)
	}
	connection.SetReadLimit(protocol.MaxControlBytes)
	conn := &Connection{connection: connection, done: make(chan struct{})}
	conn.ArmReadDeadline(procutil.ControlReadTimeout)
	go conn.KeepAlive(ctx, procutil.ControlPingInterval)
	watchWallClockJump(ctx, conn.done, wallClockWatchInterval, wallClockJumpThreshold, func() { _ = conn.Close() })
	return conn, nil
}

// wallClockJumped reports whether the elapsed wall-clock delta indicates a
// genuine clock leap / VM memory-restore pause rather than an ordinary CPU,
// GC, or CFS scheduling stall. During scheduling stalls, wall and monotonic
// clocks advance together (wallDelta - monoDelta ≈ 0), whereas during VM
// suspend/restore, wallDelta jumps ahead of monoDelta or exceeds threshold.
func wallClockJumped(wallDelta, monoDelta, skewThreshold, wallThreshold time.Duration) bool {
	return (skewThreshold > 0 && wallDelta-monoDelta > skewThreshold) || wallDelta > wallThreshold
}

// watchWallClockJump invokes onJump when the wall clock leaps forward relative
// to the monotonic clock or beyond threshold between ticks (e.g. after gVisor
// / Substrate Memory-Restore), aborting stale pre-suspend TCP handshakes or
// half-open sockets immediately without killing healthy sockets on brief CPU
// scheduling stalls.
func watchWallClockJump(ctx context.Context, done <-chan struct{}, interval, threshold time.Duration, onJump func()) func() {
	return watchWallClockJumpClock(ctx, done, interval, min(threshold, wallClockSkewJumpThreshold), threshold, time.Now, onJump)
}

func watchWallClockJumpClock(ctx context.Context, done <-chan struct{}, interval, skewThreshold, wallThreshold time.Duration, nowFn func() time.Time, onJump func()) func() {
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		prevMono := nowFn()
		prevWall := prevMono.Round(0)
		for {
			select {
			case <-ctx.Done():
				return
			case <-done:
				return
			case <-stop:
				return
			case <-ticker.C:
				now := nowFn()
				nowWall := now.Round(0)
				if wallClockJumped(nowWall.Sub(prevWall), now.Sub(prevMono), skewThreshold, wallThreshold) {
					onJump()
					return
				}
				prevMono, prevWall = now, nowWall
			}
		}
	}()
	return sync.OnceFunc(func() { close(stop) })
}

// SleepWithWakeDetection waits up to delay in 150ms steps while watching ctx,
// cancelCh, and wall-clock jumps so VM memory-restore wakes reconnect immediately.
func SleepWithWakeDetection(ctx context.Context, delay time.Duration, cancelCh <-chan error) (bool, error) {
	return SleepWithWakeDetectionClock(ctx, delay, cancelCh, time.Now)
}

func SleepWithWakeDetectionClock(ctx context.Context, delay time.Duration, cancelCh <-chan error, now func() time.Time) (bool, error) {
	if ctx.Err() != nil {
		return false, nil
	}
	select {
	case err := <-cancelCh:
		return false, err
	default:
	}
	if delay <= 0 {
		return false, nil
	}
	const stepMax = 150 * time.Millisecond
	startWall := now().Round(0)
	prevWall := startWall
	remaining := delay
	ticker := time.NewTicker(min(remaining, stepMax))
	defer ticker.Stop()
	for remaining > 0 {
		step := min(remaining, stepMax)
		if step < stepMax {
			ticker.Reset(step)
		}
		select {
		case <-ctx.Done():
			return false, nil
		case err := <-cancelCh:
			return false, err
		case <-ticker.C:
		}
		cur := now().Round(0)
		if cur.Sub(prevWall) > wallClockJumpThreshold || cur.Sub(startWall) > delay+wallClockJumpThreshold {
			return true, nil
		}
		prevWall = cur
		remaining -= step
	}
	return false, nil
}

func appendCertFile(pool *x509.CertPool, path, label string) error {
	pemBytes, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read %s trust bundle: %w", label, err)
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return fmt.Errorf("invalid %s trust bundle", label)
	}
	return nil
}

// TLSConfig builds a fresh TLS client config from SSL_CERT_FILE (or system roots)
// plus optional KABIRO_CONNECTOR_CA_FILE so CA rotations and anchor removals take
// effect immediately on reconnect.
func TLSConfig() (*tls.Config, error) {
	sslPath := os.Getenv("SSL_CERT_FILE")
	kabiroPath := os.Getenv("KABIRO_CONNECTOR_CA_FILE")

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

// Every frame from Kabiro, including its pong replies to our pings, extends
// the read deadline. A socket that goes silent for ControlReadTimeout is
// half-open and its blocked read fails so the caller can reconnect.
func (control *Connection) ArmReadDeadline(timeout time.Duration) {
	control.readTimeout = timeout
	extend := func() error { return control.connection.SetReadDeadline(time.Now().Add(timeout)) }
	_ = extend()
	control.connection.SetPongHandler(func(string) error { return extend() })
	control.connection.SetPingHandler(func(data string) error {
		_ = extend()
		err := control.connection.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(procutil.ControlWriteTimeout))
		if err == websocket.ErrCloseSent {
			return nil
		}
		return err
	})
}

// ReadMessage reads either a Binary WebSocket data frame (0x01 stream-data /
// 0x02 websocket-message) or a JSON Text WebSocket frame.
func ReadMessage(conn *websocket.Conn, message *protocol.Message) error {
	msgType, raw, err := conn.ReadMessage()
	if err != nil {
		return err
	}
	if msgType == websocket.BinaryMessage {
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

// StartReader runs one transport reader so Ping/Pong frames are processed even
// before the caller enters its application Read loop (for example while Child
// waits for declared channels to pass health probes). Application messages stay
// ordered and bounded.
func (control *Connection) StartReader() {
	control.readOnce.Do(func() {
		control.incoming = make(chan controlFrame, procutil.ControlReadQueueLimit)
		control.readerDone = make(chan struct{})
		go func() {
			defer close(control.readerDone)
			defer control.Close()
			for {
				select {
				case <-control.done:
					return
				default:
				}
				if control.readTimeout > 0 {
					_ = control.connection.SetReadDeadline(time.Now().Add(control.readTimeout))
				}
				var frame controlFrame
				frame.err = ReadMessage(control.connection, &frame.message)
				select {
				case control.incoming <- frame:
				case <-control.done:
					return
				}
				if frame.err != nil {
					return
				}
			}
		}()
	})
}

func (control *Connection) Done() <-chan struct{} { return control.done }

// Preserve the socket's receive order, including complete frames received before
// EOF. A terminal frame is not an acknowledgement of an application operation.
func (control *Connection) Read(message *protocol.Message) error {
	control.StartReader()
	var frame controlFrame
	select {
	case frame = <-control.incoming:
	default:
		select {
		case frame = <-control.incoming:
		case <-control.done:
			select {
			case frame = <-control.incoming:
			default:
				return net.ErrClosed
			}
		}
	}
	*message = frame.message
	return frame.err
}

// Backoff spaces control reconnect attempts with exponential growth
// and jitter so a restarting Kabiro is not hit by every Runtime at once.
type Backoff struct{ attempt int }

func (backoff *Backoff) Next() time.Duration {
	delay := min(procutil.ControlReconnectMin<<min(backoff.attempt, 20), procutil.ControlReconnectMax)
	backoff.attempt++
	return delay + time.Duration(rand.Int64N(int64(delay/2)+1))
}

func (backoff *Backoff) Reset() { backoff.attempt = 0 }

func (control *Connection) writeLocked(fn func() error) error {
	control.writeLock.Lock()
	defer control.writeLock.Unlock()
	// Close announces the lost transport before TCP Close finishes. A producer
	// waiting on done must not mistake a write in that gap for a terminal report.
	select {
	case <-control.done:
		return net.ErrClosed
	default:
	}
	control.StartReader()
	if err := control.connection.SetWriteDeadline(time.Now().Add(procutil.ControlWriteTimeout)); err != nil {
		return err
	}
	return fn()
}

func (control *Connection) Write(message protocol.Message) error {
	return control.writeLocked(func() error { return control.connection.WriteJSON(message) })
}

func (control *Connection) WriteBinary(opcode, flags byte, id string, payload []byte) error {
	frame, err := protocol.EncodeBinaryFrame(opcode, flags, id, payload)
	if err != nil {
		return err
	}
	return control.writeLocked(func() error { return control.connection.WriteMessage(websocket.BinaryMessage, frame) })
}

func (control *Connection) Close() error {
	if control == nil {
		return nil
	}
	var err error
	control.closeOnce.Do(func() {
		close(control.done)
		if control.connection != nil {
			err = control.connection.Close()
		}
	})
	return err
}

func (control *Connection) KeepAlive(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-control.done:
			return
		case <-ticker.C:
			if err := control.connection.WriteControl(websocket.PingMessage, nil, time.Now().Add(procutil.ControlWriteTimeout)); err != nil {
				control.Close()
				return
			}
		}
	}
}
