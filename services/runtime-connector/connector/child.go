package connector

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"
	"kabiro.dev/services/runtime-connector/internal/commands"
	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/sshserver"
	"kabiro.dev/services/runtime-connector/internal/terminal"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

var errActorForked = errors.New("native Actor identity changed")

type childOptions struct {
	preparation  *nativeProjectPreparation
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (protocol.Assignment, string, error)
}

type childManagers struct {
	epochCancel context.CancelFunc
	processes   *processes.Manager
	terminals   *terminal.Manager
	languages   *language.Manager
	ssh         *sshserver.Manager
	commands    *commands.Manager
	files       *workspacefiles.ContainerManager
}

type childRuntime struct {
	ctx            context.Context
	mu             sync.RWMutex
	assignment     protocol.Assignment
	control        *control.Connection
	managers       childManagers
	preparation    *nativeProjectPreparation
	reloadMu       sync.RWMutex
	httpClient     *http.Client
	streams        map[string]*wsStream
	httpCancels    map[string]context.CancelFunc
	lazyStarting   map[string]*lazyStartWaiter
	agentMutations map[string]bool
	agentRequests  chan func()
	agentUncertain bool
	streamLock     sync.Mutex
}

func (runtime *childRuntime) snapshot() (protocol.Assignment, *control.Connection, childManagers) {
	runtime.mu.RLock()
	assignment, ctrl, managers := runtime.assignment, runtime.control, runtime.managers
	runtime.mu.RUnlock()
	return assignment, ctrl, managers
}

func (runtime *childRuntime) setControl(ctrl *control.Connection) {
	runtime.mu.Lock()
	runtime.control = ctrl
	runtime.mu.Unlock()
}

func (runtime *childRuntime) helloMessage() protocol.Message {
	current, _, mgrs := runtime.snapshot()
	message := protocol.Message{
		Type:       "hello",
		Role:       "child",
		AttemptID:  current.RuntimeAttemptID,
		Generation: current.Generation,
		Channels:   current.Channels,
	}
	if mgrs.terminals != nil {
		observation := mgrs.terminals.Observation()
		message.TerminalCount = observation.TerminalCount
		message.TerminalBusy = observation.TerminalBusy
		message.TerminalRevision = observation.TerminalRevision
	}
	if mgrs.commands != nil {
		commandCount := mgrs.commands.ActiveCount()
		message.CommandCount = &commandCount
	}
	return message
}

func RunChild(ctx context.Context, assignment protocol.Assignment, token string) error {
	return runChild(ctx, assignment, token, childOptions{})
}

