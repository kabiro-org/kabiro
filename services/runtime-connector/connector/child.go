package connector

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"time"
	"kabiro.dev/services/runtime-connector/internal/commands"
	"kabiro.dev/services/runtime-connector/internal/containerfiles"
	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/sshserver"
	"kabiro.dev/services/runtime-connector/internal/terminal"
)

var errActorForked = errors.New("native Actor identity changed")

type childOptions struct {
	preparation  *nativeProjectPreparation
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (protocol.Assignment, string, error)
}

type childRuntime struct {
	ctx            context.Context
	mu             sync.RWMutex
	assignment     protocol.Assignment
	epochCancel    context.CancelFunc
	preparation    *nativeProjectPreparation
	reloadMu       sync.RWMutex
	control        *control.Connection
	httpClient     *http.Client
	streams        map[string]*wsStream
	httpCancels    map[string]context.CancelFunc
	lazyStarting   map[string]*lazyStartWaiter
	agentMutations map[string]bool
	agentRequests  chan func()
	agentUncertain bool
	streamLock     sync.Mutex
	controlLock    sync.RWMutex
	processes      *processes.Manager
	terminals      *terminal.Manager
	languages      *language.Manager
	ssh            *sshserver.Manager
	commands       *commands.Manager
	files          *containerfiles.Manager
}

func (runtime *childRuntime) currentAssignment() protocol.Assignment {
	runtime.mu.RLock()
	assignment := runtime.assignment
	runtime.mu.RUnlock()
	return assignment
}

func (runtime *childRuntime) setAssignment(assignment protocol.Assignment) {
	runtime.mu.Lock()
	runtime.assignment = assignment
	runtime.mu.Unlock()
}

func (runtime *childRuntime) currentProcesses() *processes.Manager {
	runtime.mu.RLock()
	mgr := runtime.processes
	runtime.mu.RUnlock()
	return mgr
}

func (runtime *childRuntime) currentTerminals() *terminal.Manager {
	runtime.mu.RLock()
	mgr := runtime.terminals
	runtime.mu.RUnlock()
	return mgr
}

func (runtime *childRuntime) currentLanguages() *language.Manager {
	runtime.mu.RLock()
	mgr := runtime.languages
	runtime.mu.RUnlock()
	return mgr
}

func (runtime *childRuntime) currentSSH() *sshserver.Manager {
	runtime.mu.RLock()
	ssh := runtime.ssh
	runtime.mu.RUnlock()
	return ssh
}

func (runtime *childRuntime) currentCommands() *commands.Manager {
	runtime.mu.RLock()
	mgr := runtime.commands
	runtime.mu.RUnlock()
	return mgr
}

func (runtime *childRuntime) currentFiles() *containerfiles.Manager {
	runtime.mu.RLock()
	files := runtime.files
	runtime.mu.RUnlock()
	return files
}

