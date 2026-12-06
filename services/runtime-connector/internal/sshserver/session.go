package sshserver

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"

	"github.com/creack/pty"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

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

func newSessionState() *sessionState {
	return &sessionState{
		termName: "xterm-256color",
		ptySize:  pty.Winsize{Rows: 30, Cols: 100},
		envVars:  make(map[string]string),
	}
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

func (state *sessionState) reply(request *ssh.Request, ok bool) {
	if request.WantReply {
		_ = request.Reply(ok, nil)
	}
}

func (state *sessionState) applyPtyRequest(request *ssh.Request) {
	var req ptyRequest
	if err := ssh.Unmarshal(request.Payload, &req); err != nil {
		state.reply(request, false)
		return
	}
	state.hasPTY = true
	if req.Term != "" && len(req.Term) <= 64 {
		state.termName = req.Term
	}
	if req.Cols > 0 && req.Cols <= 1000 && req.Rows > 0 && req.Rows <= 500 {
		state.ptyLock.Lock()
		state.ptySize = pty.Winsize{Cols: uint16(req.Cols), Rows: uint16(req.Rows)}
		state.ptyLock.Unlock()
	}
	state.reply(request, true)
}

func (state *sessionState) applyWindowChange(request *ssh.Request) {
	var req windowChangeRequest
	if err := ssh.Unmarshal(request.Payload, &req); err == nil &&
		req.Cols > 0 && req.Cols <= 1000 && req.Rows > 0 && req.Rows <= 500 {
		state.ptyLock.Lock()
		state.ptySize = pty.Winsize{Cols: uint16(req.Cols), Rows: uint16(req.Rows)}
		if state.ptyFile != nil {
			_ = pty.Setsize(state.ptyFile, &state.ptySize)
		}
		state.ptyLock.Unlock()
	}
	state.reply(request, true)
}

func (state *sessionState) applyEnvRequest(request *ssh.Request) {
	var req envRequest
	if !state.started && ssh.Unmarshal(request.Payload, &req) == nil && allowedClientEnv(req.Name, req.Value) {
		state.envVars[req.Name] = req.Value
		state.reply(request, true)
		return
	}
	state.reply(request, false)
}

func (manager *Manager) handleSessionChannel(ctx context.Context, channel ssh.Channel, requests <-chan *ssh.Request) {
	defer func() { _ = channel.Close() }()

	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	state := newSessionState()

	startCommand := func(cmd *exec.Cmd, usePTY bool, request *ssh.Request) {
		state.started = true
		state.cmdDone = make(chan struct{})
		envCopy := make(map[string]string, len(state.envVars))
		for k, v := range state.envVars {
			envCopy[k] = v
		}
		state.ptyLock.Lock()
		initialSize := state.ptySize
		state.ptyLock.Unlock()
		go func() {
			defer close(state.cmdDone)
			_ = manager.runSessionCommand(sessionCtx, channel, cmd, usePTY, state.termName, initialSize, envCopy, state, request)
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
			manager.dispatchSessionRequest(sessionCtx, state, request, startCommand)
		}
	}
}

func (manager *Manager) dispatchSessionRequest(
	sessionCtx context.Context,
	state *sessionState,
	request *ssh.Request,
	startCommand func(cmd *exec.Cmd, usePTY bool, request *ssh.Request),
) {
	switch request.Type {
	case "pty-req":
		state.applyPtyRequest(request)
	case "window-change":
		state.applyWindowChange(request)
	case "env":
		state.applyEnvRequest(request)
	case "shell":
		if state.started {
			state.reply(request, false)
			return
		}
		cmd := exec.CommandContext(sessionCtx, defaultShell(), "-l")
		startCommand(cmd, state.hasPTY, request)
	case "exec":
		var req execRequest
		if state.started || ssh.Unmarshal(request.Payload, &req) != nil || strings.TrimSpace(req.Command) == "" {
			state.reply(request, false)
			return
		}
		cmd := exec.CommandContext(sessionCtx, defaultShell(), "-c", req.Command)
		startCommand(cmd, state.hasPTY, request)
	case "subsystem":
		var req subsystemRequest
		sftpPath := findSFTPServer()
		if state.started || ssh.Unmarshal(request.Payload, &req) != nil || req.Name != "sftp" || sftpPath == "" {
			state.reply(request, false)
			return
		}
		cmd := exec.CommandContext(sessionCtx, sftpPath)
		startCommand(cmd, false, request)
	default:
		state.reply(request, false)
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
		return manager.runPTYCommand(ctx, channel, cmd, size, state, request)
	}
	return manager.runPipeCommand(ctx, channel, cmd, state, request)
}

func (manager *Manager) runPTYCommand(
	ctx context.Context,
	channel ssh.Channel,
	cmd *exec.Cmd,
	size pty.Winsize,
	state *sessionState,
	request *ssh.Request,
) error {
	var file *os.File
	err := manager.assignment.StartNativeWriter(func() error {
		var startErr error
		file, startErr = pty.StartWithSize(cmd, &size)
		return startErr
	})
	if err != nil {
		state.reply(request, false)
		return err
	}
	state.setPtyFile(file)
	defer state.closePtyFile()
	state.reply(request, true)

	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			state.closePtyFile()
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
	state.closePtyFile()
	copyWG.Wait()
	sendExitStatus(channel, exitCodeFromError(waitErr))
	return nil
}

func (manager *Manager) runPipeCommand(
	ctx context.Context,
	channel ssh.Channel,
	cmd *exec.Cmd,
	state *sessionState,
	request *ssh.Request,
) error {
	procutil.PrepareAssignedProcess(cmd)
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		state.reply(request, false)
		return err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdinPipe.Close()
		state.reply(request, false)
		return err
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		state.reply(request, false)
		return err
	}
	if err = manager.assignment.StartNativeWriter(cmd.Start); err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		_ = stderrPipe.Close()
		state.reply(request, false)
		return err
	}
	state.reply(request, true)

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
