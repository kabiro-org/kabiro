package control

import (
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

func Dial(ctx context.Context, assignment protocol.Assignment, role string, token string) (*Connection, error) {
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	headers.Set("X-Kabiro-Runtime-Attempt", assignment.RuntimeAttemptID)
	headers.Set("X-Kabiro-Runtime-Generation", fmt.Sprint(assignment.Generation))
	headers.Set("X-Kabiro-Connector-Role", role)
	uid := assignment.NativeActorUID()
	if uid == "" {
		uid = os.Getenv("KABIRO_SUBSTRATE_ACTOR_UID")
	}
	if uid != "" {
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
	if skewThreshold > 0 && wallDelta-monoDelta > skewThreshold {
		return true
	}
	return wallDelta > wallThreshold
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
	var once sync.Once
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
				wallDelta := nowWall.Sub(prevWall)
				monoDelta := now.Sub(prevMono)
				if wallClockJumped(wallDelta, monoDelta, skewThreshold, wallThreshold) {
					onJump()
					return
				}
				prevMono = now
				prevWall = nowWall
			}
		}
	}()
	return func() { once.Do(func() { close(stop) }) }
}

// TLSConfig builds a fresh TLS client config from SSL_CERT_FILE (or system roots)
// plus optional KABIRO_CONNECTOR_CA_FILE so CA rotations and anchor removals take
// effect immediately on reconnect.
func TLSConfig() (*tls.Config, error) {
	sslPath := os.Getenv("SSL_CERT_FILE")
	kabiroPath := os.Getenv("KABIRO_CONNECTOR_CA_FILE")

	var roots *x509.CertPool
	if sslPath != "" {
		pemBytes, err := os.ReadFile(sslPath)
		if err != nil {
			return nil, fmt.Errorf("read configured trust bundle: %w", err)
		}
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM(pemBytes) {
			return nil, fmt.Errorf("invalid configured trust bundle")
		}
	} else {
		var err error
		roots, err = x509.SystemCertPool()
		if err != nil {
			return nil, fmt.Errorf("read system trust: %w", err)
		}
	}
	if kabiroPath != "" && kabiroPath != sslPath {
		pemBytes, err := os.ReadFile(kabiroPath)
		if err != nil {
			return nil, fmt.Errorf("read Kabiro trust bundle: %w", err)
		}
		if !roots.AppendCertsFromPEM(pemBytes) {
			return nil, fmt.Errorf("invalid Kabiro trust bundle")
		}
	}
	return &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}, nil
}

// Every frame from Kabiro, including its pong replies to our pings, extends
// the read deadline. A socket that goes silent for ControlReadTimeout is
// half-open and its blocked read fails so the caller can reconnect.
func (control *Connection) ArmReadDeadline(timeout time.Duration) {
	control.readTimeout = timeout
	extend := func() error {
		return control.connection.SetReadDeadline(time.Now().Add(timeout))
	}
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

func (control *Connection) Done() <-chan struct{} {
	return control.done
}

// Preserve the socket's receive order, including complete frames received before
// EOF. A terminal frame is not an acknowledgement of an application operation.
func (control *Connection) Read(message *protocol.Message) error {
	control.StartReader()
	receive := func(frame controlFrame) error {
		*message = frame.message
		return frame.err
	}
	select {
	case frame := <-control.incoming:
		return receive(frame)
	default:
	}
	select {
	case frame := <-control.incoming:
		return receive(frame)
	case <-control.done:
		select {
		case frame := <-control.incoming:
			return receive(frame)
		default:
			return net.ErrClosed
		}
	}
}

// Backoff spaces control reconnect attempts with exponential growth
// and jitter so a restarting Kabiro is not hit by every Runtime at once.
type Backoff struct{ attempt int }

func (backoff *Backoff) Next() time.Duration {
	delay := procutil.ControlReconnectMin
	for step := 0; step < backoff.attempt && delay < procutil.ControlReconnectMax; step++ {
		delay *= 2
	}
	delay = min(delay, procutil.ControlReconnectMax)
	backoff.attempt++
	return delay + time.Duration(rand.Int64N(int64(delay/2)+1))
}

func (backoff *Backoff) Reset() { backoff.attempt = 0 }

func (control *Connection) prepareWriteLocked() error {
	// Close announces the lost transport before TCP Close finishes. A producer
	// waiting on done must not mistake a write in that gap for a terminal report.
	select {
	case <-control.done:
		return net.ErrClosed
	default:
	}
	control.StartReader()
	return control.connection.SetWriteDeadline(time.Now().Add(procutil.ControlWriteTimeout))
}

func (control *Connection) Write(message protocol.Message) error {
	control.writeLock.Lock()
	defer control.writeLock.Unlock()
	if err := control.prepareWriteLocked(); err != nil {
		return err
	}
	return control.connection.WriteJSON(message)
}

func (control *Connection) WriteBinary(opcode, flags byte, id string, payload []byte) error {
	frame, err := protocol.EncodeBinaryFrame(opcode, flags, id, payload)
	if err != nil {
		return err
	}
	control.writeLock.Lock()
	defer control.writeLock.Unlock()
	if err := control.prepareWriteLocked(); err != nil {
		return err
	}
	return control.connection.WriteMessage(websocket.BinaryMessage, frame)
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
			if err := control.connection.WriteControl(
				websocket.PingMessage,
				nil,
				time.Now().Add(procutil.ControlWriteTimeout),
			); err != nil {
				control.Close()
				return
			}
		}
	}
}
