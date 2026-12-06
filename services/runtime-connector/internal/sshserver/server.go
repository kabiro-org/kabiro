package sshserver

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxSSHSessions      = 8
	sshWriteChunkBytes  = 32 << 10
	sshReadQueueEntries = 256
	sshDialTimeout      = 10 * time.Second
)

// Manager runs an embedded pure-Go SSH2 server over Kabiro runtime streams.
// It never opens a listening TCP socket inside the sandbox; every connection
// arrives through Kabiro's OAuth- and writer-authorized WebSocket hub.
type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	hostSigner ssh.Signer

	mutex    sync.Mutex
	sessions map[string]*sshSession
}

type sshSession struct {
	streamID  string
	conn      *streamConn
	cancel    context.CancelFunc
	closeOnce sync.Once
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error) (*Manager, error) {
	_, privateKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	signer, err := ssh.NewSignerFromKey(privateKey)
	if err != nil {
		return nil, err
	}
	return &Manager{
		ctx:        ctx,
		assignment: assignment,
		send:       send,
		hostSigner: signer,
		sessions:   make(map[string]*sshSession),
	}, nil
}

func (manager *Manager) Attach(message protocol.Message) {
	if message.StreamID == "" {
		return
	}
	manager.mutex.Lock()
	if manager.ctx.Err() != nil {
		manager.mutex.Unlock()
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "SSH server is stopping"})
		return
	}
	if _, exists := manager.sessions[message.StreamID]; exists {
		manager.mutex.Unlock()
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "SSH stream already exists"})
		return
	}
	if len(manager.sessions) >= maxSSHSessions {
		manager.mutex.Unlock()
		_ = manager.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "SSH session limit reached"})
		return
	}
	sessionCtx, cancel := context.WithCancel(manager.ctx)
	conn := newStreamConn(message.StreamID, manager.send)
	session := &sshSession{
		streamID: message.StreamID,
		conn:     conn,
		cancel:   cancel,
	}
	manager.sessions[message.StreamID] = session
	manager.mutex.Unlock()

	if err := manager.send(protocol.Message{Type: "websocket-ready", StreamID: message.StreamID}); err != nil {
		manager.Detach(message.StreamID)
		return
	}
	go manager.serve(sessionCtx, session)
}

func (manager *Manager) Write(message protocol.Message) (bool, error) {
	manager.mutex.Lock()
	session := manager.sessions[message.StreamID]
	manager.mutex.Unlock()
	if session == nil {
		return false, nil
	}
	if message.MessageType != websocket.BinaryMessage {
		return true, errors.New("SSH stream requires binary frames")
	}
	data, err := base64.StdEncoding.DecodeString(message.Data)
	if err != nil || len(data) > protocol.MaxMessageBytes {
		return true, errors.New("invalid SSH stream frame")
	}
	if !session.conn.push(data) {
		manager.Detach(message.StreamID)
		return true, errors.New("SSH stream buffer exceeded")
	}
	return true, nil
}

func (manager *Manager) Detach(streamID string) bool {
	manager.mutex.Lock()
	session := manager.sessions[streamID]
	if session != nil {
		delete(manager.sessions, streamID)
	}
	manager.mutex.Unlock()
	if session == nil {
		return false
	}
	session.cancel()
	_ = session.conn.Close()
	session.closeOnce.Do(func() {
		_ = manager.send(protocol.Message{Type: "stream-close", StreamID: streamID})
	})
	return true
}

func (manager *Manager) CloseAll() {
	manager.mutex.Lock()
	sessions := make([]*sshSession, 0, len(manager.sessions))
	for id, session := range manager.sessions {
		sessions = append(sessions, session)
		delete(manager.sessions, id)
	}
	manager.mutex.Unlock()
	for _, session := range sessions {
		session.cancel()
		_ = session.conn.Close()
		session.closeOnce.Do(func() {
			_ = manager.send(protocol.Message{Type: "stream-close", StreamID: session.streamID})
		})
	}
}

