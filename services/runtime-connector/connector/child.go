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
)

var errActorForked = errors.New("native Actor identity changed")

type childOptions struct {
	preparation  *nativeProjectPreparation
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (Assignment, string, error)
}

type childRuntime struct {
	ctx            context.Context
	mu             sync.RWMutex
	assignment     Assignment
	epochCancel    context.CancelFunc
	preparation    *nativeProjectPreparation
	reloadMu       sync.Mutex
	control        *controlConnection
	httpClient     *http.Client
	streams        map[string]*wsStream
	httpCancels    map[string]context.CancelFunc
	agentMutations map[string]bool
	agentRequests  chan func()
	agentUncertain bool
	streamLock     sync.Mutex
	controlLock    sync.RWMutex
	processes      *processManager
	terminals      *terminalManager
	languages      *languageManager
	ssh            *sshManager
	commands       *commandManager
	files          *containerFileManager
}

func (runtime *childRuntime) currentAssignment() Assignment {
	runtime.mu.RLock()
	assignment := runtime.assignment
	runtime.mu.RUnlock()
	return assignment
}

func (runtime *childRuntime) setAssignment(assignment Assignment) {
	runtime.mu.Lock()
	runtime.assignment = assignment
	runtime.mu.Unlock()
}

func (runtime *childRuntime) currentProcesses() *processManager {
	runtime.mu.RLock()
	processes := runtime.processes
	runtime.mu.RUnlock()
	return processes
}

func (runtime *childRuntime) currentTerminals() *terminalManager {
	runtime.mu.RLock()
	terminals := runtime.terminals
	runtime.mu.RUnlock()
	return terminals
}

func (runtime *childRuntime) currentLanguages() *languageManager {
	runtime.mu.RLock()
	languages := runtime.languages
	runtime.mu.RUnlock()
	return languages
}

func (runtime *childRuntime) currentSSH() *sshManager {
	runtime.mu.RLock()
	ssh := runtime.ssh
	runtime.mu.RUnlock()
	return ssh
}

func (runtime *childRuntime) currentCommands() *commandManager {
	runtime.mu.RLock()
	commands := runtime.commands
	runtime.mu.RUnlock()
	return commands
}

func (runtime *childRuntime) currentFiles() *containerFileManager {
	runtime.mu.RLock()
	files := runtime.files
	runtime.mu.RUnlock()
	return files
}

