package connector

import (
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
)

// Single-SSH session WebSocket (PTY shell, non-PTY exec, env, resize, stderr, exit-status, sftp).
type sshExecOpen struct {
	PTY       bool              `json:"pty"`
	Term      string            `json:"term,omitempty"`
	Cols      uint16            `json:"cols,omitempty"`
	Rows      uint16            `json:"rows,omitempty"`
	Command   string            `json:"command,omitempty"`
	Subsystem string            `json:"subsystem,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
}

type sshExecControl struct {
	Type string `json:"type"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
	Code int    `json:"code,omitempty"`
	Data string `json:"data,omitempty"`
}

func filterClientEnv(raw map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range raw {
		if procutil.AllowedClientEnv(k, v) {
			out[k] = v
		}
	}
	return out
}

func findSFTPServer() string {
	for _, p := range []string{"/usr/lib/openssh/sftp-server", "/usr/libexec/sftp-server", "/usr/lib/ssh/sftp-server"} {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	if p, err := exec.LookPath("sftp-server"); err == nil {
		return p
	}
	return ""
}

func (s *actorServer) serveSSHExec(w http.ResponseWriter, r *http.Request) {
	if ch, ok := s.assignment.Channel("ide"); !ok || ch.Kind != "ide" {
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
	conn, err := actorWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	s.notifySSHActivity(1)
	defer s.notifySSHActivity(-1)
	conn.SetReadLimit(actorMaxSSHMessage)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	mt, raw, err := conn.ReadMessage()
	if err != nil || mt != websocket.TextMessage {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	var open sshExecOpen
	if json.Unmarshal(raw, &open) != nil {
		return
	}

	sessionCtx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	var cmd *exec.Cmd
	switch {
	case open.Subsystem == "sftp":
		bin := findSFTPServer()
		if bin == "" {
			return
		}
		cmd = exec.CommandContext(sessionCtx, bin)
	case open.Command != "":
		cmd = exec.CommandContext(sessionCtx, procutil.DefaultShell(), "-lc", open.Command)
	default:
		cmd = exec.CommandContext(sessionCtx, procutil.DefaultShell(), "-l")
	}
	cmd.Cancel = func() error { procutil.StopAssignedProcess(cmd); return nil }
	safeEnv := filterClientEnv(open.Env)

	var writeMu sync.Mutex
	sendText := func(v sshExecControl) {
		b, _ := json.Marshal(v)
		writeMu.Lock()
		_ = conn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
		_ = conn.WriteMessage(websocket.TextMessage, b)
		writeMu.Unlock()
	}
	sendClose := func() {
		writeMu.Lock()
		_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
		_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
		writeMu.Unlock()
	}
	sendBin := func(p []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
		return conn.WriteMessage(websocket.BinaryMessage, p)
	}

	if open.PTY && open.Subsystem == "" {
		cols, rows := open.Cols, open.Rows
		if cols < 2 {
			cols = 100
		}
		if rows < 1 {
			rows = 30
		}
		term := open.Term
		if term == "" || len(term) > 64 || strings.ContainsAny(term, "\r\n\x00=") {
			term = "xterm-256color"
		}
		ptyFile, err := procutil.StartWorkspacePTY(cmd, s.assignment.WorkspaceFolder, s.assignment.RuntimeEnvironment, safeEnv, term, pty.Winsize{Rows: rows, Cols: cols})
		if err != nil {
			sendText(sshExecControl{Type: "exit", Code: 1})
			sendClose()
			return
		}
		defer ptyFile.Close()
		doneRead := make(chan struct{})
		go func() {
			defer close(doneRead)
			buf := make([]byte, 32<<10)
			for {
				n, rErr := ptyFile.Read(buf)
				if n > 0 && sendBin(buf[:n]) != nil {
					break
				}
				if rErr != nil {
					break
				}
			}
		}()
		go func() {
			for {
				mt, data, rErr := conn.ReadMessage()
				if rErr != nil {
					cancel()
					return
				}
				if mt == websocket.TextMessage {
					var ctrl sshExecControl
					if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "resize" && ctrl.Cols >= 2 && ctrl.Rows >= 1 {
						_ = pty.Setsize(ptyFile, &pty.Winsize{Cols: ctrl.Cols, Rows: ctrl.Rows})
					}
				} else if mt == websocket.BinaryMessage {
					if _, wErr := ptyFile.Write(data); wErr != nil {
						return
					}
				}
			}
		}()
		waitErr := cmd.Wait()
		select {
		case <-doneRead:
		case <-time.After(100 * time.Millisecond):
			_ = ptyFile.Close()
			<-doneRead
		}
		_ = ptyFile.Close()
		sendText(sshExecControl{Type: "exit", Code: exitStatusCode(waitErr)})
		sendClose()
		return
	}

	// Non-PTY exec / SFTP.
	cmd.Dir = s.assignment.WorkspaceFolder
	cmd.Env = procutil.WorkspaceEnvironment(s.assignment.WorkspaceFolder, s.assignment.RuntimeEnvironment, safeEnv, "")
	procutil.PrepareAssignedProcess(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	if err = cmd.Start(); err != nil {
		sendText(sshExecControl{Type: "exit", Code: 1})
		sendClose()
		return
	}
	var wg sync.WaitGroup
	wg.Go(func() {
		buf := make([]byte, 32<<10)
		for {
			n, rErr := stdout.Read(buf)
			if n > 0 && sendBin(buf[:n]) != nil {
				break
			}
			if rErr != nil {
				break
			}
		}
	})
	wg.Go(func() {
		buf := make([]byte, 16<<10)
		for {
			n, rErr := stderr.Read(buf)
			if n > 0 {
				sendText(sshExecControl{Type: "stderr", Data: base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if rErr != nil {
				break
			}
		}
	})
	go func() {
		stdinClosed := false
		closeStdin := func() {
			if !stdinClosed {
				stdinClosed = true
				_ = stdin.Close()
			}
		}
		defer closeStdin()
		for {
			mt, data, rErr := conn.ReadMessage()
			if rErr != nil {
				cancel()
				return
			}
			if mt == websocket.TextMessage {
				var ctrl sshExecControl
				if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "eof" {
					closeStdin()
				}
			} else if mt == websocket.BinaryMessage && !stdinClosed {
				if _, wErr := stdin.Write(data); wErr != nil {
					closeStdin()
				}
			}
		}
	}()
	// Per os/exec docs: drain stdout/stderr pipes BEFORE calling cmd.Wait().
	wg.Wait()
	waitErr := cmd.Wait()
	sendText(sshExecControl{Type: "exit", Code: exitStatusCode(waitErr)})
	sendClose()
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
	if ch, ok := s.assignment.Channel("ide"); !ok || ch.Kind != "ide" {
		http.Error(w, "ssh unavailable", http.StatusForbidden)
		return
	}
	host := r.URL.Query().Get("host")
	port, err := strconv.Atoi(r.URL.Query().Get("port"))
	if (host != "127.0.0.1" && host != "localhost" && host != "::1") || err != nil || port < 1 || port > 65535 {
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
	dialHost := host
	if dialHost == "localhost" {
		dialHost = "127.0.0.1"
	}
	tcpConn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(r.Context(), "tcp", net.JoinHostPort(dialHost, strconv.Itoa(port)))
	if err != nil {
		http.Error(w, "loopback target unavailable", http.StatusBadGateway)
		return
	}
	defer tcpConn.Close()
	wsConn, err := actorWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer wsConn.Close()
	s.notifySSHActivity(1)
	defer s.notifySSHActivity(-1)
	wsConn.SetReadLimit(actorMaxSSHMessage)
	var writeMu sync.Mutex
	var wg sync.WaitGroup
	wg.Go(func() {
		buf := make([]byte, 32<<10)
		for {
			n, rErr := tcpConn.Read(buf)
			if n > 0 {
				writeMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
				wErr := wsConn.WriteMessage(websocket.BinaryMessage, buf[:n])
				writeMu.Unlock()
				if wErr != nil {
					break
				}
			}
			if rErr != nil {
				writeMu.Lock()
				_ = wsConn.SetWriteDeadline(time.Now().Add(actorWSWriteTimeout))
				_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"eof"}`))
				writeMu.Unlock()
				break
			}
		}
	})
	for {
		mt, data, rErr := wsConn.ReadMessage()
		if rErr != nil {
			break
		}
		if mt == websocket.TextMessage {
			var ctrl sshExecControl
			if json.Unmarshal(data, &ctrl) == nil && ctrl.Type == "eof" {
				if tc, ok := tcpConn.(*net.TCPConn); ok {
					_ = tc.CloseWrite()
				}
			}
			continue
		}
		if mt == websocket.BinaryMessage && len(data) > 0 {
			if _, wErr := tcpConn.Write(data); wErr != nil {
				break
			}
		}
	}
	_ = tcpConn.Close()
	wg.Wait()
}