func (manager *Manager) ActiveCount() int {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	return len(manager.sessions)
}

func (manager *Manager) serve(ctx context.Context, session *sshSession) {
	defer func() {
		manager.Detach(session.streamID)
	}()

	config := &ssh.ServerConfig{
		NoClientAuth:  true,
		ServerVersion: "SSH-2.0-Kabiro",
	}
	config.AddHostKey(manager.hostSigner)

	serverConn, channels, requests, err := ssh.NewServerConn(session.conn, config)
	if err != nil {
		return
	}
	defer serverConn.Close()

	go func() {
		<-ctx.Done()
		_ = serverConn.Close()
	}()

	go handleGlobalRequests(requests)

	var wg sync.WaitGroup
	for newChannel := range channels {
		switch newChannel.ChannelType() {
		case "session":
			channel, channelRequests, err := newChannel.Accept()
			if err != nil {
				continue
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				manager.handleSessionChannel(ctx, channel, channelRequests)
			}()
		case "direct-tcpip":
			wg.Add(1)
			go func(ch ssh.NewChannel) {
				defer wg.Done()
				handleDirectTCPIP(ctx, ch)
			}(newChannel)
		default:
			_ = newChannel.Reject(ssh.UnknownChannelType, "unsupported channel type")
		}
	}
	wg.Wait()
}

func handleGlobalRequests(requests <-chan *ssh.Request) {
	for request := range requests {
		switch request.Type {
		case "keepalive@openssh.com", "no-more-sessions@openssh.com":
			if request.WantReply {
				_ = request.Reply(true, nil)
			}
		default:
			if request.WantReply {
				_ = request.Reply(false, nil)
			}
		}
	}
}

type ptyRequest struct {
	Term   string
	Cols   uint32
	Rows   uint32
	Width  uint32
	Height uint32
	Modes  string
}

type windowChangeRequest struct {
	Cols   uint32
	Rows   uint32
	Width  uint32
	Height uint32
}

type execRequest struct {
	Command string
}

type envRequest struct {
	Name  string
	Value string
}

type subsystemRequest struct {
	Name string
}

type directTCPIPRequest struct {
	DestHost string
	DestPort uint32
	OrigHost string
	OrigPort uint32
}

