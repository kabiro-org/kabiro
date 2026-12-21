package connector

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"maps"
	"net"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxSSHSessions        = 8
	maxSSHChannelsPerConn = 64
	sshStreamQueueCap     = 1024
	sshDirectDialTimeout  = 10 * time.Second
)

type sshDummyAddr string

func (a sshDummyAddr) Network() string { return "ws" }
func (a sshDummyAddr) String() string  { return string(a) }

type sshStreamConn struct {
	in   *procutil.WriteQueue[[]byte]
	rem  []byte
	send func([]byte) error
}

func (c *sshStreamConn) Read(p []byte) (int, error) {
	for len(c.rem) == 0 {
		chunk, ok := c.in.Pop()
		if !ok {
			return 0, io.EOF
		}
		c.rem = chunk
	}
	n := copy(p, c.rem)
	c.rem = c.rem[n:]
	return n, nil
}

func (c *sshStreamConn) Write(p []byte) (int, error) {
	for off := 0; off < len(p); off += 64 << 10 {
		if err := c.send(p[off:min(len(p), off+(64<<10))]); err != nil {
			return off, err
		}
	}
	return len(p), nil
}

func (c *sshStreamConn) Close() error                     { c.in.Close(); return nil }
func (c *sshStreamConn) LocalAddr() net.Addr              { return sshDummyAddr("workspace") }
func (c *sshStreamConn) RemoteAddr() net.Addr             { return sshDummyAddr("gateway") }
func (c *sshStreamConn) SetDeadline(time.Time) error      { return nil }
func (c *sshStreamConn) SetReadDeadline(time.Time) error  { return nil }
func (c *sshStreamConn) SetWriteDeadline(time.Time) error { return nil }

type sshStreamSession struct {
	streamID  string
	ctx       context.Context
	cancel    context.CancelFunc
	conn      *sshStreamConn
	closeOnce sync.Once
}

type SSHManager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	sendBinary protocol.BinarySender
	hostSigner ssh.Signer
	mu         sync.Mutex
	sessions   map[string]*sshStreamSession
}

func NewSSHManager(ctx context.Context, a protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) *SSHManager {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(priv)
	return &SSHManager{ctx: ctx, assignment: a, send: send, sendBinary: sendBinary, hostSigner: signer, sessions: map[string]*sshStreamSession{}}
}

func (m *SSHManager) closeSession(s *sshStreamSession) {
	s.cancel()
	_ = s.conn.Close()
	s.closeOnce.Do(func() { _ = m.send(protocol.Message{Type: "stream-close", StreamID: s.streamID}) })
}

func (m *SSHManager) Attach(msg protocol.Message) bool {
	if msg.StreamID == "" {
		return false
	}
	var session *sshStreamSession
	var attachErr string
	m.mu.Lock()
	switch {
	case m.ctx.Err() != nil:
		attachErr = "SSH server is stopping"
	case m.sessions[msg.StreamID] != nil:
		attachErr = "SSH stream already exists"
	case len(m.sessions) >= maxSSHSessions:
		attachErr = "SSH session limit reached"
	default:
		sCtx, cancel := context.WithCancel(m.ctx)
		id := msg.StreamID
		session = &sshStreamSession{
			streamID: id, ctx: sCtx, cancel: cancel,
			conn: &sshStreamConn{
				in: procutil.NewWriteQueue[[]byte](sshStreamQueueCap),
				send: func(chunk []byte) error {
					if m.ctx.Err() != nil {
						return m.ctx.Err()
					}
					if m.sendBinary == nil {
						return errors.New("binary sender is unavailable")
					}
					return m.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, id, chunk)
				},
			},
		}
		m.sessions[id] = session
	}
	m.mu.Unlock()
	if attachErr != "" {
		_ = m.send(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: attachErr})
		return false
	}
	if m.send(protocol.Message{Type: "websocket-ready", StreamID: msg.StreamID}) != nil {
		m.Detach(msg.StreamID)
		return false
	}
	go m.serveSession(session)
	return true
}

func (m *SSHManager) Write(msg protocol.Message) (bool, error) {
	m.mu.Lock()
	session := m.sessions[msg.StreamID]
	m.mu.Unlock()
	if session == nil {
		return false, nil
	}
	if msg.MessageType != websocket.BinaryMessage {
		return true, errors.New("SSH stream requires binary frames")
	}
	data, err := msg.PayloadBytes()
	if err != nil || len(data) > protocol.MaxMessageBytes {
		return true, errors.New("invalid SSH stream frame")
	}
	if len(data) > 0 && errors.Is(session.conn.in.Enqueue(append([]byte(nil), data...)), procutil.ErrQueueFull) {
		return true, errors.New("SSH stream buffer exceeded")
	}
	return true, nil
}

