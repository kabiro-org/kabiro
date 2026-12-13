package connector

import (
	"context"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
)

// parentOperations runs Parent operations one at a time, in order,
// off the control read loop. Cancelling its context kills an in-flight Git run.
type parentOperations struct {
	queue  chan parentOperation
	cancel context.CancelFunc
	done   chan struct{}
}

type parentOperation struct {
	control *control.Connection
	message protocol.Message
}

func startParentOperations(ctx context.Context, handle func(context.Context, protocol.Message) protocol.Message) *parentOperations {
	ctx, cancel := context.WithCancel(ctx)
	operations := &parentOperations{
		queue:  make(chan parentOperation, procutil.ParentOperationQueueLimit),
		cancel: cancel,
		done:   make(chan struct{}),
	}
	go func() {
		defer close(operations.done)
		for {
			select {
			case <-ctx.Done():
				return
			case operation := <-operations.queue:
				response := handle(ctx, operation.message)
				if err := operation.control.Write(response); err != nil {
					// The operation may have completed. Recover the control connection,
					// never replay the operation or tear down its admitted compute.
					operation.control.Close()
				}
			}
		}
	}()
	return operations
}

func (operations *parentOperations) submit(ctrl *control.Connection, message protocol.Message) bool {
	select {
	case operations.queue <- parentOperation{control: ctrl, message: message}:
		return true
	default:
		return false
	}
}

func (operations *parentOperations) stop() {
	operations.cancel()
	<-operations.done
}

func handleParentOperation(ctx context.Context, assignment protocol.Assignment, message protocol.Message) protocol.Message {
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	if message.OperationID == "" {
		response.Error = "operation identity is required"
		return response
	}
	switch message.Action {
	case "workspace-git":
		result, err := gitops.PersonalGit(ctx, assignment, message)
		if err != nil {
			response.Error = err.Error()
		} else {
			response.Data = result
		}
	case "skills-install":
		response.Error = protocol.ErrorText(skills.InstallAdmittedSkills(ctx, assignment, message.Data))
	case "git-prepare-commit", "git-observe-commit", "git-prepare-integration":
		if assignment.NativeActorUID() != "" {
			ctx = gitops.WithNativeCommitGit(ctx, true)
		}
		commit, err := gitops.PrepareCommit(ctx, assignment.WorkspaceFolder, message)
		if err != nil {
			response.Error = err.Error()
		} else {
			response.CommitSHA = commit
		}
	case "git-push":
		if assignment.NativeActorUID() != "" {
			ctx = gitops.WithNativeCommitGit(ctx, true)
		}
		remote, err := gitops.PushCommit(ctx, assignment.WorkspaceFolder, message)
		if err != nil {
			response.Error = err.Error()
		} else {
			response.RemoteSHA = remote
		}
	default:
		response.Error = "unsupported parent operation"
	}
	return response
}