func (manager *Manager) handleSessionChannel(ctx context.Context, channel ssh.Channel, requests <-chan *ssh.Request) {
	defer channel.Close()

	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		hasPTY   bool
		termName = "xterm-256color"
		ptySize  = pty.Winsize{Rows: 30, Cols: 100}
		envVars  = make(map[string]string)
		ptyFile  *os.File
		ptyLock  sync.Mutex
		started  bool
		cmdDone  chan struct{}
	)

	setPtyFile := func(file *os.File) {
		ptyLock.Lock()
		ptyFile = file
		if file != nil {
			_ = pty.Setsize(file, &ptySize)
		}
		ptyLock.Unlock()
	}

	closePtyFile := func() {
		ptyLock.Lock()
		file := ptyFile
		ptyFile = nil
		if file != nil {
			_ = file.Close()
		}
		ptyLock.Unlock()
	}

	startCommand := func(cmd *exec.Cmd, usePTY bool, request *ssh.Request) {
		started = true
		cmdDone = make(chan struct{})
		envCopy := make(map[string]string, len(envVars))
		for k, v := range envVars {
			envCopy[k] = v
		}
		ptyLock.Lock()
		initialSize := ptySize
		ptyLock.Unlock()
		go func() {
			defer close(cmdDone)
			_ = manager.runSessionCommand(sessionCtx, channel, cmd, usePTY, termName, initialSize, envCopy, setPtyFile, closePtyFile, request)
		}()
	}

	for {
		select {
		case <-cmdDone:
			return
		case request, ok := <-requests:
			if !ok {
				if cmdDone != nil {
					<-cmdDone
				}
				return
			}
			switch request.Type {
			case "pty-req":
				var req ptyRequest
				if err := ssh.Unmarshal(request.Payload, &req); err != nil {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				hasPTY = true
				if req.Term != "" && len(req.Term) <= 64 {
					termName = req.Term
				}
				if req.Cols > 0 && req.Cols <= 1000 && req.Rows > 0 && req.Rows <= 500 {
					ptyLock.Lock()
					ptySize = pty.Winsize{Cols: uint16(req.Cols), Rows: uint16(req.Rows)}
					ptyLock.Unlock()
				}
				if request.WantReply {
					_ = request.Reply(true, nil)
				}
			case "window-change":
				var req windowChangeRequest
				if err := ssh.Unmarshal(request.Payload, &req); err == nil &&
					req.Cols > 0 && req.Cols <= 1000 && req.Rows > 0 && req.Rows <= 500 {
					ptyLock.Lock()
					ptySize = pty.Winsize{Cols: uint16(req.Cols), Rows: uint16(req.Rows)}
					if ptyFile != nil {
						_ = pty.Setsize(ptyFile, &ptySize)
					}
					ptyLock.Unlock()
				}
				if request.WantReply {
					_ = request.Reply(true, nil)
				}
			case "env":
				var req envRequest
				if !started && ssh.Unmarshal(request.Payload, &req) == nil && allowedClientEnv(req.Name, req.Value) {
					envVars[req.Name] = req.Value
					if request.WantReply {
						_ = request.Reply(true, nil)
					}
				} else if request.WantReply {
					_ = request.Reply(false, nil)
				}
			case "shell":
				if started {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				shell := defaultShell()
				cmd := exec.CommandContext(sessionCtx, shell, "-l")
				startCommand(cmd, hasPTY, request)
			case "exec":
				if started {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				var req execRequest
				if err := ssh.Unmarshal(request.Payload, &req); err != nil || strings.TrimSpace(req.Command) == "" {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				shell := defaultShell()
				cmd := exec.CommandContext(sessionCtx, shell, "-c", req.Command)
				startCommand(cmd, hasPTY, request)
			case "subsystem":
				if started {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				var req subsystemRequest
				if err := ssh.Unmarshal(request.Payload, &req); err != nil || req.Name != "sftp" {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				sftpPath := findSFTPServer()
				if sftpPath == "" {
					if request.WantReply {
						_ = request.Reply(false, nil)
					}
					continue
				}
				cmd := exec.CommandContext(sessionCtx, sftpPath)
				startCommand(cmd, false, request)
			default:
				if request.WantReply {
					_ = request.Reply(false, nil)
				}
			}
		}
	}
}

func (manager *Manager) runSessionCommand(
	ctx context.Context,
	channel ssh.Channel,
	cmd *exec.Cmd,
	usePTY bool,
	termName string,
	size pty.Winsize,
	extraEnv map[string]string,
	setPtyFile func(*os.File),
	closePtyFile func(),
	request *ssh.Request,
) error {
	if manager.assignment.WorkspaceFolder != "" {
		cmd.Dir = manager.assignment.WorkspaceFolder
	}
	env := procutil.AssignedEnvironment(os.Environ(), manager.assignment.RuntimeEnvironment)
	if usePTY && termName != "" {
		env = append(env, "TERM="+termName)
	}
	for name, value := range extraEnv {
		env = append(env, name+"="+value)
	}
	cmd.Env = env

	if usePTY {
		var file *os.File
		err := manager.assignment.StartNativeWriter(func() error {
			var startErr error
			file, startErr = pty.StartWithSize(cmd, &size)
			return startErr
		})
		if err != nil {
			if request.WantReply {
				_ = request.Reply(false, nil)
			}
			return err
		}
		setPtyFile(file)
		defer closePtyFile()
		if request.WantReply {
			_ = request.Reply(true, nil)
		}

		done := make(chan struct{})
		go func() {
			select {
			case <-ctx.Done():
				closePtyFile()
			case <-done:
			}
		}()

		var copyWG sync.WaitGroup
		copyWG.Add(1)
		go func() {
			defer copyWG.Done()
			_, _ = io.Copy(channel, file)
		}()
		go func() {
			_, _ = io.Copy(file, channel)
		}()

		waitErr := cmd.Wait()
		close(done)
		closePtyFile()
		copyWG.Wait()
		sendExitStatus(channel, exitCodeFromError(waitErr))
		return nil
	}

	procutil.PrepareAssignedProcess(cmd)
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		if request.WantReply {
			_ = request.Reply(false, nil)
		}
		return err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdinPipe.Close()
		if request.WantReply {
			_ = request.Reply(false, nil)
		}
		return err
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		if request.WantReply {
			_ = request.Reply(false, nil)
		}
		return err
	}
	err = manager.assignment.StartNativeWriter(func() error {
		return cmd.Start()
	})
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		_ = stderrPipe.Close()
		if request.WantReply {
			_ = request.Reply(false, nil)
		}
		return err
	}
	if request.WantReply {
		_ = request.Reply(true, nil)
	}

	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			procutil.StopAssignedProcess(cmd)
		case <-done:
		}
	}()

	var outputWG sync.WaitGroup
	outputWG.Add(2)
	go func() {
		defer outputWG.Done()
		_, _ = io.Copy(channel, stdoutPipe)
	}()
	go func() {
		defer outputWG.Done()
		_, _ = io.Copy(channel.Stderr(), stderrPipe)
	}()
	go func() {
		_, _ = io.Copy(stdinPipe, channel)
		_ = stdinPipe.Close()
	}()

	outputWG.Wait()
	waitErr := cmd.Wait()
	close(done)
	sendExitStatus(channel, exitCodeFromError(waitErr))
	return nil
}

func handleDirectTCPIP(ctx context.Context, newChannel ssh.NewChannel) {
	var req directTCPIPRequest
	if err := ssh.Unmarshal(newChannel.ExtraData(), &req); err != nil {
		_ = newChannel.Reject(ssh.Prohibited, "invalid direct-tcpip payload")
		return
	}
	if !isLoopbackHost(req.DestHost) || req.DestPort == 0 || req.DestPort > 65535 {
		_ = newChannel.Reject(ssh.Prohibited, "port forwarding is restricted to loopback addresses")
		return
	}
	dialer := net.Dialer{Timeout: sshDialTimeout}
	target, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(req.DestHost, strconv.Itoa(int(req.DestPort))))
	if err != nil {
		_ = newChannel.Reject(ssh.ConnectionFailed, "loopback connection failed")
		return
	}
	channel, requests, err := newChannel.Accept()
	if err != nil {
		_ = target.Close()
		return
	}
	go ssh.DiscardRequests(requests)

	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = target.Close()
			_ = channel.Close()
		case <-done:
		}
	}()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(target, channel)
		if tcpConn, ok := target.(*net.TCPConn); ok {
			_ = tcpConn.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(channel, target)
		_ = channel.CloseWrite()
	}()
	wg.Wait()
	close(done)
	_ = target.Close()
	_ = channel.Close()
}

