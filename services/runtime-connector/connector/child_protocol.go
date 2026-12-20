package connector

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/creack/pty"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func runDecodedOperation[T any](raw string, fn func(T) (protocol.CommandView, error)) (protocol.CommandView, error) {
	var in T
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return protocol.CommandView{}, err
	}
	return fn(in)
}

func (rt *childRuntime) handleOperation(msg protocol.Message) {
	resp := protocol.Message{
		Type: "operation-response", OperationID: msg.OperationID,
		Action: msg.Action, Process: msg.Process, TerminalID: msg.TerminalID,
	}
	_, _, mgrs := rt.snapshot()
	dev := mgrs.processes != nil && mgrs.processes.Development()
	switch {
	case msg.OperationID == "":
		resp.Error = "operation identity is required"
	case strings.HasPrefix(msg.Action, "process-"):
		if mgrs.processes == nil {
			resp.Error = "process manager is unavailable"
		} else {
			resp.Error = protocol.ErrorText(mgrs.processes.Action(msg.Process, msg.Action))
		}
	case msg.Action == "terminal-close":
		if mgrs.terminals == nil {
			resp.Error = "terminal is unavailable"
		} else {
			resp.Error = protocol.ErrorText(mgrs.terminals.Close(msg.TerminalID))
		}
	case strings.HasPrefix(msg.Action, "command-") && dev && mgrs.commands != nil:
		var view protocol.CommandView
		var err error
		switch msg.Action {
		case "command-start":
			view, err = runDecodedOperation(msg.Data, mgrs.commands.Start)
		case "command-read":
			view, err = runDecodedOperation(msg.Data, mgrs.commands.Read)
		case "command-cancel":
			view, err = runDecodedOperation(msg.Data, func(in protocol.CommandRead) (protocol.CommandView, error) { return mgrs.commands.Cancel(in.ID) })
		default:
			err = errors.New("unsupported command operation")
		}
		if err == nil {
			var data []byte
			data, err = json.Marshal(view)
			resp.Data = string(data)
		}
		resp.Error = protocol.ErrorText(err)
	default:
		resp.Error = "unsupported child operation"
	}
	_ = rt.send(resp)
}

func appProxyHost(ch protocol.Channel, headers map[string]string) (string, error) {
	if ch.Kind != "app" {
		return "", nil
	}
	host, proto := headers["x-forwarded-host"], headers["x-forwarded-proto"]
	if host == "" && proto == "" {
		return "", nil
	}
	if proto != "http" && proto != "https" {
		return "", errors.New("invalid App proxy authority")
	}
	val, err := url.Parse(proto + "://" + host)
	if err != nil || val.Hostname() == "" || val.Host != host || val.User != nil ||
		val.Path != "" || val.RawQuery != "" || val.ForceQuery || val.Fragment != "" {
		return "", errors.New("invalid App proxy authority")
	}
	return host, nil
}

func applyAppRequestHeaders(ch protocol.Channel, msg protocol.Message, headers http.Header) (string, error) {
	host, err := appProxyHost(ch, msg.Headers)
	if err != nil {
		return "", err
	}
	if cookie := msg.Headers["cookie"]; cookie != "" {
		headers.Set("Cookie", cookie)
	}
	if msg.AppAuthorization != "" {
		headers.Set("Authorization", msg.AppAuthorization)
	}
	return host, nil
}

// Only the declared Agent loopback channel receives the assignment's generation capability.
func authorizeAgentRequest(req *http.Request, ch protocol.Channel, a protocol.Assignment) {
	if ch.Kind != "agent" {
		return
	}
	for _, proc := range a.Processes {
		if proc.Name == ch.Name {
			if pw := proc.Env["OPENCODE_PASSWORD"]; pw != "" {
				req.SetBasicAuth("opencode", pw)
			}
			return
		}
	}
}

func channelURL(ch protocol.Channel, p string, ws bool) (string, error) {
	if ch.Kind == "ide" || protocol.ValidateTarget(ch.Target) != nil {
		return "", errors.New("channel has no HTTP endpoint")
	}
	if p == "" || !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") {
		return "", errors.New("invalid channel path")
	}
	ref, err := url.Parse(p)
	if err != nil || ref.IsAbs() || ref.Host != "" {
		return "", errors.New("invalid channel path")
	}
	base, _ := url.Parse(ch.Target)
	base.Path, base.RawPath, base.RawQuery = ref.Path, ref.RawPath, ref.RawQuery
	if ws {
		base.Scheme = "ws"
	}
	return base.String(), nil
}

func copyRequestHeaders(dst http.Header, src map[string]string) {
	for k, v := range src {
		if allowedRequestHeader(k) {
			dst.Set(k, v)
		}
	}
}