func runChild(ctx context.Context, assignment protocol.Assignment, token string, opts childOptions) error {
	ctx, cancelChild := context.WithCancel(ctx)
	defer cancelChild()
	if token == "" {
		return errors.New("Kabiro connector token is required")
	}
	procs := processes.NewManager(ctx, assignment)
	defer procs.StopAll()
	startErrCh := make(chan error, 1)
	go func() { startErrCh <- procs.StartAll() }()
	var backoff control.Backoff
	ctrl := dialInitialControl(ctx, assignment, token, &backoff)
	processErr := <-startErrCh
	if ctrl == nil {
		return nil
	}
	fail := func(err error) error {
		if ctrl != nil {
			_ = ctrl.Write(protocol.Message{Type: "status", Phase: "failed", Error: err.Error()})
			_ = ctrl.Close()
		}
		return err
	}
	if !procs.Development() {
		// Development announces its independent Terminal immediately below.
		// Non-development Apps can take time to become healthy; publish their
		// real process state and output without claiming channel readiness.
		procs.Connect(ctrl)
		defer procs.Connect(nil)
	}
	if processErr != nil {
		return fail(processErr)
	}
	if readinessErr := waitForChannels(ctx, assignment, procs); readinessErr != nil {
		return fail(readinessErr)
	}
	procs.Supervise()
	runtime := &childRuntime{
		ctx:         ctx,
		assignment:  assignment,
		preparation: opts.preparation,
		httpClient: &http.Client{
			Transport: &http.Transport{
				ResponseHeaderTimeout: 120 * time.Second,
				MaxIdleConns:          128,
				MaxIdleConnsPerHost:   64,
			},
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		streams:       make(map[string]*wsStream),
		managers:      childManagers{processes: procs},
		agentRequests: make(chan func(), 16),
	}
	agentDone := make(chan struct{})
	go func() {
		defer close(agentDone)
		runtime.forwardAgentRequests(ctx)
	}()
	var sweepDone chan struct{}
	var watchDone chan struct{}
	defer func() {
		cancelChild()
		runtime.setControl(nil)
		if ctrl != nil {
			_ = ctrl.Close()
		}
		<-agentDone
		if watchDone != nil {
			<-watchDone
		}
		if sweepDone != nil {
			<-sweepDone
		}
		runtime.stopManagers(false, true)
	}()
	if err := runtime.applyAssignmentManagers(ctx, assignment, &sweepDone); err != nil {
		return fail(err)
	}
	watchDone = make(chan struct{})
	go func() {
		defer close(watchDone)
		runtime.watchTerminals(ctx)
	}()
	activeUID := assignment.NativeActorUID()
	reconcileFork := func(newUID string) error {
		runtime.stopManagers(true, false)
		var forkBackoff control.Backoff
		for {
			nextAssignment, nextToken, forkErr := opts.onFork(ctx, newUID)
			if forkErr == nil {
				assignment = nextAssignment
				token = nextToken
				activeUID = newUID
				procs.Reconfigure(assignment)
				if err := runtime.applyAssignmentManagers(ctx, assignment, &sweepDone); err != nil {
					return err
				}
				if err := procs.StartAll(); err != nil {
					return err
				}
				if err := waitForChannels(ctx, assignment, procs); err != nil {
					return err
				}
				procs.Supervise()
				backoff.Reset()
				return nil
			}
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(forkBackoff.Next()):
			}
			if latestUID, err := opts.readActorUID(); err == nil && latestUID != "" {
				newUID = latestUID
			}
		}
	}
	quickDisconnects := 0
	for {
		attemptStarted := time.Now()
		_, _, mgrs := runtime.snapshot()
		if mgrs.languages != nil {
			mgrs.languages.Reconnect()
		}
		runtime.setControl(ctrl)
		if err := ctrl.Write(runtime.helloMessage()); err != nil {
			ctrl.Close()
		} else {
			procs.Connect(ctrl)
			if mgrs.commands != nil {
				mgrs.commands.Reconnect()
			}
			readErrors := make(chan error, 1)
			go func() { readErrors <- runtime.readLoop(ctx, ctrl) }()
			detach := func() {
				procs.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				_ = ctrl.Close()
			}
			select {
			case <-ctx.Done():
				detach()
				return nil
			case err := <-procs.Fatal():
				procs.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				return fail(err)
			case err := <-readErrors:
				_ = err
				detach()
			}
		}
		if time.Since(attemptStarted) < 100*time.Millisecond {
			quickDisconnects++
		} else {
			quickDisconnects = 0
		}
		if quickDisconnects > 1 {
			select {
			case <-ctx.Done():
				return nil
			case err := <-procs.Fatal():
				return err
			case <-time.After(50 * time.Millisecond):
			}
		} else {
			select {
			case <-ctx.Done():
				return nil
			case err := <-procs.Fatal():
				return err
			default:
			}
		}
		for {
			if opts.readActorUID != nil && opts.onFork != nil {
				if currentUID, uidErr := opts.readActorUID(); uidErr == nil && currentUID != "" && currentUID != activeUID {
					if err := reconcileFork(currentUID); err != nil {
						return err
					}
					if ctx.Err() != nil {
						return nil
					}
				}
			}
			var err error
			ctrl, err = reconnectControlWithForkCheck(ctx, assignment, token, &backoff, procs.Fatal(), opts.readActorUID, activeUID)
			if errors.Is(err, errActorForked) {
				continue
			}
			if ctrl == nil {
				return err
			}
			break
		}
	}
}

func (runtime *childRuntime) watchTerminals(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, _, mgrs := runtime.snapshot(); mgrs.terminals != nil {
				mgrs.terminals.Publish()
			}
		}
	}
}

func initContainerFiles(ctx context.Context) (*workspacefiles.ContainerManager, chan struct{}, error) {
	files, err := workspacefiles.NewContainerManager("/")
	if err != nil {
		return nil, nil, errors.New("container file access could not initialize")
	}
	sweepDone := make(chan struct{})
	go func() {
		defer close(sweepDone)
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				files.Sweep()
			}
		}
	}()
	return files, sweepDone, nil
}

func (runtime *childRuntime) stopManagers(stopProcesses, closeFiles bool) {
	runtime.disconnectStreams()
	runtime.mu.Lock()
	mgrs := runtime.managers
	runtime.managers.epochCancel = nil
	runtime.mu.Unlock()
	if mgrs.epochCancel != nil {
		mgrs.epochCancel()
	}
	if stopProcesses && mgrs.processes != nil {
		mgrs.processes.StopAll()
	}
	if mgrs.terminals != nil {
		mgrs.terminals.CloseAll()
	}
	if mgrs.commands != nil {
		mgrs.commands.Close()
	}
	if mgrs.languages != nil {
		mgrs.languages.CloseAll()
	}
	if mgrs.ssh != nil {
		mgrs.ssh.CloseAll()
	}
	if closeFiles && mgrs.files != nil {
		mgrs.files.Close()
	}
}

