package sshserver

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"maps"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"

	"github.com/creack/pty"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

type sessionState struct {
	hasPTY   bool
	termName string
	ptySize  pty.Winsize
	envVars  map[string]string
	ptyFile  *os.File
	ptyLock  sync.Mutex
	started  bool
	cmdDone  chan struct{}
}

func (state *sessionState) setPtyFile(file *os.File) {
	state.ptyLock.Lock()
	state.ptyFile = file
	if file != nil {
		_ = pty.Setsize(file, &state.ptySize)
	}
	state.ptyLock.Unlock()
}

func (state *sessionState) closePtyFile() {
	state.ptyLock.Lock()
	file := state.ptyFile
	state.ptyFile = nil
	if file != nil {
		_ = file.Close()
	}
	state.ptyLock.Unlock()
}

func (state *sessionState) updatePtySize(cols, rows uint32, applyLive bool) {
	if cols == 0 || cols > 1000 || rows == 0 || rows > 500 {
		return
	}
	state.ptyLock.Lock()
	state.ptySize = pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}
	if applyLive && state.ptyFile != nil {
		_ = pty.Setsize(state.ptyFile, &state.ptySize)
	}
	state.ptyLock.Unlock()
}

func (manager *Manager) handleSessionChannel(ctx context.Context, channel ssh.Channel, requests <-chan *ssh.Request) {
	defer func() { _ = channel.Close() }()
	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	state := &sessionState{
		termName: "xterm-256color",
		ptySize:  pty.Winsize{Rows: 30, Cols: 100},
		envVars:  make(map[string]string),
	}

	startCommand := func(cmd *exec.Cmd, usePTY bool, request *ssh.Request) {
		state.started = true
		state.cmdDone = make(chan struct{})
		envCopy := maps.Clone(state.envVars)
		state.ptyLock.Lock()
		initialSize := state.ptySize
		state.ptyLock.Unlock()
		go func() {
			defer close(state.cmdDone)
			manager.runSessionCommand(sessionCtx, channel, cmd, usePTY, state.termName, initialSize, envCopy, state, request)
		}()
	}

	for {
		select {
		case <-state.cmdDone:
			return
		case request, ok := <-requests:
			if !ok {
				if state.cmdDone != nil {
					<-state.cmdDone
				}
				return
			}
			dispatchSessionRequest(sessionCtx, state, request, startCommand)
		}
	}
}

