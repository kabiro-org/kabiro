package connector

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
)

const parentReadConcurrency = 4

type parentOperations struct {
	queue, readQueue chan parentOperation
	cancel           context.CancelFunc
	wg               sync.WaitGroup
}

type parentOperation struct {
	control *control.Connection
	message protocol.Message
}

func isReadOnlyParentOperation(msg protocol.Message) bool {
	if msg.Action != "workspace-git" || len(msg.Data) == 0 {
		return false
	}
	var probe struct {
		Action string `json:"action"`
	}
	return json.Unmarshal([]byte(msg.Data), &probe) == nil && (probe.Action == "status" || probe.Action == "diff" || probe.Action == "show")
}

func startParentOperations(ctx context.Context, handle func(context.Context, protocol.Message) protocol.Message) *parentOperations {
	ctx, cancel := context.WithCancel(ctx)
	ops := &parentOperations{
		queue:     make(chan parentOperation, procutil.ParentOperationQueueLimit),
		readQueue: make(chan parentOperation, procutil.ParentOperationQueueLimit),
		cancel:    cancel,
	}
	runWorker := func(src <-chan parentOperation) {
		for {
			select {
			case <-ctx.Done():
				return
			case op := <-src:
				if op.control.Write(handle(ctx, op.message)) != nil {
					op.control.Close()
				}
			}
		}
	}
	ops.wg.Go(func() { runWorker(ops.queue) })
	for range parentReadConcurrency {
		ops.wg.Go(func() { runWorker(ops.readQueue) })
	}
	return ops
}

func (o *parentOperations) submit(ctrl *control.Connection, msg protocol.Message) bool {
	target := o.queue
	if isReadOnlyParentOperation(msg) {
		target = o.readQueue
	}
	select {
	case target <- parentOperation{ctrl, msg}:
		return true
	default:
		return false
	}
}

func (o *parentOperations) stop() { o.cancel(); o.wg.Wait() }

func handleParentOperation(ctx context.Context, a protocol.Assignment, msg protocol.Message) protocol.Message {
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
	default:
		err = errors.New("unsupported parent operation")
	}
	resp.Error = protocol.ErrorText(err)
	return resp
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
