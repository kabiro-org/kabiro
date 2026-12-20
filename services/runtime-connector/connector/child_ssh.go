package connector

import (
	"context"
	"encoding/binary"
	"encoding/json"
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
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	maxSSHSessions        = 8
	maxSSHChannelsPerConn = 64
	sshChildQueueCap      = 1056
	sshChildRequestCap    = 64
	sshDirectDialTimeout  = 10 * time.Second
)

type sshInItem struct {
	data []byte
	eof  bool
}

type sshChildChannel struct {
	id        uint32
	ctx       context.Context
	cancel    context.CancelFunc
	inQueue   *procutil.WriteQueue[sshInItem]
	reqQueue  *procutil.WriteQueue[protocol.SSHRequestPayload]
	sendWin   *protocol.SSHWindow
	closeOnce sync.Once
}

func (ch *sshChildChannel) close() {
	ch.closeOnce.Do(func() {
		ch.cancel()
		ch.inQueue.Close()
		if ch.reqQueue != nil {
			ch.reqQueue.Close()
		}
		ch.sendWin.Close()
	})
}

type sshMuxSession struct {
	streamID  string
	ctx       context.Context
	cancel    context.CancelFunc
	mu        sync.Mutex
	channels  map[uint32]*sshChildChannel
	closed    bool
	closeOnce sync.Once
}

func (s *sshMuxSession) closeChannels() {
	s.mu.Lock()
	s.closed = true
	chans := slices.Collect(maps.Values(s.channels))
	clear(s.channels)
	s.mu.Unlock()
	s.cancel()
	for _, ch := range chans {
		ch.close()
	}
}

func (s *sshMuxSession) channel(id uint32, remove bool) *sshChildChannel {
	s.mu.Lock()
	ch := s.channels[id]
	if remove {
		delete(s.channels, id)
	}
	s.mu.Unlock()
	return ch
}

type SSHManager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	sendBinary protocol.BinarySender
	mu         sync.Mutex
	sessions   map[string]*sshMuxSession
}

func NewSSHManager(ctx context.Context, a protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) *SSHManager {
	return &SSHManager{ctx: ctx, assignment: a, send: send, sendBinary: sendBinary, sessions: map[string]*sshMuxSession{}}
}

func (m *SSHManager) sendFrame(id string, frame []byte) error {
	if m.ctx.Err() != nil {
		return m.ctx.Err()
	}
	if m.sendBinary == nil {
		return errors.New("binary sender is unavailable")
	}
	return m.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSBinary, id, frame)
}

func (m *SSHManager) sendJSON(id string, op byte, chanID uint32, v any) {
	if fr, err := protocol.EncodeSSHJSON(op, chanID, v); err == nil {
		_ = m.sendFrame(id, fr)
	}
}

func (m *SSHManager) closeSession(s *sshMuxSession) {
	s.closeChannels()
	s.closeOnce.Do(func() { _ = m.send(protocol.Message{Type: "stream-close", StreamID: s.streamID}) })
}

