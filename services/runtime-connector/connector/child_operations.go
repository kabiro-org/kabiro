package connector

import (
	"encoding/json"
	"errors"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/terminal"
)

func (runtime *childRuntime) handleOperation(message protocol.Message) {
	response := protocol.Message{
		Type:        "operation-response",
		OperationID: message.OperationID,
		Action:      message.Action,
		Process:     message.Process,
		TerminalID:  message.TerminalID,
	}
	_, _, mgrs := runtime.snapshot()
	dev := mgrs.processes != nil && mgrs.processes.Development()
	switch {
	case message.OperationID == "":
		response.Error = "operation identity is required"
	case strings.HasPrefix(message.Action, "process-"):
		if mgrs.processes == nil {
			response.Error = "process manager is unavailable"
		} else {
			response.Error = protocol.ErrorText(mgrs.processes.Action(message.Process, message.Action))
		}
	case message.Action == "terminal-close":
		if mgrs.terminals == nil {
			response.Error = "terminal is unavailable"
		} else {
			response.Error = protocol.ErrorText(mgrs.terminals.Close(message.TerminalID))
		}
	case strings.HasPrefix(message.Action, "pty-") && dev && mgrs.terminals != nil:
		view, err := runtime.handlePTYOperation(message)
		encodeOperationResult(&response, view, err)
	case strings.HasPrefix(message.Action, "command-") && dev && mgrs.commands != nil:
		view, err := runtime.handleCommandOperation(message)
		encodeOperationResult(&response, view, err)
	default:
		response.Error = "unsupported child operation"
	}
	_ = runtime.send(response)
}

func (runtime *childRuntime) handlePTYOperation(message protocol.Message) (protocol.CommandView, error) {
	_, _, mgrs := runtime.snapshot()
	if mgrs.terminals == nil {
		return protocol.CommandView{}, errors.New("terminal is unavailable")
	}
	switch message.Action {
	case "pty-open":
		return runDecodedOperation(message.Data, mgrs.terminals.OpenCommand)
	case "pty-read":
		return runDecodedOperation(message.Data, mgrs.terminals.ReadCommand)
	case "pty-close":
		return runDecodedOperation(message.Data, mgrs.terminals.CloseCommand)
	case "pty-input", "pty-resize":
		return runDecodedOperation(message.Data, func(in terminal.CommandInput) (protocol.CommandView, error) {
			return mgrs.terminals.InputCommand(in, message.Action == "pty-resize")
		})
	default:
		return protocol.CommandView{}, errors.New("unsupported PTY operation")
	}
}

func (runtime *childRuntime) handleCommandOperation(message protocol.Message) (protocol.CommandView, error) {
	_, _, mgrs := runtime.snapshot()
	if mgrs.commands == nil {
		return protocol.CommandView{}, errors.New("command execution is unavailable")
	}
	switch message.Action {
	case "command-start":
		return runDecodedOperation(message.Data, mgrs.commands.Start)
	case "command-read":
		return runDecodedOperation(message.Data, mgrs.commands.Read)
	case "command-cancel":
		return runDecodedOperation(message.Data, func(in protocol.CommandRead) (protocol.CommandView, error) {
			return mgrs.commands.Cancel(in.ID)
		})
	default:
		return protocol.CommandView{}, errors.New("unsupported command operation")
	}
}

func decodeOperationJSON[T any](raw string) (T, error) {
	var input T
	err := json.Unmarshal([]byte(raw), &input)
	return input, err
}

func runDecodedOperation[T any](raw string, fn func(T) (protocol.CommandView, error)) (protocol.CommandView, error) {
	input, err := decodeOperationJSON[T](raw)
	if err != nil {
		return protocol.CommandView{}, err
	}
	return fn(input)
}

func encodeOperationResult(response *protocol.Message, value any, err error) {
	response.Error = protocol.ErrorText(err)
	if err == nil {
		data, encodeErr := json.Marshal(value)
		response.Error = protocol.ErrorText(encodeErr)
		response.Data = string(data)
	}
}