func (m *SSHManager) Detach(id string) bool {
	m.mu.Lock()
	s := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if s == nil {
		return false
	}
	m.closeSession(s)
	return true
}

func (m *SSHManager) CloseAll() {
	m.mu.Lock()
	sessions := slices.Collect(maps.Values(m.sessions))
	clear(m.sessions)
	m.mu.Unlock()
	for _, s := range sessions {
		m.closeSession(s)
	}
}

func (m *SSHManager) serveSession(s *sshStreamSession) {
	defer m.Detach(s.streamID)
	cfg := &ssh.ServerConfig{NoClientAuth: true, ServerVersion: "SSH-2.0-KabiroWorkspace"}
	cfg.AddHostKey(m.hostSigner)
	conn, chans, reqs, err := ssh.NewServerConn(s.conn, cfg)
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()
	defer context.AfterFunc(s.ctx, func() { _ = conn.Close() })()
	go ssh.DiscardRequests(reqs)
	var active atomic.Int32
	var wg sync.WaitGroup
	for newChan := range chans {
		if active.Add(1) > maxSSHChannelsPerConn {
			active.Add(-1)
			_ = newChan.Reject(ssh.ResourceShortage, "channel limit reached")
			continue
		}
		wg.Go(func() { defer active.Add(-1); m.handleChannel(s.ctx, newChan) })
	}
	wg.Wait()
}

func (m *SSHManager) handleChannel(ctx context.Context, newChan ssh.NewChannel) {
	switch newChan.ChannelType() {
	case "session":
		if ch, reqs, err := newChan.Accept(); err == nil {
			m.runSSHSession(ctx, ch, reqs)
		}
	case "direct-tcpip":
		var req struct {
			DestHost string
			DestPort uint32
			OrigHost string
			OrigPort uint32
		}
		if ssh.Unmarshal(newChan.ExtraData(), &req) != nil {
			_ = newChan.Reject(ssh.Prohibited, "port forwarding is restricted to loopback addresses")
			return
		}
		h := strings.TrimSpace(strings.ToLower(req.DestHost))
		if ip := net.ParseIP(h); (h != "localhost" && (ip == nil || !ip.IsLoopback())) || req.DestPort == 0 || req.DestPort > 65535 {
			_ = newChan.Reject(ssh.Prohibited, "port forwarding is restricted to loopback addresses")
			return
		}
		target, err := (&net.Dialer{Timeout: sshDirectDialTimeout}).DialContext(ctx, "tcp", net.JoinHostPort(req.DestHost, strconv.Itoa(int(req.DestPort))))
		if err != nil {
			_ = newChan.Reject(ssh.ConnectionFailed, "loopback connection failed")
			return
		}
		ch, reqs, err := newChan.Accept()
		if err != nil {
			_ = target.Close()
			return
		}
		go ssh.DiscardRequests(reqs)
		defer func() { _ = ch.Close(); _ = target.Close() }()
		defer context.AfterFunc(ctx, func() { _ = target.Close(); _ = ch.Close() })()
		var wg sync.WaitGroup
		wg.Go(func() {
			_, _ = io.Copy(target, ch)
			if tcp, ok := target.(*net.TCPConn); ok {
				_ = tcp.CloseWrite()
			}
		})
		wg.Go(func() { _, _ = io.Copy(ch, target); _ = ch.CloseWrite() })
		wg.Wait()
	default:
		_ = newChan.Reject(ssh.UnknownChannelType, "unsupported channel type")
	}
}

