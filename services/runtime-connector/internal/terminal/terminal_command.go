package terminal

import (
	"errors"
	"time"

	"github.com/creack/pty"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// MCP observes the same retained PTY without taking over its browser attachment.
func (manager *Manager) OpenCommand(input protocol.CommandRequest) (protocol.CommandView, error) {
	if !procutil.CommandIDPattern.MatchString(input.ID) || (input.Digest != "" && len(input.Digest) != 64) {
		return protocol.CommandView{}, errors.New("invalid terminal command identity")
	}
	manager.mutex.Lock()
	var session *terminalSession
	created := false
	for {
		if previous, exists := manager.completed[input.ID]; exists {
			manager.mutex.Unlock()
			if previous.Digest != input.Digest {
				return protocol.CommandView{}, errors.New("terminal identity already belongs to another operation")
			}
			return terminalCompletedPage(previous, 0), nil
		}
		if existing := manager.sessions[input.ID]; existing != nil {
			if !existing.managed || existing.digest != input.Digest {
				manager.mutex.Unlock()
				return protocol.CommandView{}, errors.New("terminal identity already belongs to another operation")
			}
			session = existing
			break
		}
		if wait := manager.starting[input.ID]; wait != nil {
			manager.mutex.Unlock()
			select {
			case <-wait:
			case <-manager.ctx.Done():
				return protocol.CommandView{}, errors.New("terminal execution is unavailable")
			}
			manager.mutex.Lock()
			continue
		}
		if len(manager.sessions)+len(manager.starting) >= maxTerminalSessions || manager.ctx.Err() != nil {
			manager.mutex.Unlock()
			return protocol.CommandView{}, errors.New("terminal execution is unavailable")
		}
		var err error
		session, err = manager.startSession(input.ID, true, input.Digest)
		if err != nil {
			manager.mutex.Unlock()
			return protocol.CommandView{}, err
		}
		created = true
		break
	}
	view := manager.commandSnapshot(session, 0)
	manager.mutex.Unlock()
	if created {
		go manager.read(session)
		manager.Publish()
	}
	return view, nil
}

func (manager *Manager) commandSnapshot(session *terminalSession, cursor uint64) protocol.CommandView {
	start := session.outputSize - uint64(len(session.output))
	lost := cursor < start
	if cursor < start {
		cursor = start
	}
	if cursor > session.outputSize {
		cursor = session.outputSize
	}
	end := min(session.outputSize, cursor+16384)
	return protocol.CommandView{ID: session.id, Digest: session.digest, State: "running", PID: session.command.Process.Pid,
		StartedAt: session.startedAt, Stdout: append([]byte(nil), session.output[cursor-start:end-start]...),
		StdoutFrom: cursor, StdoutNext: end, OutputLost: lost}
}

func (manager *Manager) ReadCommand(input protocol.CommandRead) (protocol.CommandView, error) {
	manager.mutex.Lock()
	defer manager.mutex.Unlock()
	session := manager.sessions[input.ID]
	if session == nil {
		if previous, exists := manager.completed[input.ID]; exists {
			return terminalCompletedPage(previous, input.Stdout), nil
		}
	}
	if session == nil || !session.managed {
		return protocol.CommandView{}, errors.New("terminal outcome is unavailable in this runtime")
	}
	return manager.commandSnapshot(session, input.Stdout), nil
}

func terminalCompletedPage(view protocol.CommandView, cursor uint64) protocol.CommandView {
	start := view.StdoutFrom
	view.OutputLost = cursor < start
	if cursor < start {
		cursor = start
	}
	if cursor > view.StdoutNext {
		cursor = view.StdoutNext
	}
	end := min(view.StdoutNext, cursor+16384)
	view.Stdout = append([]byte(nil), view.Stdout[cursor-start:end-start]...)
	view.StdoutFrom, view.StdoutNext = cursor, end
	return view
}

func (manager *Manager) InputCommand(input CommandInput, resize bool) (protocol.CommandView, error) {
	if len(input.Input) > 8192 {
		return protocol.CommandView{}, errors.New("terminal input is too large")
	}
	manager.mutex.Lock()
	session := manager.sessions[input.ID]
	manager.mutex.Unlock()
	if session == nil || !session.managed {
		return protocol.CommandView{}, errors.New("terminal is unavailable")
	}
	var err error
	if resize {
		if input.Columns < 2 || input.Columns > 500 || input.Rows < 1 || input.Rows > 500 {
			return protocol.CommandView{}, errors.New("invalid terminal size")
		}
		err = pty.Setsize(session.file, &pty.Winsize{Cols: input.Columns, Rows: input.Rows})
	} else {
		_, err = session.file.Write(input.Input)
	}
	if err != nil {
		return protocol.CommandView{}, err
	}
	return manager.ReadCommand(protocol.CommandRead{ID: input.ID})
}

func (manager *Manager) CloseCommand(input protocol.CommandRead) (protocol.CommandView, error) {
	view, err := manager.ReadCommand(input)
	if err != nil {
		return protocol.CommandView{}, err
	}
	if view.State != "running" {
		return view, nil
	}
	if err := manager.Close(input.ID); err != nil {
		return protocol.CommandView{}, err
	}
	view.State = "cancelled"
	view.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return view, nil
}