func (m *SSHManager) Attach(msg protocol.Message) bool {
	if msg.StreamID == "" {
		return false
	}
	m.mu.Lock()
	var attachErr string
	switch {
	case m.ctx.Err() != nil:
		attachErr = "SSH server is stopping"
	case m.sessions[msg.StreamID] != nil:
		attachErr = "SSH stream already exists"
	case len(m.sessions) >= maxSSHSessions:
		attachErr = "SSH session limit reached"
	default:
		sCtx, cancel := context.WithCancel(m.ctx)
		m.sessions[msg.StreamID] = &sshMuxSession{streamID: msg.StreamID, ctx: sCtx, cancel: cancel, channels: map[uint32]*sshChildChannel{}}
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
	op, chanID, payload, err := protocol.DecodeSSHFrame(data)
	if err != nil {
		return true, err
	}
	switch op {
	case protocol.SSHOpOpen:
		var req protocol.SSHOpenPayload
		if json.Unmarshal(payload, &req) != nil {
			m.sendJSON(session.streamID, protocol.SSHOpOpenErr, chanID, protocol.SSHErrorPayload{Reason: protocol.SSHReasonProhibited, Message: "invalid channel open payload"})
			return true, nil
		}
		m.openSSHChannel(session, chanID, req)
	case protocol.SSHOpRequest:
		if ch := session.channel(chanID, false); ch != nil && ch.reqQueue != nil {
			var req protocol.SSHRequestPayload
			if json.Unmarshal(payload, &req) == nil && errors.Is(ch.reqQueue.Enqueue(req), procutil.ErrQueueFull) {
				return true, errors.New("SSH request queue exceeded")
			}
		}
	case protocol.SSHOpData:
		if ch := session.channel(chanID, false); ch != nil && len(payload) > 0 && errors.Is(ch.inQueue.Enqueue(sshInItem{data: append([]byte(nil), payload...)}), procutil.ErrQueueFull) {
			return true, errors.New("SSH channel buffer exceeded")
		}
	case protocol.SSHOpEOF:
		if ch := session.channel(chanID, false); ch != nil && errors.Is(ch.inQueue.Enqueue(sshInItem{eof: true}), procutil.ErrQueueFull) {
			return true, errors.New("SSH channel buffer exceeded")
		}
	case protocol.SSHOpWindow:
		if ch := session.channel(chanID, false); ch != nil && len(payload) == 4 {
			ch.sendWin.Release(int(binary.BigEndian.Uint32(payload)))
		}
	case protocol.SSHOpClose:
		if ch := session.channel(chanID, true); ch != nil {
			ch.close()
		}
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

func (m *SSHManager) openSSHChannel(session *sshMuxSession, chanID uint32, req protocol.SSHOpenPayload) {
	if req.Kind != "session" && req.Kind != "direct-tcpip" {
		m.sendJSON(session.streamID, protocol.SSHOpOpenErr, chanID, protocol.SSHErrorPayload{Reason: protocol.SSHReasonUnknownType, Message: "unsupported channel type"})
		return
	}
	if req.Kind == "direct-tcpip" && !protocol.SSHLoopbackTarget(req.Host, uint32(req.Port)) {
		m.sendJSON(session.streamID, protocol.SSHOpOpenErr, chanID, protocol.SSHErrorPayload{Reason: protocol.SSHReasonProhibited, Message: "port forwarding is restricted to loopback addresses"})
		return
	}
	session.mu.Lock()
	var errReason uint32
	var errMsg string
	var ch *sshChildChannel
	switch {
	case session.closed:
		errReason, errMsg = protocol.SSHReasonConnectFail, "SSH session closed"
	case session.channels[chanID] != nil:
		errReason, errMsg = protocol.SSHReasonProhibited, "duplicate channel id"
	case len(session.channels) >= maxSSHChannelsPerConn:
		errReason, errMsg = protocol.SSHReasonResource, "channel limit reached"
	default:
		ctx, cancel := context.WithCancel(session.ctx)
		ch = &sshChildChannel{id: chanID, ctx: ctx, cancel: cancel, inQueue: procutil.NewWriteQueue[sshInItem](sshChildQueueCap), sendWin: protocol.NewSSHWindow(protocol.SSHChannelWindow)}
		if req.Kind == "session" {
			ch.reqQueue = procutil.NewWriteQueue[protocol.SSHRequestPayload](sshChildRequestCap)
		}
		session.channels[chanID] = ch
	}
	session.mu.Unlock()
	if ch == nil {
		m.sendJSON(session.streamID, protocol.SSHOpOpenErr, chanID, protocol.SSHErrorPayload{Reason: errReason, Message: errMsg})
		return
	}
	if req.Kind == "direct-tcpip" {
		go m.runDirectTCPIP(session, ch, req.Host, req.Port)
		return
	}
	if m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpOpenOK, chanID, nil)) != nil {
		session.channel(chanID, true)
		ch.close()
		return
	}
	go m.runSSHSessionRequests(session, ch)
}

type sshPTYState struct {
	mu   sync.Mutex
	size pty.Winsize
	file *os.File
}

func (s *sshPTYState) closeFile() {
	s.mu.Lock()
	if f := s.file; f != nil {
		s.file = nil
		_ = f.Close()
	}
	s.mu.Unlock()
}

func (m *SSHManager) runSSHSessionRequests(session *sshMuxSession, ch *sshChildChannel) {
	hasPTY, started, termName := false, false, "xterm-256color"
	envVars, ptySt := map[string]string{}, &sshPTYState{size: pty.Winsize{Rows: 30, Cols: 100}}
	setSize := func(cols, rows uint32, live bool) {
		if cols == 0 || cols > 1000 || rows == 0 || rows > 500 {
			return
		}
		ptySt.mu.Lock()
		ptySt.size = pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}
		if live && ptySt.file != nil {
			_ = pty.Setsize(ptySt.file, &ptySt.size)
		}
		ptySt.mu.Unlock()
	}
	startCmd := func(cmd *exec.Cmd, usePTY bool, reqID uint32) {
		started = true
		ptySt.mu.Lock()
		size := ptySt.size
		ptySt.mu.Unlock()
		go m.runSSHSessionCommand(session, ch, cmd, usePTY, termName, size, maps.Clone(envVars), ptySt, reqID)
	}
	for req, ok := ch.reqQueue.Pop(); ok; req, ok = ch.reqQueue.Pop() {
		reply := func(ok bool) {
			if req.ReqID != 0 {
				m.sendJSON(session.streamID, protocol.SSHOpReply, ch.id, protocol.SSHReplyPayload{ReqID: req.ReqID, OK: ok})
			}
		}
		switch req.Type {
		case "pty-req":
			hasPTY = true
			if req.Term != "" && len(req.Term) <= 64 {
				termName = req.Term
			}
			setSize(req.Cols, req.Rows, false)
			reply(true)
		case "window-change":
			setSize(req.Cols, req.Rows, true)
			reply(true)
		case "env":
			allowed := !started && procutil.AllowedClientEnv(req.Name, req.Value)
			if allowed {
				envVars[req.Name] = req.Value
			}
			reply(allowed)
		case "shell":
			if started {
				reply(false)
			} else {
				startCmd(exec.CommandContext(ch.ctx, procutil.DefaultShell(), "-l"), hasPTY, req.ReqID)
			}
		case "exec":
			if started || strings.TrimSpace(req.Command) == "" {
				reply(false)
			} else {
				startCmd(exec.CommandContext(ch.ctx, procutil.DefaultShell(), "-c", req.Command), hasPTY, req.ReqID)
			}
		case "subsystem":
			if sftp := findSFTPServer(); started || req.Name != "sftp" || sftp == "" {
				reply(false)
			} else {
				startCmd(exec.CommandContext(ch.ctx, sftp), false, req.ReqID)
			}
		default:
			reply(false)
		}
	}
}

