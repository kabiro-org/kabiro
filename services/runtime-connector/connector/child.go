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
	assignment     Assignment
	assignmentLock sync.RWMutex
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
	runtime.assignmentLock.RLock()
	assignment := runtime.assignment
	runtime.assignmentLock.RUnlock()
	return assignment
}

func (runtime *childRuntime) setAssignment(assignment Assignment) {
	runtime.assignmentLock.Lock()
	runtime.assignment = assignment
	runtime.assignmentLock.Unlock()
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
	runtime.commands = newCommandManager(ctx, assignment, runtime.send)
	if processes.Development() {
		var err error
		sweepDone, err = runtime.initDevelopment(ctx, assignment)
		if err != nil {
			return fail(err)
		}
	}
	runtime.terminals = newTerminalManager(ctx, assignment, runtime.send)
	watchDone = make(chan struct{})
	go func() {
		defer close(watchDone)
		runtime.terminals.Watch()
	}()
	runtime.languages = newLanguageManager(ctx, assignment, runtime.send)
	activeUID := assignment.NativeActorUID()
	reconcileFork := func(newUID string) error {
		processes.StopAll()
		var forkBackoff reconnectBackoff
		for {
			nextAssignment, nextToken, forkErr := opts.onFork(ctx, newUID)
			if forkErr == nil {
				assignment = nextAssignment
				token = nextToken
				activeUID = newUID
				runtime.setAssignment(assignment)
				processes.Reconfigure(assignment)
				if processes.Development() && runtime.files == nil {
					var devErr error
					sweepDone, devErr = runtime.initDevelopment(ctx, assignment)
					if devErr != nil {
						return devErr
					}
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
		runtime.languages.Reconnect()
		runtime.setControl(control)
		current := runtime.currentAssignment()
		terminals := runtime.terminals.Observation()
		commandCount := runtime.commands.ActiveCount()
		if err := control.Write(Message{
			Type:             "hello",
			Role:             "child",
			AttemptID:        current.RuntimeAttemptID,
			Generation:       current.Generation,
			Channels:         current.Channels,
			TerminalCount:    terminals.TerminalCount,
			TerminalBusy:     terminals.TerminalBusy,
			TerminalRevision: terminals.TerminalRevision,
			CommandCount:     &commandCount,
		}); err != nil {
			control.Close()
		} else {
			processes.Connect(control)
			runtime.commands.Reconnect()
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

func (runtime *childRuntime) initDevelopment(ctx context.Context, assignment Assignment) (chan struct{}, error) {
	var err error
	runtime.files, err = newContainerFileManager("/")
	if err != nil {
		return nil, errors.New("container file access could not initialize")
	}
	runtime.ssh, err = newSSHManager(ctx, assignment, runtime.send)
	if err != nil {
		return nil, errors.New("workspace SSH access could not initialize")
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
				runtime.files.Sweep()
			}
		}
	}()
	return sweepDone, nil
}

func (runtime *childRuntime) closeResources() {
	runtime.disconnectStreams()
	if runtime.languages != nil {
		runtime.languages.CloseAll()
	}
	if runtime.terminals != nil {
		runtime.terminals.CloseAll()
	}
	if runtime.ssh != nil {
		runtime.ssh.CloseAll()
	}
	if runtime.files != nil {
		runtime.files.Close()
	}
	if runtime.commands != nil {
		runtime.commands.Close()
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
				} else {
					go runtime.languages.Attach(message)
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

func (runtime *childRuntime) send(message Message) error {
	if (message.Type == "terminal-state" || message.Type == "command-state") && runtime.commands != nil {
		count := runtime.commands.ActiveCount()
		message.CommandCount = &count
	}
	runtime.controlLock.RLock()
	control := runtime.control
	runtime.controlLock.RUnlock()
	if control == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return control.Write(message)
}

func (runtime *childRuntime) sendError(streamID string, message string) {
	_ = runtime.send(Message{Type: "stream-error", StreamID: streamID, Error: message})
}
