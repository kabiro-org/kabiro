package connector

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/gitops"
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
	if msg.Action != "workspace-git" || len(msg.Data) == 0 {
		return false
	}
	var probe struct{ Action string }
	return json.Unmarshal([]byte(msg.Data), &probe) == nil && (probe.Action == "status" || probe.Action == "diff" || probe.Action == "show")
}

func handleBrowserInspection(ctx context.Context, a protocol.Assignment, msg protocol.Message) (string, error) {
	scope, app, err := browser.DecodeInspectionRequest(msg, a)
	if err != nil {
		return "", err
	}
	bounded, cancel := context.WithDeadline(ctx, scope.ExpiresAt)
	defer cancel()
	inspection, err := readBrowserCheckoutContext(bounded, a, scope, app)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(inspection)
	return string(data), err
}

func readBrowserCheckoutContext(ctx context.Context, a protocol.Assignment, scope browser.RuntimeRequest, app string) (*browser.InspectionContext, error) {
	ws := a.WorkspaceFolder
	if info, err := os.Lstat(ws); ws == "" || !filepath.IsAbs(ws) || filepath.Clean(ws) != ws || err != nil || !info.IsDir() {
		return nil, errors.New("browser checkout context is unavailable")
	}
	if !protocol.ChannelPattern.MatchString(app) || !slices.ContainsFunc(a.Channels, func(ch protocol.Channel) bool { return ch.Kind == "app" && ch.Name == app }) {
		return nil, errors.New("browser App is not declared in this Workspace")
	}
	if gitInfo, err := os.Lstat(filepath.Join(ws, ".git")); err != nil || (!gitInfo.IsDir() && !gitInfo.Mode().IsRegular()) {
		return nil, errors.New("browser checkout root does not match the admitted Source")
	}
	status, err := gitops.ReadPorcelainStatus(ctx, ws, false)
	if err != nil {
		return nil, errors.New("browser checkout modification state is unavailable")
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return &browser.InspectionContext{
		SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: a.RuntimeAttemptID, Generation: a.Generation,
		App: app, HeadCommit: status.Head, WorkingTreeModified: len(status.Files) > 0, ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}, nil
}