func (runtime *childRuntime) helloMessage() protocol.Message {
	current := runtime.currentAssignment()
	message := protocol.Message{
		Type:       "hello",
		Role:       "child",
		AttemptID:  current.RuntimeAttemptID,
		Generation: current.Generation,
		Channels:   current.Channels,
	}
	if terminals := runtime.currentTerminals(); terminals != nil {
		observation := terminals.Observation()
		message.TerminalCount = observation.TerminalCount
		message.TerminalBusy = observation.TerminalBusy
		message.TerminalRevision = observation.TerminalRevision
	}
	if cmds := runtime.currentCommands(); cmds != nil {
		commandCount := cmds.ActiveCount()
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
	var backoff control.Backoff
	ctrl := dialInitialControl(ctx, assignment, token, &backoff)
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
	output := io.Writer(os.Stdout)
	if assignment.EnvironmentVersion != nil {
		output = io.Discard
	}
	procs := processes.NewManager(ctx, assignment, output)
	defer procs.StopAll()
	if !procs.Development() {
		// Development announces its independent Terminal immediately below.
		// Non-development Apps can take time to become healthy; publish their
		// real process state and output without claiming channel readiness.
		procs.Connect(ctrl)
		defer procs.Connect(nil)
	}
	if processErr := procs.StartAll(); processErr != nil {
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
			Transport: &http.Transport{ResponseHeaderTimeout: 120 * time.Second},
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		streams:       make(map[string]*wsStream),
		processes:     procs,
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
		runtime.closeResources()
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
		runtime.stopActiveManagers()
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
	for {
		if languages := runtime.currentLanguages(); languages != nil {
			languages.Reconnect()
		}
		runtime.setControl(ctrl)
		if err := ctrl.Write(runtime.helloMessage()); err != nil {
			ctrl.Close()
		} else {
			procs.Connect(ctrl)
			if cmds := runtime.currentCommands(); cmds != nil {
				cmds.Reconnect()
			}
			readErrors := make(chan error, 1)
			go func() { readErrors <- runtime.readLoop(ctx, ctrl) }()
			select {
			case <-ctx.Done():
				procs.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				ctrl.Close()
				return nil
			case err := <-procs.Fatal():
				procs.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				return fail(err)
			case err := <-readErrors:
				_ = err
				procs.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				_ = ctrl.Close()
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-procs.Fatal():
			return err
		case <-time.After(50 * time.Millisecond):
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
			if terminals := runtime.currentTerminals(); terminals != nil {
				terminals.Publish()
			}
		}
	}
}

func initContainerFiles(ctx context.Context) (*containerfiles.Manager, chan struct{}, error) {
	files, err := containerfiles.NewManager("/")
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

func (runtime *childRuntime) stopActiveManagers() {
	runtime.disconnectStreams()
	runtime.mu.Lock()
	cancel := runtime.epochCancel
	runtime.epochCancel = nil
	procs := runtime.processes
	terminals := runtime.terminals
	cmds := runtime.commands
	languages := runtime.languages
	ssh := runtime.ssh
	runtime.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if procs != nil {
		procs.StopAll()
	}
	if terminals != nil {
		terminals.CloseAll()
	}
	if cmds != nil {
		cmds.Close()
	}
	if languages != nil {
		languages.CloseAll()
	}
	if ssh != nil {
		ssh.CloseAll()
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
	cmds := commands.NewManager(epochCtx, assignment, epochSend)
	terminals := terminal.NewManager(epochCtx, assignment, epochSend)
	languages := language.NewManager(epochCtx, assignment, epochSend)
	procs := runtime.currentProcesses()
	var ssh *sshserver.Manager
	if procs != nil && procs.Development() {
		if runtime.currentFiles() == nil {
			files, done, err := initContainerFiles(ctx)
			if err != nil {
				epochCancel()
				return err
			}
			runtime.mu.Lock()
			runtime.files = files
			runtime.mu.Unlock()
			if sweepDone != nil {
				*sweepDone = done
			}
		}
		var err error
		ssh, err = sshserver.NewManager(epochCtx, assignment, epochSend)
		if err != nil {
			epochCancel()
			return errors.New("workspace SSH access could not initialize")
		}
	}
	runtime.mu.Lock()
	previousCancel := runtime.epochCancel
	runtime.assignment = assignment
	runtime.epochCancel = epochCancel
	runtime.commands = cmds
	runtime.terminals = terminals
	runtime.languages = languages
	runtime.ssh = ssh
	runtime.mu.Unlock()
	if previousCancel != nil {
		previousCancel()
	}
	return nil
}

func (runtime *childRuntime) closeResources() {
	runtime.disconnectStreams()
	runtime.mu.Lock()
	cancel := runtime.epochCancel
	runtime.epochCancel = nil
	languages := runtime.languages
	terminals := runtime.terminals
	ssh := runtime.ssh
	files := runtime.files
	cmds := runtime.commands
	runtime.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if languages != nil {
		languages.CloseAll()
	}
	if terminals != nil {
		terminals.CloseAll()
	}
	if ssh != nil {
		ssh.CloseAll()
	}
	if files != nil {
		files.Close()
	}
	if cmds != nil {
		cmds.Close()
	}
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
				} else if languages := runtime.currentLanguages(); languages != nil {
					go languages.Attach(message)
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

func (runtime *childRuntime) setControl(ctrl *control.Connection) {
	runtime.controlLock.Lock()
	runtime.control = ctrl
	runtime.controlLock.Unlock()
}

func (runtime *childRuntime) currentControl() *control.Connection {
	runtime.controlLock.RLock()
	ctrl := runtime.control
	runtime.controlLock.RUnlock()
	return ctrl
}

func (runtime *childRuntime) send(message protocol.Message) error {
	if message.Type == "terminal-state" || message.Type == "command-state" {
		if cmds := runtime.currentCommands(); cmds != nil {
			count := cmds.ActiveCount()
			message.CommandCount = &count
		}
	}
	ctrl := runtime.currentControl()
	if ctrl == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return ctrl.Write(message)
}

func (runtime *childRuntime) sendError(streamID string, message string) {
	_ = runtime.send(protocol.Message{Type: "stream-error", StreamID: streamID, Error: message})
}
