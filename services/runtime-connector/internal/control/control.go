package control

import (
	"context"
	"crypto/tls"
	"crypto/x509"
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
	connection   *websocket.Conn
	readTimeout  time.Duration
	writeLock    sync.Mutex
	readOnce     sync.Once
	incoming     chan controlFrame
	readerDone   chan struct{}
	closeOnce    sync.Once
	done         chan struct{}
	source       *ParentSourceStreams
	sourceCtx    context.Context
	cancelSource context.CancelFunc
}

type controlFrame struct {
	message protocol.Message
	err     error
}

func NewConnection(connection *websocket.Conn) *Connection {
	return &Connection{connection: connection, done: make(chan struct{})}
}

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
	stopDialWatch := watchWallClockJump(dialCtx, nil, 100*time.Millisecond, 2*time.Second, cancelDial)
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
	if role == "parent" && assignment.NativeSource() != nil {
		conn.source = NewParentSourceStreams(assignment.NativeSource())
		conn.sourceCtx, conn.cancelSource = context.WithCancel(ctx)
	}
	conn.ArmReadDeadline(procutil.ControlReadTimeout)
	go conn.KeepAlive(ctx, procutil.ControlPingInterval)
	watchWallClockJump(ctx, conn.done, time.Second, 2*time.Second, func() { _ = conn.Close() })
	return conn, nil
}

// watchWallClockJump invokes onJump when the wall clock leaps forward by more
// than threshold between ticks (e.g. after gVisor / Substrate Memory-Restore),
// aborting stale pre-suspend TCP handshakes or half-open sockets immediately.
func watchWallClockJump(ctx context.Context, done <-chan struct{}, interval, threshold time.Duration, onJump func()) func() {
	stop := make(chan struct{})
	var once sync.Once
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		prev := time.Now().Round(0)
		for {
			select {
			case <-ctx.Done():
				return
			case <-done:
				return
			case <-stop:
				return
			case <-ticker.C:
				now := time.Now().Round(0)
				if now.Sub(prev) > threshold {
					onJump()
					return
				}
				prev = now
			}
		}
	}()
	return func() { once.Do(func() { close(stop) }) }
}

// Both Parent and Child use Dial, including reconnects. Reopen the
// projected trust bundle for each handshake, rather than caching the first
// CA for the process lifetime. Keep public roots and hostname verification.
func TLSConfig() (*tls.Config, error) {
	var roots *x509.CertPool
	// The native profile explicitly supplies the combined public + MITM bundle
	// in SSL_CERT_FILE. Go caches SystemCertPool, including that file's old CA,
	// so reopen the authoritative bundle rather than retaining removed anchors.
	if path := os.Getenv("SSL_CERT_FILE"); path != "" {
		pem, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("read configured trust bundle: %w", err)
		}
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("invalid configured trust bundle")
		}
	} else {
		var err error
		roots, err = x509.SystemCertPool()
		if err != nil {
			return nil, fmt.Errorf("read system trust: %w", err)
		}
	}
	if path := os.Getenv("KABIRO_CONNECTOR_CA_FILE"); path != "" {
		pem, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("read Kabiro trust bundle: %w", err)
		}
		if !roots.AppendCertsFromPEM(pem) {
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

// Parent can prepare images and hooks before its application read loop starts.
// One transport reader still has to process Ping/Pong frames during that work.
// Native Source is initialized before Parent bootstrap. Serve its authenticated
// streams here even while images and hooks are being prepared. Other application
// messages stay ordered and bounded; reading never dispatches an operation,
// restarts preparation or changes its admission.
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
				frame.err = control.connection.ReadJSON(&frame.message)
				if frame.err == nil && control.source != nil {
					switch frame.message.Type {
					case "http-request":
						control.source.Start(control.sourceCtx, control, frame.message)
						continue
					case "stream-close":
						control.source.Close(frame.message.StreamID)
						continue
					}
				}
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

func (control *Connection) ReaderDone() <-chan struct{} {
	return control.readerDone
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

func (control *Connection) Write(message protocol.Message) error {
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
	return control.connection.WriteJSON(message)
}

func (control *Connection) Close() error {
	if control == nil {
		return nil
	}
	var err error
	control.closeOnce.Do(func() {
		close(control.done)
		if control.cancelSource != nil {
			control.cancelSource()
		}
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