func (m *SSHManager) runSSHSessionCommand(session *sshMuxSession, ch *sshChildChannel, cmd *exec.Cmd, usePTY bool, termName string, size pty.Winsize, extraEnv map[string]string, ptySt *sshPTYState, reqID uint32) {
	defer func() { session.channel(ch.id, true); ch.close() }()
	reply := func(ok bool) {
		if reqID != 0 {
			m.sendJSON(session.streamID, protocol.SSHOpReply, ch.id, protocol.SSHReplyPayload{ReqID: reqID, OK: ok})
		}
	}
	var waitErr error
	var started bool
	if usePTY {
		f, err := procutil.StartWorkspacePTY(cmd, m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, extraEnv, termName, size)
		if err != nil {
			reply(false)
		} else {
			ptySt.mu.Lock()
			ptySt.file = f
			_ = pty.Setsize(f, &ptySt.size)
			ptySt.mu.Unlock()
			defer ptySt.closeFile()
			reply(true)
			defer context.AfterFunc(ch.ctx, func() { procutil.StopAssignedProcess(cmd); ptySt.closeFile() })()
			readDone := make(chan struct{})
			go func() { defer close(readDone); m.pumpOutputToSSH(session.streamID, ch, protocol.SSHOpData, f) }()
			go m.pumpInputFromSSH(session.streamID, ch, f, nil)
			waitErr, started = cmd.Wait(), true
			select {
			case <-readDone:
			case <-time.After(200 * time.Millisecond):
				ptySt.closeFile()
				<-readDone
			}
		}
	} else {
		if m.assignment.WorkspaceFolder != "" {
			cmd.Dir = m.assignment.WorkspaceFolder
		}
		cmd.Env = procutil.WorkspaceEnvironment(m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, extraEnv, "")
		procutil.PrepareAssignedProcess(cmd)
		stdinPipe, err := cmd.StdinPipe()
		var stdoutPipe, stderrPipe io.ReadCloser
		if err == nil {
			stdoutPipe, err = cmd.StdoutPipe()
		}
		if err == nil {
			stderrPipe, err = cmd.StderrPipe()
		}
		if err == nil {
			err = cmd.Start()
		}
		if err != nil {
			if stdinPipe != nil {
				_ = stdinPipe.Close()
			}
			reply(false)
		} else {
			reply(true)
			defer context.AfterFunc(ch.ctx, func() { procutil.StopAssignedProcess(cmd) })()
			go func() { defer stdinPipe.Close(); m.pumpInputFromSSH(session.streamID, ch, stdinPipe, func() { _ = stdinPipe.Close() }) }()
			var ioWG sync.WaitGroup
			ioWG.Go(func() { m.pumpOutputToSSH(session.streamID, ch, protocol.SSHOpData, stdoutPipe) })
			ioWG.Go(func() { m.pumpOutputToSSH(session.streamID, ch, protocol.SSHOpStderr, stderrPipe) })
			ioWG.Wait()
			waitErr, started = cmd.Wait(), true
		}
	}
	if started {
		var code uint32
		if waitErr != nil {
			code = 1
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) && exitErr.ExitCode() >= 0 {
				code = uint32(exitErr.ExitCode())
			}
		}
		_ = m.sendFrame(session.streamID, protocol.EncodeSSHUint32(protocol.SSHOpExit, ch.id, code))
		_ = m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpEOF, ch.id, nil))
	}
	_ = m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpClose, ch.id, nil))
}