func (rt *childRuntime) sendBinary(op, flags byte, id string, payload []byte) error {
	_, ctrl, _ := rt.snapshot()
	if ctrl == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return ctrl.WriteBinary(op, flags, id, payload)
}

func allowedRequestHeader(name string) bool {
	switch strings.ToLower(name) {
	case "authorization", "cookie", "connection", "host", "proxy-authorization", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "upgrade":
		return false
	default:
		return true
	}
}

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

func (m *SSHManager) openSSHChannel(session *sshMuxSession, chanID uint32, req protocol.SSHOpenPayload) {
	if req.Kind != "session" && req.Kind != "direct-tcpip" {
		m.sendOpenErr(session.streamID, chanID, protocol.SSHReasonUnknownType, "unsupported channel type")
		return
	}
	if req.Kind == "direct-tcpip" && !protocol.SSHLoopbackTarget(req.Host, uint32(req.Port)) {
		m.sendOpenErr(session.streamID, chanID, protocol.SSHReasonProhibited, "port forwarding is restricted to loopback addresses")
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
		ch = &sshChildChannel{
			id: chanID, ctx: ctx, cancel: cancel,
			inQueue: procutil.NewWriteQueue[sshInItem](sshChildQueueCap),
			sendWin: protocol.NewSSHWindow(protocol.SSHChannelWindow),
		}
		if req.Kind == "session" {
			ch.reqQueue = procutil.NewWriteQueue[protocol.SSHRequestPayload](sshChildRequestCap)
		}
		session.channels[chanID] = ch
	}
	session.mu.Unlock()
	if ch == nil {
		m.sendOpenErr(session.streamID, chanID, errReason, errMsg)
		return
	}
	if req.Kind == "direct-tcpip" {
		go m.runDirectTCPIP(session, ch, req.Host, req.Port)
		return
	}
	if m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpOpenOK, chanID, nil)) != nil {
		session.removeChannel(chanID)
		ch.close()
		return
	}
	go m.runSSHSessionRequests(session, ch)
}

type sshSessionState struct {
	hasPTY, started bool
	termName        string
	ptySize         pty.Winsize
	envVars         map[string]string
	ptyFile         *os.File
	ptyLock         sync.Mutex
}

func (s *sshSessionState) setPtyFile(f *os.File) {
	s.ptyLock.Lock()
	s.ptyFile = f
	if f != nil {
		_ = pty.Setsize(f, &s.ptySize)
	}
	s.ptyLock.Unlock()
}

func (s *sshSessionState) closePtyFile() {
	s.ptyLock.Lock()
	f := s.ptyFile
	s.ptyFile = nil
	if f != nil {
		_ = f.Close()
	}
	s.ptyLock.Unlock()
}

func (s *sshSessionState) updatePtySize(cols, rows uint32, applyLive bool) {
	if cols == 0 || cols > 1000 || rows == 0 || rows > 500 {
		return
	}
	s.ptyLock.Lock()
	s.ptySize = pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}
	if applyLive && s.ptyFile != nil {
		_ = pty.Setsize(s.ptyFile, &s.ptySize)
	}
	s.ptyLock.Unlock()
}

func (m *SSHManager) runSSHSessionRequests(session *sshMuxSession, ch *sshChildChannel) {
	state := &sshSessionState{termName: "xterm-256color", ptySize: pty.Winsize{Rows: 30, Cols: 100}, envVars: map[string]string{}}
	startCmd := func(cmd *exec.Cmd, usePTY bool, reqID uint32) {
		state.started = true
		state.ptyLock.Lock()
		size := state.ptySize
		state.ptyLock.Unlock()
		go m.runSSHSessionCommand(session, ch, cmd, usePTY, state.termName, size, maps.Clone(state.envVars), state, reqID)
	}
	for {
		req, ok := ch.reqQueue.Pop()
		if !ok {
			return
		}
		reply := func(ok bool) { m.sendReply(session.streamID, ch.id, req.ReqID, ok) }
		switch req.Type {
		case "pty-req":
			state.hasPTY = true
			if req.Term != "" && len(req.Term) <= 64 {
				state.termName = req.Term
			}
			state.updatePtySize(req.Cols, req.Rows, false)
			reply(true)
		case "window-change":
			state.updatePtySize(req.Cols, req.Rows, true)
			reply(true)
		case "env":
			allowed := !state.started && procutil.AllowedClientEnv(req.Name, req.Value)
			if allowed {
				state.envVars[req.Name] = req.Value
			}
			reply(allowed)
		case "shell":
			if state.started {
				reply(false)
			} else {
				startCmd(exec.CommandContext(ch.ctx, procutil.DefaultShell(), "-l"), state.hasPTY, req.ReqID)
			}
		case "exec":
			if state.started || strings.TrimSpace(req.Command) == "" {
				reply(false)
			} else {
				startCmd(exec.CommandContext(ch.ctx, procutil.DefaultShell(), "-c", req.Command), state.hasPTY, req.ReqID)
			}
		case "subsystem":
			if sftp := findSFTPServer(); state.started || req.Name != "sftp" || sftp == "" {
				reply(false)
			} else {
				startCmd(exec.CommandContext(ch.ctx, sftp), false, req.ReqID)
			}
		default:
			reply(false)
		}
	}
}