func (runtime *childRuntime) applyAssignmentManagers(ctx context.Context, assignment protocol.Assignment, sweepDone *chan struct{}) error {
	epochCtx, epochCancel := context.WithCancel(ctx)
	epochSend := func(message protocol.Message) error {
		if epochCtx.Err() != nil {
			return epochCtx.Err()
		}
		return runtime.send(message)
	}
	epochSendBinary := func(opcode, flags byte, streamID string, payload []byte) error {
		if epochCtx.Err() != nil {
			return epochCtx.Err()
		}
		return runtime.sendBinary(opcode, flags, streamID, payload)
	}
	cmds := commands.NewManager(epochCtx, assignment, epochSend)
	terminals := terminal.NewManager(epochCtx, assignment, epochSend, epochSendBinary)
	languages := language.NewManager(epochCtx, assignment, epochSend, epochSendBinary)
	_, _, cur := runtime.snapshot()
	var ssh *sshserver.Manager
	files := cur.files
	if cur.processes != nil && cur.processes.Development() {
		if files == nil {
			var done chan struct{}
			var err error
			files, done, err = initContainerFiles(ctx)
			if err != nil {
				epochCancel()
				return err
			}
			if sweepDone != nil {
				*sweepDone = done
			}
		}
		var err error
		ssh, err = sshserver.NewManager(epochCtx, assignment, epochSend, epochSendBinary)
		if err != nil {
			epochCancel()
			return errors.New("workspace SSH access could not initialize")
		}
	}
	runtime.mu.Lock()
	previousCancel := runtime.managers.epochCancel
	runtime.assignment = assignment
	runtime.managers = childManagers{
		epochCancel: epochCancel,
		processes:   runtime.managers.processes,
		terminals:   terminals,
		languages:   languages,
		ssh:         ssh,
		commands:    cmds,
		files:       files,
	}
	runtime.mu.Unlock()
	if previousCancel != nil {
		previousCancel()
	}
	return nil
}

func dialInitialControl(ctx context.Context, assignment protocol.Assignment, token string, backoff *control.Backoff) *control.Connection {
	for {
		ctrl, err := control.Dial(ctx, assignment, "child", token)
		if err == nil {
			backoff.Reset()
			return ctrl
		}
		// Injection can finish while Kabiro is restarting. The admitted child
		// must survive first-connect downtime just as it survives later disconnects.
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(backoff.Next()):
		}
	}
}

func reconnectControlWithForkCheck(ctx context.Context, assignment protocol.Assignment, token string, backoff *control.Backoff, fatal <-chan error, readActorUID func() (string, error), activeUID string) (*control.Connection, error) {
	for {
		if readActorUID != nil && activeUID != "" {
			if uid, err := readActorUID(); err == nil && uid != "" && uid != activeUID {
				return nil, errActorForked
			}
		}
		ctrl, err := control.Dial(ctx, assignment, "child", token)
		if err == nil {
			backoff.Reset()
			return ctrl, nil
		}
		wake, fatalErr := sleepWithWakeDetection(ctx, backoff.Next(), fatal)
		if fatalErr != nil {
			return nil, fatalErr
		}
		if ctx.Err() != nil {
			return nil, nil
		}
		if wake {
			backoff.Reset()
		}
	}
}

func (runtime *childRuntime) readLoop(ctx context.Context, ctrl *control.Connection) error {
	for {
		var message protocol.Message
		if err := ctrl.Read(&message); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("read Kabiro control message: %w", err)
		}
		switch message.Type {
		case "http-request":
			runtime.startHTTPRequest(ctx, message)
		case "websocket-open":
			if message.Channel == "language" {
				if message.AppAuthorization != "" {
					runtime.sendError(message.StreamID, "invalid App authorization")
				} else if _, _, mgrs := runtime.snapshot(); mgrs.languages != nil {
					go mgrs.languages.Attach(message)
				} else {
					runtime.sendError(message.StreamID, "language tools are unavailable")
				}
			} else {
				go runtime.openWebSocket(ctx, message)
			}
		case "websocket-message":
			runtime.writeWebSocket(message)
		case "stream-close":
			runtime.closeStream(message.StreamID)
		case "operation-request":
			go runtime.handleOperation(message)
		default:
			if err := runtime.send(protocol.Message{Type: "stream-error", StreamID: message.StreamID, Error: "unsupported message"}); err != nil {
				return err
			}
		}
	}
}

func (runtime *childRuntime) send(message protocol.Message) error {
	_, ctrl, mgrs := runtime.snapshot()
	if (message.Type == "terminal-state" || message.Type == "command-state") && mgrs.commands != nil {
		count := mgrs.commands.ActiveCount()
		message.CommandCount = &count
	}
	if ctrl == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return ctrl.Write(message)
}

func (runtime *childRuntime) sendError(streamID string, message string) {
	_ = runtime.send(protocol.Message{Type: "stream-error", StreamID: streamID, Error: message})
}
