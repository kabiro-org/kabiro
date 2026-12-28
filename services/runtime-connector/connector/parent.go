package connector

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
)

func handleSourceOperation(ctx context.Context, a protocol.Assignment, msg protocol.Message) protocol.Message {
	resp := protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action}
	if msg.OperationID == "" {
		resp.Error = "operation identity is required"
		return resp
	}
	var err error
	switch msg.Action {
	case "workspace-git":
		resp.Data, err = gitops.PersonalGit(ctx, a, msg)
	case "skills-install":
		err = skills.InstallAdmittedSkills(ctx, a, msg.Data)
	case "git-prepare-commit", "git-prepare-integration":
		resp.CommitSHA, err = gitops.PrepareCommit(ctx, a.WorkspaceFolder, msg)
	case "git-push":
		resp.RemoteSHA, err = gitops.PushCommit(ctx, a.WorkspaceFolder, msg)
	case "browser-inspection":
		resp.Data, err = handleBrowserInspection(ctx, a, msg)
	default:
		err = errors.New("unsupported operation")
	}
	resp.Error = protocol.ErrorText(err)
	return resp
}

func isReadOnlySourceOperation(msg protocol.Message) bool {
	if msg.Action == "browser-inspection" {
		return true
	}
	var probe struct{ Action string }
	return msg.Action == "workspace-git" && json.Unmarshal([]byte(msg.Data), &probe) == nil &&
		(probe.Action == "status" || probe.Action == "diff" || probe.Action == "show")
}

func handleBrowserInspection(ctx context.Context, a protocol.Assignment, msg protocol.Message) (string, error) {
	scope, app, err := browser.DecodeInspectionRequest(msg, a)
	if err != nil {
		return "", err
	}
	bounded, cancel := context.WithTimeout(ctx, procutil.BrowserCallTimeout)
	defer cancel()
	if !slices.ContainsFunc(a.Channels, func(ch protocol.Channel) bool { return ch.Kind == "app" && ch.Name == app }) {
		return "", errors.New("browser App is not declared in this Workspace")
	}
	status, err := gitops.ReadPorcelainStatus(bounded, a.WorkspaceFolder)
	if err != nil {
		return "", errors.New("browser checkout modification state is unavailable")
	}
	data, err := json.Marshal(&browser.InspectionContext{
		SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: a.RuntimeAttemptID,
		App: app, HeadCommit: status.Head, WorkingTreeModified: len(status.Files) > 0, ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
	})
	return string(data), err
}