func isLoopbackHost(host string) bool {
	trimmed := strings.TrimSpace(strings.ToLower(host))
	if trimmed == "localhost" {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

func allowedClientEnv(name, value string) bool {
	if len(name) == 0 || len(name) > 64 || len(value) > 4096 {
		return false
	}
	upper := strings.ToUpper(name)
	for _, r := range name {
		if !((r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_') {
			return false
		}
	}
	if strings.HasPrefix(upper, "LD_") ||
		strings.HasPrefix(upper, "DYLD_") ||
		strings.HasPrefix(upper, "KABIRO_") ||
		strings.HasPrefix(upper, "OPENCODE_") ||
		upper == "PATH" ||
		upper == "HOME" ||
		upper == "SHELL" ||
		upper == "USER" ||
		upper == "IFS" ||
		upper == "ENV" ||
		upper == "BASH_ENV" {
		return false
	}
	return true
}

func defaultShell() string {
	shell := os.Getenv("SHELL")
	if strings.HasPrefix(shell, "/") {
		if _, err := os.Stat(shell); err == nil {
			return shell
		}
	}
	for _, candidate := range []string{"/bin/bash", "/bin/sh"} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "/bin/sh"
}

func findSFTPServer() string {
	for _, candidate := range []string{
		"/usr/lib/openssh/sftp-server",
		"/usr/libexec/openssh/sftp-server",
		"/usr/libexec/sftp-server",
	} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	if path, err := exec.LookPath("sftp-server"); err == nil {
		return path
	}
	return ""
}

func sendExitStatus(channel ssh.Channel, code uint32) {
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, code)
	_, _ = channel.SendRequest("exit-status", false, payload)
}

func exitCodeFromError(err error) uint32 {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() >= 0 {
		return uint32(exitErr.ExitCode())
	}
	return 1
}

// streamConn adapts runtime-connector's message-framed WebSocket stream to net.Conn.
type streamConn struct {
	streamID string
	send     func(protocol.Message) error

	incoming chan []byte
	done     chan struct{}
	closeMu  sync.Mutex
	closed   bool
	readMu   sync.Mutex
	pending  []byte
}

func newStreamConn(streamID string, send func(protocol.Message) error) *streamConn {
	return &streamConn{
		streamID: streamID,
		send:     send,
		incoming: make(chan []byte, sshReadQueueEntries),
		done:     make(chan struct{}),
	}
}

func (conn *streamConn) push(data []byte) bool {
	if len(data) == 0 {
		return true
	}
	copied := append([]byte(nil), data...)
	select {
	case <-conn.done:
		return false
	default:
	}
	select {
	case <-conn.done:
		return false
	case conn.incoming <- copied:
		return true
	default:
		return false
	}
}

func (conn *streamConn) Read(p []byte) (int, error) {
	conn.readMu.Lock()
	defer conn.readMu.Unlock()
	for len(conn.pending) == 0 {
		select {
		case chunk := <-conn.incoming:
			conn.pending = chunk
		case <-conn.done:
			return 0, io.EOF
		}
	}
	n := copy(p, conn.pending)
	conn.pending = conn.pending[n:]
	return n, nil
}

func (conn *streamConn) Write(p []byte) (int, error) {
	select {
	case <-conn.done:
		return 0, net.ErrClosed
	default:
	}
	written := 0
	for len(p) > 0 {
		chunk := p
		if len(chunk) > sshWriteChunkBytes {
			chunk = p[:sshWriteChunkBytes]
		}
		if err := conn.send(protocol.Message{
			Type:        "websocket-message",
			StreamID:    conn.streamID,
			MessageType: websocket.BinaryMessage,
			Data:        base64.StdEncoding.EncodeToString(chunk),
		}); err != nil {
			return written, err
		}
		written += len(chunk)
		p = p[len(chunk):]
	}
	return written, nil
}

func (conn *streamConn) Close() error {
	conn.closeMu.Lock()
	if !conn.closed {
		conn.closed = true
		close(conn.done)
	}
	conn.closeMu.Unlock()
	return nil
}

type streamAddr string

func (a streamAddr) Network() string { return "kabiro-stream" }
func (a streamAddr) String() string  { return string(a) }

func (conn *streamConn) LocalAddr() net.Addr                { return streamAddr("kabiro-actor") }
func (conn *streamConn) RemoteAddr() net.Addr               { return streamAddr(conn.streamID) }
func (conn *streamConn) SetDeadline(_ time.Time) error      { return nil }
func (conn *streamConn) SetReadDeadline(_ time.Time) error  { return nil }
func (conn *streamConn) SetWriteDeadline(_ time.Time) error { return nil }
