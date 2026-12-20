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
	"kabiro.dev/services/runtime-connector/internal/terminal"
)

var errActorForked = errors.New("native Actor identity changed")

type childOptions struct {
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (protocol.Assignment, string, error)
}

type childManagers struct {
	epochCancel context.CancelFunc
	processes   *processes.Manager
	terminals   *terminal.Manager
	languages   *language.Manager
	ssh         *SSHManager
	commands    *commands.Manager
}

type childRuntime struct {
	ctx          context.Context
	mu           sync.RWMutex
	assignment   protocol.Assignment
	control      *control.Connection
	managers     childManagers
	httpClient   *http.Client
	streams      map[string]streamSink
	httpCancels  map[string]context.CancelFunc
	lazyStarting map[string]*lazyStartWaiter
	streamLock   sync.Mutex
}

func (rt *childRuntime) snapshot() (protocol.Assignment, *control.Connection, childManagers) {
	rt.mu.RLock()
	a, ctrl, m := rt.assignment, rt.control, rt.managers
	rt.mu.RUnlock()
	return a, ctrl, m
}

func (rt *childRuntime) setControl(ctrl *control.Connection) {
	rt.mu.Lock()
	rt.control = ctrl
	rt.mu.Unlock()
}

func (rt *childRuntime) helloMessage() protocol.Message {
	cur, _, mgrs := rt.snapshot()
	msg := protocol.Message{Type: "hello", Role: "child", AttemptID: cur.RuntimeAttemptID, Generation: cur.Generation, Channels: cur.Channels}
	if mgrs.terminals != nil {
		obs := mgrs.terminals.Observation()
		msg.TerminalCount, msg.TerminalBusy, msg.TerminalRevision = obs.TerminalCount, obs.TerminalBusy, obs.TerminalRevision
	}
	if mgrs.commands != nil {
		n := mgrs.commands.ActiveCount()
		msg.CommandCount = &n
	}
	return msg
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
	ctrl, _ := dialChildControl(ctx, assignment, token, &backoff, nil, nil, "")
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
		procs.Connect(ctrl)
		defer procs.Connect(nil)
	}
	if processErr != nil {
		return fail(processErr)
	}
	if err := waitForChannels(ctx, assignment, procs); err != nil {
		return fail(err)
	}
	procs.Supervise()
	rt := &childRuntime{
		ctx: ctx, assignment: assignment,
		httpClient: &http.Client{
			Transport:     &http.Transport{ResponseHeaderTimeout: 120 * time.Second, MaxIdleConns: 128, MaxIdleConnsPerHost: 64},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		streams: map[string]streamSink{}, managers: childManagers{processes: procs},
	}
	watchDone := make(chan struct{})
	defer func() {
		cancelChild()
		rt.setControl(nil)
		if ctrl != nil {
			_ = ctrl.Close()
		}
		<-watchDone
		rt.stopManagers(false)
	}()
	rt.applyAssignmentManagers(ctx, assignment)
	go func() {
		defer close(watchDone)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if _, _, m := rt.snapshot(); m.terminals != nil {
					m.terminals.Publish()
				}
			}
		}
	}()
	activeUID := assignment.NativeActorUID()
	reconcileFork := func(newUID string) error {
		rt.stopManagers(true)
		var forkBackoff control.Backoff
		for {
			if nextA, nextTok, forkErr := opts.onFork(ctx, newUID); forkErr == nil {
				assignment, token, activeUID = nextA, nextTok, newUID
				procs.Reconfigure(assignment)
				rt.applyAssignmentManagers(ctx, assignment)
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
		_, _, mgrs := rt.snapshot()
		if mgrs.languages != nil {
			mgrs.languages.Reconnect()
		}
		rt.setControl(ctrl)
		if err := ctrl.Write(rt.helloMessage()); err != nil {
			ctrl.Close()
		} else {
			procs.Connect(ctrl)
			if mgrs.commands != nil {
				mgrs.commands.Reconnect()
			}
			readErrors := make(chan error, 1)
			go func() { readErrors <- rt.readLoop(ctx, ctrl) }()
			detach := func(closeCtrl bool) {
				procs.Connect(nil)
				rt.setControl(nil)
				rt.disconnectStreams()
				if closeCtrl {
					_ = ctrl.Close()
				}
			}
			select {
			case <-ctx.Done():
				detach(true)
				return nil
			case err := <-procs.Fatal():
				detach(false)
				return fail(err)
			case err := <-readErrors:
				_ = err
				detach(true)
			}
		}
		if time.Since(attemptStarted) < 100*time.Millisecond {
			quickDisconnects++
		} else {
			quickDisconnects = 0
		}
		var pause <-chan time.Time
		if quickDisconnects > 1 {
			pause = time.After(50 * time.Millisecond)
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-procs.Fatal():
			return err
		case <-pause:
		default:
			if pause != nil {
				select {
				case <-ctx.Done():
					return nil
				case err := <-procs.Fatal():
					return err
				case <-pause:
				}
			}
		}
		for {
			if opts.readActorUID != nil && opts.onFork != nil {
				if uid, err := opts.readActorUID(); err == nil && uid != "" && uid != activeUID {
					if err := reconcileFork(uid); err != nil {
						return err
					}
					if ctx.Err() != nil {
						return nil
					}
				}
			}
			var err error
			ctrl, err = dialChildControl(ctx, assignment, token, &backoff, procs.Fatal(), opts.readActorUID, activeUID)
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

func (rt *childRuntime) stopManagers(stopProcesses bool) {
	rt.disconnectStreams()
	rt.mu.Lock()
	m := rt.managers
	rt.managers.epochCancel = nil
	rt.mu.Unlock()
	if m.epochCancel != nil {
		m.epochCancel()
	}
	if stopProcesses && m.processes != nil {
		m.processes.StopAll()
	}
	if m.terminals != nil {
		m.terminals.CloseAll()
	}
	if m.commands != nil {
		m.commands.Close()
	}
	if m.languages != nil {
		m.languages.CloseAll()
	}
	if m.ssh != nil {
		m.ssh.CloseAll()
	}
}

func (rt *childRuntime) applyAssignmentManagers(ctx context.Context, assignment protocol.Assignment) {
	epochCtx, epochCancel := context.WithCancel(ctx)
	send := func(msg protocol.Message) error {
		if epochCtx.Err() != nil {
			return epochCtx.Err()
		}
		return rt.send(msg)
	}
	sendBin := func(op, flags byte, id string, payload []byte) error {
		if epochCtx.Err() != nil {
			return epochCtx.Err()
		}
		return rt.sendBinary(op, flags, id, payload)
	}
	_, _, cur := rt.snapshot()
	var ssh *SSHManager
	if cur.processes != nil && cur.processes.Development() {
		ssh = NewSSHManager(epochCtx, assignment, send, sendBin)
	}
	rt.mu.Lock()
	prev := rt.managers.epochCancel
	rt.assignment = assignment
	rt.managers = childManagers{
		epochCancel: epochCancel, processes: rt.managers.processes,
		terminals: terminal.NewManager(epochCtx, assignment, send, sendBin),
		languages: language.NewManager(epochCtx, assignment, send, sendBin),
		ssh:       ssh, commands: commands.NewManager(epochCtx, assignment, send),
	}
	rt.mu.Unlock()
	if prev != nil {
		prev()
	}
}

func dialChildControl(ctx context.Context, assignment protocol.Assignment, token string, backoff *control.Backoff, fatal <-chan error, readActorUID func() (string, error), activeUID string) (*control.Connection, error) {
	for {
		if readActorUID != nil && activeUID != "" {
			if uid, err := readActorUID(); err == nil && uid != "" && uid != activeUID {
				return nil, errActorForked
			}
		}
		if ctrl, err := control.Dial(ctx, assignment, "child", token); err == nil {
			backoff.Reset()
			return ctrl, nil
		}
		wake, fatalErr := control.SleepWithWakeDetection(ctx, backoff.Next(), fatal)
		if fatalErr != nil || ctx.Err() != nil {
			return nil, fatalErr
		}
		if wake {
			backoff.Reset()
		}
	}
}

func (rt *childRuntime) readLoop(ctx context.Context, ctrl *control.Connection) error {
	for {
		var msg protocol.Message
		if err := ctrl.Read(&msg); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("read Kabiro control message: %w", err)
		}
		switch msg.Type {
		case "http-request":
			rt.startHTTPRequest(ctx, msg)
		case "websocket-open":
			go rt.openWebSocket(ctx, msg)
		case "websocket-message":
			rt.writeWebSocket(msg)
		case "stream-close":
			rt.closeStream(msg.StreamID)
		case "operation-request":
			go rt.handleOperation(msg)
		default:
			if err := rt.send(protocol.Message{Type: "stream-error", StreamID: msg.StreamID, Error: "unsupported message"}); err != nil {
				return err
			}
		}
	}
}

func (rt *childRuntime) send(msg protocol.Message) error {
	_, ctrl, mgrs := rt.snapshot()
	if (msg.Type == "terminal-state" || msg.Type == "command-state") && mgrs.commands != nil {
		count := mgrs.commands.ActiveCount()
		msg.CommandCount = &count
	}
	if ctrl == nil {
		return errors.New("Kabiro control connection is unavailable")
	}
	return ctrl.Write(msg)
}

func (rt *childRuntime) sendError(streamID, msg string) {
	_ = rt.send(protocol.Message{Type: "stream-error", StreamID: streamID, Error: msg})
}