func dispatchSessionRequest(
	sessionCtx context.Context,
	state *sessionState,
	request *ssh.Request,
	startCommand func(cmd *exec.Cmd, usePTY bool, request *ssh.Request),
) {
	switch request.Type {
	case "pty-req":
		var req struct {
			Term                      string
			Cols, Rows, Width, Height uint32
			Modes                     string
		}
		if ssh.Unmarshal(request.Payload, &req) != nil {
			replyRequest(request, false)
			return
		}
		state.hasPTY = true
		if req.Term != "" && len(req.Term) <= 64 {
			state.termName = req.Term
		}
		state.updatePtySize(req.Cols, req.Rows, false)
		replyRequest(request, true)
	case "window-change":
		var req struct{ Cols, Rows, Width, Height uint32 }
		if ssh.Unmarshal(request.Payload, &req) == nil {
			state.updatePtySize(req.Cols, req.Rows, true)
		}
		replyRequest(request, true)
	case "env":
		var req struct{ Name, Value string }
		ok := !state.started && ssh.Unmarshal(request.Payload, &req) == nil && allowedClientEnv(req.Name, req.Value)
		if ok {
			state.envVars[req.Name] = req.Value
		}
		replyRequest(request, ok)
	case "shell":
		if state.started {
			replyRequest(request, false)
			return
		}
		startCommand(exec.CommandContext(sessionCtx, procutil.DefaultShell(), "-l"), state.hasPTY, request)
	case "exec":
		var req struct{ Command string }
		if state.started || ssh.Unmarshal(request.Payload, &req) != nil || strings.TrimSpace(req.Command) == "" {
			replyRequest(request, false)
			return
		}
		startCommand(exec.CommandContext(sessionCtx, procutil.DefaultShell(), "-c", req.Command), state.hasPTY, request)
	case "subsystem":
		var req struct{ Name string }
		sftpPath := findSFTPServer()
		if state.started || ssh.Unmarshal(request.Payload, &req) != nil || req.Name != "sftp" || sftpPath == "" {
			replyRequest(request, false)
			return
		}
		startCommand(exec.CommandContext(sessionCtx, sftpPath), false, request)
	default:
		replyRequest(request, false)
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
	state *sessionState,
	request *ssh.Request,
) {
	if manager.assignment.WorkspaceFolder != "" {
		cmd.Dir = manager.assignment.WorkspaceFolder
	}
	env := procutil.AppendWorkspaceToolPath(manager.assignment.WorkspaceFolder, procutil.AssignedEnvironment(os.Environ(), manager.assignment.RuntimeEnvironment))
	if usePTY && termName != "" {
		env = append(env, "TERM="+termName)
	}
	for name, value := range extraEnv {
		env = append(env, name+"="+value)
	}
	cmd.Env = env

	var waitErr error
	var started bool
	if usePTY {
		waitErr, started = runPTYCommand(ctx, channel, cmd, size, state, request)
	} else {
		waitErr, started = runPipeCommand(ctx, channel, cmd, request)
	}
	if started {
		_, _ = channel.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, exitCodeFromError(waitErr)))
	}
}

func runPTYCommand(ctx context.Context, channel ssh.Channel, cmd *exec.Cmd, size pty.Winsize, state *sessionState, request *ssh.Request) (error, bool) {
	file, err := pty.StartWithSize(cmd, &size)
	if err != nil {
		replyRequest(request, false)
		return err, false
	}
	state.setPtyFile(file)
	defer state.closePtyFile()
	replyRequest(request, true)

	stopCancel := context.AfterFunc(ctx, state.closePtyFile)
	defer stopCancel()

	var copyWG sync.WaitGroup
	copyWG.Go(func() { _, _ = io.Copy(channel, file) })
	go func() { _, _ = io.Copy(file, channel) }()

	waitErr := cmd.Wait()
	state.closePtyFile()
	copyWG.Wait()
	return waitErr, true
}

func runPipeCommand(ctx context.Context, channel ssh.Channel, cmd *exec.Cmd, request *ssh.Request) (error, bool) {
	procutil.PrepareAssignedProcess(cmd)
	cmd.Stdout = channel
	cmd.Stderr = channel.Stderr()
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		replyRequest(request, false)
		return err, false
	}
	if err = cmd.Start(); err != nil {
		_ = stdinPipe.Close()
		replyRequest(request, false)
		return err, false
	}
	replyRequest(request, true)

	stopCancel := context.AfterFunc(ctx, func() { procutil.StopAssignedProcess(cmd) })
	defer stopCancel()

	go func() {
		_, _ = io.Copy(stdinPipe, channel)
		_ = stdinPipe.Close()
	}()
	return cmd.Wait(), true
}

var (
	blockedEnvPrefixes = []string{"LD_", "DYLD_", "KABIRO_", "OPENCODE_"}
	blockedEnvNames    = []string{"PATH", "HOME", "SHELL", "USER", "IFS", "ENV", "BASH_ENV"}
)

func allowedClientEnv(name, value string) bool {
	if len(name) == 0 || len(name) > 64 || len(value) > 4096 {
		return false
	}
	for _, r := range name {
		if !((r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_') {
			return false
		}
	}
	upper := strings.ToUpper(name)
	return !slices.Contains(blockedEnvNames, upper) &&
		!slices.ContainsFunc(blockedEnvPrefixes, func(prefix string) bool { return strings.HasPrefix(upper, prefix) })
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
