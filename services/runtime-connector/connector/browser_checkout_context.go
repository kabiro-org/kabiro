package connector

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// Read the admitted Source, never checkout claims supplied by a Browser Actor.
// The caller owns native Source authority.
// Only fixed, hardened Git queries run here; no Docker or checkout mutation.
func readBrowserCheckoutContext(ctx context.Context, assignment protocol.Assignment, scope browser.RuntimeRequest, app string) (*browser.InspectionContext, error) {
	workspace := assignment.WorkspaceFolder
	if workspace == "" || !filepath.IsAbs(workspace) || filepath.Clean(workspace) != workspace {
		return nil, errors.New("browser checkout context is unavailable")
	}
	info, err := os.Lstat(workspace)
	if err != nil || !info.IsDir() {
		return nil, errors.New("browser checkout context is unavailable")
	}
	declared := false
	for _, channel := range assignment.Channels {
		if channel.Kind == "app" && channel.Name == app && protocol.ChannelPattern.MatchString(app) {
			declared = true
			break
		}
	}
	if !declared {
		return nil, errors.New("browser App is not declared in this Workspace")
	}
	gitInfo, err := os.Lstat(filepath.Join(workspace, ".git"))
	if err != nil || (!gitInfo.IsDir() && !gitInfo.Mode().IsRegular()) {
		return nil, errors.New("browser checkout root does not match the admitted Source")
	}
	command := gitops.HardenedGitCommand(ctx, workspace, nil, "--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z")
	output := browser.NewBoundedOutput()
	command.Stdout, command.Stderr = output, io.Discard
	if err := command.Run(); err != nil {
		return nil, errors.New("browser checkout modification state is unavailable")
	}
	raw := output.Bytes()
	var head string
	modified := false
	for _, entry := range bytes.Split(raw, []byte{0}) {
		if len(entry) == 0 {
			continue
		}
		if bytes.HasPrefix(entry, []byte("# ")) {
			if oid, ok := bytes.CutPrefix(entry, []byte("# branch.oid ")); ok {
				head = strings.TrimSpace(string(oid))
			}
			continue
		}
		modified = true
	}
	if !browser.CommitPattern.MatchString(head) {
		return nil, errors.New("browser checkout HEAD could not be established")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &browser.InspectionContext{SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: assignment.RuntimeAttemptID,
		Generation: assignment.Generation, App: app, HeadCommit: head, WorkingTreeModified: modified,
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano)}, nil
}
