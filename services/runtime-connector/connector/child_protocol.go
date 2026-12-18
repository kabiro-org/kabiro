package connector

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func (runtime *childRuntime) handleOperation(message protocol.Message) {
	response := protocol.Message{
		Type: "operation-response", OperationID: message.OperationID,
		Action: message.Action, Process: message.Process, TerminalID: message.TerminalID,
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
	case strings.HasPrefix(message.Action, "command-") && dev && mgrs.commands != nil:
		view, err := runtime.handleCommandOperation(message)
		response.Error = protocol.ErrorText(err)
		if err == nil {
			data, encErr := json.Marshal(view)
			response.Error = protocol.ErrorText(encErr)
			response.Data = string(data)
		}
	default:
		response.Error = "unsupported child operation"
	}
	_ = runtime.send(response)
}

func runDecodedOperation[T any](raw string, fn func(T) (protocol.CommandView, error)) (protocol.CommandView, error) {
	var in T
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return protocol.CommandView{}, err
	}
	return fn(in)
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

// Kabiro strips client forwarding headers, then reconstructs this pair from
// the authenticated App URL without changing the admitted loopback dial target.
func appProxyHost(channel protocol.Channel, headers map[string]string) (string, error) {
	if channel.Kind != "app" {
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

func applyAppRequestHeaders(channel protocol.Channel, message protocol.Message, headers http.Header) (string, error) {
	host, err := appProxyHost(channel, message.Headers)
	if err != nil {
		return "", err
	}
	if cookie := message.Headers["cookie"]; cookie != "" {
		headers.Set("Cookie", cookie)
	}
	if message.AppAuthorization != "" {
		headers.Set("Authorization", message.AppAuthorization)
	}
	return host, nil
}

// Only the declared Agent loopback channel receives the assignment's generation capability.
func authorizeAgentRequest(request *http.Request, channel protocol.Channel, assignment protocol.Assignment) {
	if channel.Kind != "agent" {
		return
	}
	for _, proc := range assignment.Processes {
		if proc.Name == channel.Name {
			if password := proc.Env["OPENCODE_PASSWORD"]; password != "" {
				request.SetBasicAuth("opencode", password)
			}
			return
		}
	}
}

func channelURL(channel protocol.Channel, path string, websocketTarget bool) (string, error) {
	if channel.Kind == "ide" || protocol.ValidateTarget(channel.Target) != nil {
		return "", errors.New("channel has no HTTP endpoint")
	}
	if path == "" || !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") {
		return "", errors.New("invalid channel path")
	}
	ref, err := url.Parse(path)
	if err != nil || ref.IsAbs() || ref.Host != "" {
		return "", errors.New("invalid channel path")
	}
	base, _ := url.Parse(channel.Target)
	base.Path, base.RawPath, base.RawQuery = ref.Path, ref.RawPath, ref.RawQuery
	if websocketTarget {
		base.Scheme = "ws"
	}
	return base.String(), nil
}

func copyRequestHeaders(destination http.Header, source map[string]string) {
	for name, value := range source {
		if allowedRequestHeader(name) {
			destination.Set(name, value)
		}
	}
}

func (runtime *childRuntime) sendBinary(opcode, flags byte, streamID string, payload []byte) error {
	_, ctrl, _ := runtime.snapshot()
	if ctrl == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return ctrl.WriteBinary(opcode, flags, streamID, payload)
}

func allowedRequestHeader(name string) bool {
	switch strings.ToLower(name) {
	case "authorization", "cookie", "connection", "host", "proxy-authorization", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "upgrade":
		return false
	default:
		return true
	}
}