func (m *SSHManager) runSSHSession(sessionCtx context.Context, ch ssh.Channel, reqs <-chan *ssh.Request) {
	cmdCtx, cmdCancel := context.WithCancel(sessionCtx)
	var cmdDone chan struct{}
	defer func() {
		cmdCancel()
		_ = ch.Close()
		if cmdDone != nil {
			<-cmdDone
		}
	}()
	hasPTY, started, termName, envVars := false, false, "xterm-256color", map[string]string{}
	var ptyMu sync.Mutex
	ptySize := pty.Winsize{Rows: 30, Cols: 100}
	var ptyFile *os.File
	closePTY := func() {
		ptyMu.Lock()
		if f := ptyFile; f != nil {
			ptyFile = nil
			_ = f.Close()
		}
		ptyMu.Unlock()
	}
	setSize := func(cols, rows uint32, live bool) {
		if cols == 0 || cols > 1000 || rows == 0 || rows > 500 {
			return
		}
		ptyMu.Lock()
		ptySize = pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}
		if live && ptyFile != nil {
			_ = pty.Setsize(ptyFile, &ptySize)
		}
		ptyMu.Unlock()
	}
	finish := func(waitErr error) {
		var code uint32
		if waitErr != nil {
			code = 1
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) && exitErr.ExitCode() >= 0 {
				code = uint32(exitErr.ExitCode())
			}
		}
		_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{code}))
		_ = ch.CloseWrite()
		_ = ch.Close()
	}
	reply := func(req *ssh.Request, ok bool) {
		if req.WantReply {
			_ = req.Reply(ok, nil)
		}
	}
	startCmd := func(req *ssh.Request, cmd *exec.Cmd, usePTY bool) {
		started = true
		extraEnv := maps.Clone(envVars)
		if usePTY {
			ptyMu.Lock()
			size := ptySize
			ptyMu.Unlock()
			f, err := procutil.StartWorkspacePTY(cmd, m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, extraEnv, termName, size)
			if err != nil {
				reply(req, false)
				_ = ch.Close()
				return
			}
			ptyMu.Lock()
			ptyFile = f
			_ = pty.Setsize(f, &ptySize)
			ptyMu.Unlock()
			reply(req, true)
			cmdDone = make(chan struct{})
			go func() {
				defer close(cmdDone)
				defer closePTY()
				defer context.AfterFunc(cmdCtx, func() { procutil.StopAssignedProcess(cmd); closePTY() })()
				readDone := make(chan struct{})
				go func() { defer close(readDone); _, _ = io.Copy(ch, f) }()
				go func() { _, _ = io.Copy(f, ch) }()
				waitErr := cmd.Wait()
				select {
				case <-readDone:
				case <-time.After(200 * time.Millisecond):
					closePTY()
					<-readDone
				}
				finish(waitErr)
			}()
			return
		}
		cmd.Dir = m.assignment.WorkspaceFolder
		cmd.Env = procutil.WorkspaceEnvironment(m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, extraEnv, "")
		cmd.Stdout, cmd.Stderr = ch, ch.Stderr()
		procutil.PrepareAssignedProcess(cmd)
		stdinPipe, err := cmd.StdinPipe()
		if err == nil {
			err = cmd.Start()
		}
		if err != nil {
			if stdinPipe != nil {
				_ = stdinPipe.Close()
			}
			reply(req, false)
			_ = ch.Close()
			return
		}
		reply(req, true)
		cmdDone = make(chan struct{})
		go func() {
			defer close(cmdDone)
			defer context.AfterFunc(cmdCtx, func() { procutil.StopAssignedProcess(cmd) })()
			go func() { defer stdinPipe.Close(); _, _ = io.Copy(stdinPipe, ch) }()
			finish(cmd.Wait())
		}()
	}

	for req := range reqs {
		switch req.Type {
		case "pty-req":
			var p struct {
				Term                      string
				Cols, Rows, Width, Height uint32
				Modes                     string
			}
			if ssh.Unmarshal(req.Payload, &p) != nil {
				reply(req, false)
				continue
			}
			hasPTY = true
			if p.Term != "" && len(p.Term) <= 64 {
				termName = p.Term
			}
			setSize(p.Cols, p.Rows, false)
			reply(req, true)
		case "window-change":
			var p struct{ Cols, Rows, Width, Height uint32 }
			ok := ssh.Unmarshal(req.Payload, &p) == nil
			if ok {
				setSize(p.Cols, p.Rows, true)
			}
			reply(req, ok)
		case "env":
			var p struct{ Name, Value string }
			ok := !started && ssh.Unmarshal(req.Payload, &p) == nil && procutil.AllowedClientEnv(p.Name, p.Value)
			if ok {
				envVars[p.Name] = p.Value
			}
			reply(req, ok)
		case "shell":
			if started {
				reply(req, false)
			} else {
				startCmd(req, exec.CommandContext(cmdCtx, procutil.DefaultShell(), "-l"), hasPTY)
			}
		case "exec":
			var p struct{ Command string }
			if started || ssh.Unmarshal(req.Payload, &p) != nil || strings.TrimSpace(p.Command) == "" {
				reply(req, false)
			} else {
				startCmd(req, exec.CommandContext(cmdCtx, procutil.DefaultShell(), "-c", p.Command), hasPTY)
			}
		case "subsystem":
			var p struct{ Name string }
			if sftp := findSFTPServer(); started || ssh.Unmarshal(req.Payload, &p) != nil || p.Name != "sftp" || sftp == "" {
				reply(req, false)
			} else {
				startCmd(req, exec.CommandContext(cmdCtx, sftp), false)
			}
		default:
			reply(req, false)
		}
	}
}

func findSFTPServer() string {
	for _, p := range []string{"/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server", "/usr/libexec/sftp-server"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	p, _ := exec.LookPath("sftp-server")
	return p
}
