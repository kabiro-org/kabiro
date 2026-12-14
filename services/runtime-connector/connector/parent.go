package connector

import (
	"context"
	"encoding/json"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
)

const parentReadConcurrency = 4

// parentOperations serializes mutating Parent operations one at a time in FIFO
// order while allowing read-only workspace-git queries to run concurrently with
// bounded parallelism so slow pushes/installs never block IDE git inspection.
type parentOperations struct {
	queue     chan parentOperation
	readQueue chan parentOperation
	cancel    context.CancelFunc
	wg        sync.WaitGroup
}

type parentOperation struct {
	control *control.Connection
	message protocol.Message
}

func isReadOnlyParentOperation(message protocol.Message) bool {
	if message.Action != "workspace-git" || len(message.Data) == 0 {
		return false
	}
	var probe struct {
		Action string `json:"action"`
	}
	if err := json.Unmarshal([]byte(message.Data), &probe); err != nil {
		return false
	}
	switch probe.Action {
	case "status", "diff", "show", "log":
		return true
	default:
		return false
	}
}

func startParentOperations(ctx context.Context, handle func(context.Context, protocol.Message) protocol.Message) *parentOperations {
	ctx, cancel := context.WithCancel(ctx)
	operations := &parentOperations{
		queue:     make(chan parentOperation, procutil.ParentOperationQueueLimit),
		readQueue: make(chan parentOperation, procutil.ParentOperationQueueLimit),
		cancel:    cancel,
	}
	runWorker := func(source <-chan parentOperation) {
		defer operations.wg.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case operation := <-source:
				response := handle(ctx, operation.message)
				if err := operation.control.Write(response); err != nil {
					// The operation may have completed. Recover the control connection,
					// never replay the operation or tear down its admitted compute.
					operation.control.Close()
				}
			}
		}
	}
	operations.wg.Add(1 + parentReadConcurrency)
	go runWorker(operations.queue)
	for range parentReadConcurrency {
		go runWorker(operations.readQueue)
	}
	return operations
}

func (operations *parentOperations) submit(ctrl *control.Connection, message protocol.Message) bool {
	target := operations.queue
	if isReadOnlyParentOperation(message) {
		target = operations.readQueue
	}
	select {
	case target <- parentOperation{control: ctrl, message: message}:
		return true
	default:
		return false
	}
}

func (operations *parentOperations) stop() {
	operations.cancel()
	operations.wg.Wait()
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
	case "git-prepare-commit", "git-prepare-integration":
		commit, err := gitops.PrepareCommit(ctx, assignment.WorkspaceFolder, message)
		if err != nil {
			response.Error = err.Error()
		} else {
			response.CommitSHA = commit
		}
	case "git-push":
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