func (runtime *childRuntime) helloMessage() Message {
	current := runtime.currentAssignment()
	message := Message{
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
	if commands := runtime.currentCommands(); commands != nil {
		commandCount := commands.ActiveCount()
		message.CommandCount = &commandCount
	}
	return message
}

func RunChild(ctx context.Context, assignment Assignment, token string) error {
	return runChild(ctx, assignment, token, childOptions{})
}

func runChild(ctx context.Context, assignment Assignment, token string, opts childOptions) error {
	ctx, cancelChild := context.WithCancel(ctx)
	defer cancelChild()
	if token == "" {
		return errors.New("Kabiro connector token is required")
	}
	resetStartupTimings()
	var backoff reconnectBackoff
	control := dialInitialControl(ctx, assignment, token, &backoff)
	if control == nil {
		return nil
	}
	fail := func(err error) error {
		if control != nil {
			_ = control.Write(Message{Type: "status", Phase: "failed", Error: err.Error()})
			_ = control.Close()
		}
		return err
	}
	output := io.Writer(os.Stdout)
	if assignment.EnvironmentVersion != nil {
		output = io.Discard
	}
	processes := newProcessManager(ctx, assignment, output)
	defer processes.StopAll()
	if !processes.Development() {
		// Development announces its independent Terminal immediately below.
		// Non-development Apps can take time to become healthy; publish their
		// real process state and output without claiming channel readiness.
		processes.Connect(control)
		defer processes.Connect(nil)
	}
	finishProcesses := startupPhase("process-start")
	processErr := processes.StartAll()
	finishProcesses()
	if processErr != nil {
		return fail(processErr)
	}
	finishReadiness := startupPhase("channel-readiness")
	readinessErr := waitForChannels(ctx, assignment, processes)
	finishReadiness()
	if readinessErr != nil {
		return fail(readinessErr)
	}
	processes.Supervise()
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
		processes:     processes,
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
		if control != nil {
			_ = control.Close()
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
		var forkBackoff reconnectBackoff
		for {
			nextAssignment, nextToken, forkErr := opts.onFork(ctx, newUID)
			if forkErr == nil {
				assignment = nextAssignment
				token = nextToken
				activeUID = newUID
				processes.Reconfigure(assignment)
				if err := runtime.applyAssignmentManagers(ctx, assignment, &sweepDone); err != nil {
					return err
				}
				if err := processes.StartAll(); err != nil {
					return err
				}
				if err := waitForChannels(ctx, assignment, processes); err != nil {
					return err
				}
				processes.Supervise()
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
		runtime.setControl(control)
		if err := control.Write(runtime.helloMessage()); err != nil {
			control.Close()
		} else {
			processes.Connect(control)
			if commands := runtime.currentCommands(); commands != nil {
				commands.Reconnect()
			}
			readErrors := make(chan error, 1)
			go func() { readErrors <- runtime.readLoop(ctx, control) }()
			select {
			case <-ctx.Done():
				processes.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				control.Close()
				return nil
			case err := <-processes.Fatal():
				processes.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				return fail(err)
			case err := <-readErrors:
				_ = err
				processes.Connect(nil)
				runtime.setControl(nil)
				runtime.disconnectStreams()
				_ = control.Close()
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-processes.Fatal():
			return err
		case <-time.After(250 * time.Millisecond):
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
			control, err = reconnectControlWithForkCheck(ctx, assignment, token, &backoff, processes.Fatal(), opts.readActorUID, activeUID)
			if errors.Is(err, errActorForked) {
				continue
			}
			if control == nil {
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

func initContainerFiles(ctx context.Context) (*containerFileManager, chan struct{}, error) {
	files, err := newContainerFileManager("/")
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
	processes := runtime.processes
	terminals := runtime.terminals
	commands := runtime.commands
	languages := runtime.languages
	ssh := runtime.ssh
	runtime.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if processes != nil {
		processes.StopAll()
	}
	if terminals != nil {
		terminals.CloseAll()
	}
	if commands != nil {
		commands.Close()
	}
	if languages != nil {
		languages.CloseAll()
	}
	if ssh != nil {
		ssh.CloseAll()
	}
}

func (runtime *childRuntime) applyAssignmentManagers(ctx context.Context, assignment Assignment, sweepDone *chan struct{}) error {
	epochCtx, epochCancel := context.WithCancel(ctx)
	epochSend := func(message Message) error {
		if epochCtx.Err() != nil {
			return epochCtx.Err()
		}
		return runtime.send(message)
	}
	commands := newCommandManager(epochCtx, assignment, epochSend)
	terminals := newTerminalManager(epochCtx, assignment, epochSend)
	languages := newLanguageManager(epochCtx, assignment, epochSend)
	processes := runtime.currentProcesses()
	var ssh *sshManager
	if processes != nil && processes.Development() {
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
		ssh, err = newSSHManager(epochCtx, assignment, epochSend)
		if err != nil {
			epochCancel()
			return errors.New("workspace SSH access could not initialize")
		}
	}
	runtime.mu.Lock()
	previousCancel := runtime.epochCancel
	runtime.assignment = assignment
	runtime.epochCancel = epochCancel
	runtime.commands = commands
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
	commands := runtime.commands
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
	if commands != nil {
		commands.Close()
	}
}

func dialInitialControl(ctx context.Context, assignment Assignment, token string, backoff *reconnectBackoff) *controlConnection {
	for {
		control, err := dialControl(ctx, assignment, "child", token)
		if err == nil {
			backoff.Reset()
			return control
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

func reconnectControlWithForkCheck(ctx context.Context, assignment Assignment, token string, backoff *reconnectBackoff, fatal <-chan error, readActorUID func() (string, error), activeUID string) (*controlConnection, error) {
	for {
		if readActorUID != nil && activeUID != "" {
			if uid, err := readActorUID(); err == nil && uid != "" && uid != activeUID {
				return nil, errActorForked
			}
		}
		control, err := dialControl(ctx, assignment, "child", token)
		if err == nil {
			backoff.Reset()
			return control, nil
		}
		select {
		case <-ctx.Done():
			return nil, nil
		case processErr := <-fatal:
			return nil, processErr
		case <-time.After(backoff.Next()):
		}
	}
}

func (runtime *childRuntime) readLoop(ctx context.Context, control *controlConnection) error {
	for {
		var message Message
		if err := control.Read(&message); err != nil {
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
			if err := runtime.send(Message{Type: "stream-error", StreamID: message.StreamID, Error: "unsupported message"}); err != nil {
				return err
			}
		}
	}
}

func (runtime *childRuntime) setControl(control *controlConnection) {
	runtime.controlLock.Lock()
	runtime.control = control
	runtime.controlLock.Unlock()
}

func (runtime *childRuntime) currentControl() *controlConnection {
	runtime.controlLock.RLock()
	control := runtime.control
	runtime.controlLock.RUnlock()
	return control
}

func (runtime *childRuntime) send(message Message) error {
	if message.Type == "terminal-state" || message.Type == "command-state" {
		if commands := runtime.currentCommands(); commands != nil {
			count := commands.ActiveCount()
			message.CommandCount = &count
		}
	}
	control := runtime.currentControl()
	if control == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return control.Write(message)
}

func (runtime *childRuntime) sendError(streamID string, message string) {
	_ = runtime.send(Message{Type: "stream-error", StreamID: streamID, Error: message})
}
