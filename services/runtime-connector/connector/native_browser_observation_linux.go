package connector

import (
	"context"
	"encoding/json"
	"errors"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

func handleNativeBrowserInspection(ctx context.Context, assignment protocol.Assignment, source *nativeSourceOwner, message protocol.Message) protocol.Message {
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	scope, app, err := browser.DecodeInspectionRequest(message, assignment)
	if err == nil && source == nil {
		err = errors.New("browser inspection native Source is unavailable")
	}
	if err == nil {
		source.mu.RLock()
		defer source.mu.RUnlock()
		if !source.ready.Load() {
			err = errors.New("browser inspection native Source is unavailable")
		}
	}
	if err == nil {
		bounded, cancel := context.WithDeadline(ctx, scope.ExpiresAt)
		defer cancel()
		var inspection *browser.InspectionContext
		inspection, err = readBrowserCheckoutContext(bounded, assignment, scope, app)
		if err == nil {
			var data []byte
			data, err = json.Marshal(inspection)
			response.Data = string(data)
		}
	}
	response.Error = protocol.ErrorText(err)
	return response
}