func (m *SSHManager) runDirectTCPIP(session *sshMuxSession, ch *sshChildChannel, host string, port uint16) {
	defer func() { session.channel(ch.id, true); ch.close() }()
	target, err := (&net.Dialer{Timeout: sshDirectDialTimeout}).DialContext(ch.ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(int(port))))
	if err != nil {
		if ch.ctx.Err() == nil {
			m.sendJSON(session.streamID, protocol.SSHOpOpenErr, ch.id, protocol.SSHErrorPayload{Reason: protocol.SSHReasonConnectFail, Message: "loopback connection failed"})
		}
		return
	}
	if ch.ctx.Err() != nil || m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpOpenOK, ch.id, nil)) != nil {
		_ = target.Close()
		return
	}
	defer context.AfterFunc(ch.ctx, func() { _ = target.Close() })()
	var wg sync.WaitGroup
	wg.Go(func() {
		m.pumpInputFromSSH(session.streamID, ch, target, func() {
			if tcp, ok := target.(*net.TCPConn); ok {
				_ = tcp.CloseWrite()
			}
		})
	})
	wg.Go(func() {
		m.pumpOutputToSSH(session.streamID, ch, protocol.SSHOpData, target)
		_ = m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpEOF, ch.id, nil))
	})
	wg.Wait()
	_ = target.Close()
	_ = m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpClose, ch.id, nil))
}

func (m *SSHManager) pumpOutputToSSH(streamID string, ch *sshChildChannel, op byte, r io.Reader) {
	_ = protocol.PumpSSHOutput(ch.sendWin, r, func(chunk []byte) error {
		return m.sendFrame(streamID, protocol.EncodeSSHFrame(op, ch.id, chunk))
	})
}

func (m *SSHManager) pumpInputFromSSH(streamID string, ch *sshChildChannel, w io.Writer, onEOF func()) {
	consumed := 0
	for item, ok := ch.inQueue.Pop(); ok; item, ok = ch.inQueue.Pop() {
		if item.eof {
			if onEOF != nil {
				onEOF()
			}
			return
		}
		if _, err := w.Write(item.data); err != nil {
			return
		}
		if consumed += protocol.SSHDataCharge(len(item.data)); consumed >= protocol.SSHWindowRefillAt {
			if m.sendFrame(streamID, protocol.EncodeSSHUint32(protocol.SSHOpWindow, ch.id, uint32(consumed))) != nil {
				return
			}
			consumed = 0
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