func (m *SSHManager) runSSHSessionCommand(session *sshMuxSession, ch *sshChildChannel, cmd *exec.Cmd, usePTY bool, termName string, size pty.Winsize, extraEnv map[string]string, state *sshSessionState, reqID uint32) {
	defer func() { session.removeChannel(ch.id); ch.close() }()
	var waitErr error
	var started bool
	if usePTY {
		if f, err := procutil.StartWorkspacePTY(cmd, m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, extraEnv, termName, size); err != nil {
			m.sendReply(session.streamID, ch.id, reqID, false)
		} else {
			waitErr, started = m.runSSHPTYCommand(session.streamID, ch, cmd, f, state, reqID)
		}
	} else {
		if m.assignment.WorkspaceFolder != "" {
			cmd.Dir = m.assignment.WorkspaceFolder
		}
		cmd.Env = procutil.WorkspaceEnvironment(m.assignment.WorkspaceFolder, m.assignment.RuntimeEnvironment, extraEnv, "")
		waitErr, started = m.runSSHPipeCommand(session.streamID, ch, cmd, reqID)
	}
	if started {
		_ = m.sendFrame(session.streamID, protocol.EncodeSSHUint32(protocol.SSHOpExit, ch.id, exitCodeFromError(waitErr)))
		_ = m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpEOF, ch.id, nil))
	}
	_ = m.sendFrame(session.streamID, protocol.EncodeSSHFrame(protocol.SSHOpClose, ch.id, nil))
}

func (m *SSHManager) runSSHPTYCommand(streamID string, ch *sshChildChannel, cmd *exec.Cmd, f *os.File, state *sshSessionState, reqID uint32) (error, bool) {
	state.setPtyFile(f)
	defer state.closePtyFile()
	m.sendReply(streamID, ch.id, reqID, true)
	defer context.AfterFunc(ch.ctx, func() { procutil.StopAssignedProcess(cmd); state.closePtyFile() })()
	readDone := make(chan struct{})
	go func() { defer close(readDone); m.pumpOutputToSSH(streamID, ch, protocol.SSHOpData, f) }()
	go m.pumpInputFromSSH(streamID, ch, f, nil)
	waitErr := cmd.Wait()
	select {
	case <-readDone:
	case <-time.After(200 * time.Millisecond):
		state.closePtyFile()
		<-readDone
	}
	return waitErr, true
}

func (m *SSHManager) runSSHPipeCommand(streamID string, ch *sshChildChannel, cmd *exec.Cmd, reqID uint32) (error, bool) {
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
		m.sendReply(streamID, ch.id, reqID, false)
		return err, false
	}
	m.sendReply(streamID, ch.id, reqID, true)
	defer context.AfterFunc(ch.ctx, func() { procutil.StopAssignedProcess(cmd) })()
	go func() {
		defer stdinPipe.Close()
		m.pumpInputFromSSH(streamID, ch, stdinPipe, func() { _ = stdinPipe.Close() })
	}()
	var ioWG sync.WaitGroup
	ioWG.Go(func() { m.pumpOutputToSSH(streamID, ch, protocol.SSHOpData, stdoutPipe) })
	ioWG.Go(func() { m.pumpOutputToSSH(streamID, ch, protocol.SSHOpStderr, stderrPipe) })
	ioWG.Wait()
	return cmd.Wait(), true
}

func (m *SSHManager) runDirectTCPIP(session *sshMuxSession, ch *sshChildChannel, host string, port uint16) {
	defer func() { session.removeChannel(ch.id); ch.close() }()
	target, err := (&net.Dialer{Timeout: sshDirectDialTimeout}).DialContext(ch.ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(int(port))))
	if err != nil {
		if ch.ctx.Err() == nil {
			m.sendOpenErr(session.streamID, ch.id, protocol.SSHReasonConnectFail, "loopback connection failed")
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
	for {
		item, ok := ch.inQueue.Pop()
		if !ok {
			return
		}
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
