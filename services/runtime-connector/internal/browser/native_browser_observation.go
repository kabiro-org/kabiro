package browser

import (
	"bytes"
	"errors"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// Private Parent operation, not a public MCP tool. Only the declared App crosses
// this boundary; Source location and Git commands always come from Kabiro.
func DecodeInspectionRequest(message protocol.Message, assignment protocol.Assignment) (RuntimeRequest, string, error) {
	if message.Type != "operation-request" || message.Action != "browser-inspection" ||
		assignment.RuntimeAttemptID == "" || assignment.Generation == 0 {
		return RuntimeRequest{}, "", errors.New("browser inspection requires its exact Parent operation")
	}
	scope, err := decodeBrowserRuntimeRequest(message, assignment)
	if err != nil {
		return scope, "", err
	}
	arguments, err := protocol.DecodeStrictJSON[struct {
		App string `json:"app"`
	}](bytes.NewReader(scope.Call.Arguments))
	if scope.Call.Name != "browser-inspection" || err != nil || !protocol.ChannelPattern.MatchString(arguments.App) {
		return scope, "", errors.New("browser inspection requires only its declared App")
	}
	for _, channel := range assignment.Channels {
		if channel.Kind == "app" && channel.Name == arguments.App {
			return scope, arguments.App, nil
		}
	}
	return scope, "", errors.New("browser App is not declared in this Workspace")
}
