package connector

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/containerfiles"
	"kabiro.dev/services/runtime-connector/internal/procutil"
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
	case message.Action == "runtime-reload":
		result, err := runtime.handleRuntimeReload(runtime.ctx, message)
		encodeOperationResult(&response, result, err)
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
	case strings.HasPrefix(message.Action, "file-") && mgrs.files != nil && dev:
		value, err := runtime.handleFileOperation(message)
		encodeOperationResult(&response, value, err)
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

type runtimeReloadPayload struct {
	LockfileHash string             `json:"lockfileHash,omitempty"`
	Processes    []protocol.Process `json:"processes,omitempty"`
	Channels     []protocol.Channel `json:"channels,omitempty"`
}

func (runtime *childRuntime) handleRuntimeReload(ctx context.Context, message protocol.Message) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	reloadCtx, cancel := context.WithTimeout(ctx, procutil.RuntimeReloadTimeout)
	defer cancel()

	var payload runtimeReloadPayload
	if strings.TrimSpace(message.Data) != "" {
		decoder := json.NewDecoder(strings.NewReader(message.Data))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&payload); err != nil || decoder.Decode(new(any)) != io.EOF {
			return nil, errors.New("invalid runtime-reload payload")
		}
	}
	runtime.reloadMu.Lock()
	defer runtime.reloadMu.Unlock()

	updated, _, mgrs := runtime.snapshot()
	if len(payload.Processes) > 0 {
		updated.Processes = payload.Processes
	}
	if len(payload.Channels) > 0 {
		updated.Channels = payload.Channels
	}
	if err := updated.Validate(); err != nil {
		return nil, err
	}

	if mgrs.processes == nil {
		return nil, errors.New("process manager is unavailable")
	}

	// Stop running processes and wait for them to release ports/resources.
	mgrs.processes.StopAll()

	// Run preparation ONLY when the lockfile hash differs from $HOME/.kabiro-prep-hash.
	skipped, err := runPreparationIfNeeded(reloadCtx, updated, runtime.preparation, payload.LockfileHash)
	if err != nil {
		return nil, err
	}
	if err := reloadCtx.Err(); err != nil {
		return nil, err
	}

	runtime.mu.Lock()
	runtime.assignment = updated
	runtime.mu.Unlock()
	mgrs.processes.Reconfigure(updated)

	if err := mgrs.processes.StartAll(); err != nil {
		return nil, err
	}
	if err := waitForChannels(reloadCtx, updated, mgrs.processes); err != nil {
		return nil, err
	}
	mgrs.processes.Supervise()
	if _, ctrl, _ := runtime.snapshot(); ctrl != nil {
		if err := ctrl.Write(runtime.helloMessage()); err == nil {
			mgrs.processes.Connect(ctrl)
		}
	}
	return map[string]any{
		"reloaded":           true,
		"preparationSkipped": skipped,
	}, nil
}

func (runtime *childRuntime) handleFileOperation(message protocol.Message) (any, error) {
	assignment, _, mgrs := runtime.snapshot()
	if mgrs.files == nil {
		return nil, errors.New("container file access is unavailable")
	}
	input, err := decodeOperationJSON[containerfiles.Request](message.Data)
	if err != nil {
		return nil, err
	}
	switch message.Action {
	case "file-context":
		fileContext := map[string]any{"workspaceFolder": assignment.WorkspaceFolder, "userID": os.Geteuid()}
		if assignment.CheckoutFolder != "" {
			fileContext["checkoutFolder"] = assignment.CheckoutFolder
		}
		return fileContext, nil
	case "file-read":
		return mgrs.files.Read(input)
	case "file-list":
		return mgrs.files.List(input)
	case "file-mkdir", "file-delete", "file-rename":
		return mgrs.files.Mutate(message.Action, input)
	case "file-upload-begin":
		return mgrs.files.BeginUpload(input)
	case "file-upload-chunk":
		return mgrs.files.Upload(input)
	case "file-upload-commit":
		return mgrs.files.CommitUpload(input)
	case "file-download-begin":
		return mgrs.files.BeginDownload(input)
	case "file-download-chunk":
		return mgrs.files.Download(input)
	case "file-release":
		err := mgrs.files.Release(input)
		return map[string]bool{"released": err == nil}, err
	case "file-transfer-status":
		return mgrs.files.Status(input)
	default:
		return nil, errors.New("unsupported container file operation")
	}
}

func (runtime *childRuntime) handlePTYOperation(message protocol.Message) (protocol.CommandView, error) {
	_, _, mgrs := runtime.snapshot()
	if mgrs.terminals == nil {
		return protocol.CommandView{}, errors.New("terminal is unavailable")
	}
	switch message.Action {
	case "pty-open":
		input, err := decodeOperationJSON[protocol.CommandRequest](message.Data)
		if err != nil {
			return protocol.CommandView{}, err
		}
		return mgrs.terminals.OpenCommand(input)
	case "pty-read", "pty-close":
		input, err := decodeOperationJSON[protocol.CommandRead](message.Data)
		if err != nil {
			return protocol.CommandView{}, err
		}
		if message.Action == "pty-read" {
			return mgrs.terminals.ReadCommand(input)
		}
		return mgrs.terminals.CloseCommand(input)
	case "pty-input", "pty-resize":
		input, err := decodeOperationJSON[terminal.CommandInput](message.Data)
		if err != nil {
			return protocol.CommandView{}, err
		}
		return mgrs.terminals.InputCommand(input, message.Action == "pty-resize")
	default:
		return protocol.CommandView{}, errors.New("unsupported PTY operation")
	}
}

func (runtime *childRuntime) handleCommandOperation(message protocol.Message) (protocol.CommandView, error) {
	_, _, mgrs := runtime.snapshot()
	if mgrs.commands == nil {
		return protocol.CommandView{}, errors.New("command execution is unavailable")
	}
	if message.Action == "command-start" {
		input, err := decodeOperationJSON[protocol.CommandRequest](message.Data)
		if err != nil {
			return protocol.CommandView{}, err
		}
		return mgrs.commands.Start(input)
	}
	input, err := decodeOperationJSON[protocol.CommandRead](message.Data)
	if err != nil {
		return protocol.CommandView{}, err
	}
	switch message.Action {
	case "command-read":
		return mgrs.commands.Read(input)
	case "command-cancel":
		return mgrs.commands.Cancel(input.ID)
	default:
		return protocol.CommandView{}, errors.New("unsupported command operation")
	}
}

func decodeOperationJSON[T any](raw string) (T, error) {
	var input T
	err := json.Unmarshal([]byte(raw), &input)
	return input, err
}

func encodeOperationResult(response *protocol.Message, value any, err error) {
	response.Error = protocol.ErrorText(err)
	if err == nil {
		data, encodeErr := json.Marshal(value)
		response.Error = protocol.ErrorText(encodeErr)
		response.Data = string(data)
	}
}
