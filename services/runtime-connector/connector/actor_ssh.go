package connector

import (
	"compress/flate"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func findSFTPServer() string {
	for _, p := range []string{"/usr/lib/openssh/sftp-server", "/usr/libexec/sftp-server", "/usr/lib/ssh/sftp-server"} {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	p, _ := exec.LookPath("sftp-server")
	return p
}

func (s *actorServer) serveSSHExec(w http.ResponseWriter, r *http.Request) {
	if !s.assignment.Interactive {
		http.Error(w, "ssh unavailable", http.StatusForbidden)
		return
	}
	select {
	case s.sshExecSem <- struct{}{}:
		defer func() { <-s.sshExecSem }()
	default:
		http.Error(w, "ssh session limit reached", http.StatusTooManyRequests)
		return
	}
	conn, err := protocol.WSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	s.publishTerminalState(1)
	defer s.publishTerminalState(-1)
	conn.SetReadLimit(actorMaxSSHMessage)
	_ = conn.SetCompressionLevel(flate.BestSpeed)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	mt, raw, err := conn.ReadMessage()
	if err != nil || mt != websocket.TextMessage {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	var open protocol.SSHExecOpen
	if json.Unmarshal(raw, &open) != nil {
		return
	}

	sessionCtx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	cmdFn := procutil.OwnedCommand
	if open.PTY && open.Subsystem == "" {
		cmdFn = procutil.PTYCommand
	}
	var cmd *exec.Cmd
	switch {
	case open.Subsystem == "sftp":
		bin := findSFTPServer()
		if bin == "" {
			return
		}
		cmd = cmdFn(sessionCtx, bin)
	case open.Command != "":
		cmd = cmdFn(sessionCtx, procutil.DefaultShell(), "-lc", open.Command)
	default:
		cmd = cmdFn(sessionCtx, procutil.DefaultShell(), "-l")
	}
	safeEnv := map[string]string{}
	for k, v := range open.Env {
		if procutil.AllowedClientEnv(k, v) {
			safeEnv[k] = v
		}
	}

	ws := &protocol.SafeWS{Conn: conn, Timeout: actorWSWriteTimeout}
	finish := func(code int) {
		_ = ws.WriteJSON(protocol.SSHExecControl{Type: "exit", Code: code})
		ws.CloseWithCode(websocket.CloseNormalClosure, "")
	}
	readWS := func(onCtrl func(protocol.SSHExecControl), onBin func([]byte) bool, onDone func()) {
		if onDone != nil {
			defer onDone()
		}
		for {
			mt, data, rErr := conn.ReadMessage()
			if rErr != nil {
				cancel()
				return
			}
			if mt == websocket.TextMessage {
				var ctrl protocol.SSHExecControl
				if json.Unmarshal(data, &ctrl) == nil {
					onCtrl(ctrl)
				}
			} else if mt == websocket.BinaryMessage && !onBin(data) {
				return
			}
		}
	}

	if open.PTY && open.Subsystem == "" {
		cols, rows, term := open.Cols, open.Rows, open.Term
		if cols < 2 {
			cols = 100
		}
		if rows < 1 {
			rows = 30
		}
		if term == "" || len(term) > 64 || strings.ContainsAny(term, "\r\n\x00=") {
			term = "xterm-256color"
		}
		ptyFile, err := procutil.StartWorkspacePTY(cmd, s.assignment.WorkspaceFolder, s.assignment.RuntimeEnvironment, safeEnv, term, pty.Winsize{Rows: rows, Cols: cols})
		if err != nil {
			finish(1)
			return
		}
		defer ptyFile.Close()
		doneRead := make(chan struct{})
		go func() { defer close(doneRead); protocol.CopyStreamToWS(ptyFile, ws, nil) }()
		go readWS(
			func(c protocol.SSHExecControl) {
				if c.Type == "resize" && c.Cols >= 2 && c.Rows >= 1 {
					_ = pty.Setsize(ptyFile, &pty.Winsize{Cols: c.Cols, Rows: c.Rows})
				}
			},
			func(d []byte) bool { _, err := ptyFile.Write(d); return err == nil },
			nil,
		)
		waitErr := cmd.Wait()
		select {
		case <-doneRead:
		case <-time.After(100 * time.Millisecond):
			_ = ptyFile.Close()
			<-doneRead
		}
		finish(exitStatusCode(waitErr))
		return
	}

	cmd.Dir = s.assignment.WorkspaceFolder
	cmd.Env = procutil.WorkspaceEnvironment(s.assignment.WorkspaceFolder, s.assignment.RuntimeEnvironment, safeEnv, "")
	procutil.PrepareAssignedProcess(cmd)
	stdin, errIn := cmd.StdinPipe()
	stdout, errOut := cmd.StdoutPipe()
	stderr, errErr := cmd.StderrPipe()
	if errIn != nil || errOut != nil || errErr != nil || cmd.Start() != nil {
		finish(1)
		return
	}
	var wg sync.WaitGroup
	wg.Go(func() { protocol.CopyStreamToWS(stdout, ws, nil) })
	wg.Go(func() {
		buf := make([]byte, 16<<10)
		for {
			n, rErr := stderr.Read(buf)
			if n > 0 {
				_ = ws.WriteJSON(protocol.SSHExecControl{Type: "stderr", Data: base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if rErr != nil {
				return
			}
		}
	})
	closeStdin := sync.OnceFunc(func() { _ = stdin.Close() })
	go readWS(
		func(c protocol.SSHExecControl) {
			if c.Type == "eof" {
				closeStdin()
			}
		},
		func(d []byte) bool {
			if _, err := stdin.Write(d); err != nil {
				closeStdin()
			}
			return true
		},
		closeStdin,
	)
	wg.Wait()
	finish(exitStatusCode(cmd.Wait()))
}

func exitStatusCode(err error) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok {
			if ws.Signaled() {
				return 128 + int(ws.Signal())
			}
			return max(0, ws.ExitStatus())
		}
		if code := exitErr.ExitCode(); code >= 0 {
			return code
		}
	}
	return 1
}

func (s *actorServer) serveSSHTCP(w http.ResponseWriter, r *http.Request) {
	if !s.assignment.Interactive {
		http.Error(w, "ssh unavailable", http.StatusForbidden)
		return
	}
	host := r.URL.Query().Get("host")
	port, err := strconv.Atoi(r.URL.Query().Get("port"))
	if !protocol.IsLoopbackHost(host) || err != nil || port < 1 || port > 65535 {
		http.Error(w, "only loopback forwarding is allowed", http.StatusForbidden)
		return
	}
	select {
	case s.sshTCPSem <- struct{}{}:
		defer func() { <-s.sshTCPSem }()
	default:
		http.Error(w, "ssh forwarding limit reached", http.StatusTooManyRequests)
		return
	}
	if host == "localhost" {
		host = "127.0.0.1"
	}
	tcpConn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(r.Context(), "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		http.Error(w, "loopback target unavailable", http.StatusBadGateway)
		return
	}
	defer tcpConn.Close()
	wsConn, err := protocol.WSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer wsConn.Close()
	stop := context.AfterFunc(s.ctx, func() { _ = wsConn.Close(); _ = tcpConn.Close() })
	defer stop()
	s.publishTerminalState(1)
	defer s.publishTerminalState(-1)
	wsConn.SetReadLimit(actorMaxSSHMessage)
	_ = wsConn.SetCompressionLevel(flate.BestSpeed)
	closeWrite := func() {
		if tc, ok := tcpConn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}
	protocol.BridgeStreamWS(tcpConn, closeWrite, &protocol.SafeWS{Conn: wsConn, Timeout: actorWSWriteTimeout})
}
