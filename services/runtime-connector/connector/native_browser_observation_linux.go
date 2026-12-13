package connector

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/trust"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

// The caller holds Source's read lock. Neither the browser request nor a
// serialized assignment can supply this owner.
func validateNativeBrowserInspectionSource(assignment protocol.Assignment, source *nativeSourceOwner, actorUID string) error {
	if source == nil || assignment.NativeSource() != source || !source.ready.Load() ||
		source.service == nil || source.epoch.Load() == 0 ||
		assignment.WorkspaceFolder != "/var/lib/kabiro/source/project" ||
		assignment.ConnectorStateDir != trust.BootstrapStateDirectory ||
		!nativeProjectActorUID.MatchString(assignment.NativeActorUID()) || actorUID != assignment.NativeActorUID() {
		return errors.New("browser inspection native Source identity is unavailable or changed")
	}
	return nil
}

func handleNativeBrowserInspection(ctx context.Context, assignment protocol.Assignment, source *nativeSourceOwner, message protocol.Message) protocol.Message {
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	scope, app, err := browser.DecodeInspectionRequest(message, assignment)
	if err == nil {
		err = workspacefiles.ValidateActorSourceIdentity("/var/lib/kabiro/source")
	}
	var actorUID []byte
	if err == nil {
		actorUID, err = os.ReadFile("/run/ate/identity/uid")
	}
	if err == nil {
		if source != nil {
			source.mu.RLock()
			defer source.mu.RUnlock()
		}
		err = validateNativeBrowserInspectionSource(assignment, source, strings.TrimSpace(string(actorUID)))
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
