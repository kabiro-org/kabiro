package connector

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"kabiro.dev/services/runtime-connector/internal/commands"
	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/language"
	"kabiro.dev/services/runtime-connector/internal/processes"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/terminal"
)

type childManagers struct {
	epochCancel context.CancelFunc
	processes   *processes.Manager
	terminals   *terminal.Manager
	languages   *language.Manager
	ssh         *SSHManager
	commands    *commands.Manager
}

type childRuntime struct {
	ctx           context.Context
	cancel        context.CancelFunc
	mu            sync.RWMutex
	assignment    protocol.Assignment
	control       *control.Connection
	managers      childManagers
	channelsReady atomic.Bool
	httpClient    *http.Client
	streams       map[string]streamSink
	httpCancels   map[string]context.CancelFunc
	sourceBodies  map[string]*sourceBodyReader
	lazyStarting  map[string]*lazyStartWaiter
	streamLock    sync.Mutex
	gitWriteMu    sync.Mutex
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

func (rt *childRuntime) helloMessage(channelsReady bool) protocol.Message {
	cur, _, mgrs := rt.snapshot()
	var channels []protocol.Channel
	if cur.NativeSource() != nil {
		channels = append(channels, protocol.Channel{Name: "source", Kind: "source"})
	}
	if channelsReady {
		channels = append(channels, cur.Channels...)
	}
	msg := protocol.Message{
		Type: "hello", AttemptID: cur.RuntimeAttemptID, Generation: cur.Generation, Channels: channels,
	}
	if channelsReady {
		if mgrs.terminals != nil {
			obs := mgrs.terminals.Observation()
			msg.TerminalCount, msg.TerminalBusy, msg.TerminalRevision = obs.TerminalCount, obs.TerminalBusy, obs.TerminalRevision
		}
		if mgrs.commands != nil {
			n := mgrs.commands.ActiveCount()
			msg.CommandCount = &n
		}
	}
	return msg
}

func runConnector(ctx context.Context, assignment protocol.Assignment, token string, prep *nativeProjectPreparation, ready *atomic.Bool) error {
	ctx, cancelConn := context.WithCancel(ctx)
	defer cancelConn()
	if token == "" {
		return errors.New("Kabiro connector token is required")
	}
	hasSource := assignment.NativeSource() != nil
	procs := processes.NewManager(ctx, assignment)
	defer procs.StopAll()

	rt := &childRuntime{
		ctx: ctx, cancel: cancelConn, assignment: assignment,
		httpClient: &http.Client{
			Transport:     &http.Transport{ResponseHeaderTimeout: 120 * time.Second, MaxIdleConns: 128, MaxIdleConnsPerHost: 64},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		streams: map[string]streamSink{}, managers: childManagers{processes: procs},
	}
	rt.applyAssignmentManagers(ctx, assignment)

	startupErrCh := make(chan error, 1)
	go func() {
		if err := runPreparation(ctx, assignment, prep); err != nil {
			startupErrCh <- err
			return
		}
		if err := procs.StartAll(); err != nil {
			startupErrCh <- err
			return
		}
		if err := waitForChannels(ctx, assignment, procs); err != nil {
			startupErrCh <- err
			return
		}
		procs.Supervise()
		rt.channelsReady.Store(true)
		startupErrCh <- nil
	}()

	var backoff control.Backoff
	ctrl, _ := dialControl(ctx, assignment, token, &backoff, nil)
	if !hasSource {
		if err := <-startupErrCh; err != nil {
			if ctrl != nil {
				_ = ctrl.Write(protocol.Message{Type: "status", Phase: "failed", Error: err.Error()})
				_ = ctrl.Close()
			}
			rt.stopManagers()
			return err
		}
		startupErrCh = nil
	}
	if ctrl == nil {
		rt.stopManagers()
		return nil
	}

	watchDone := make(chan struct{})
	defer func() {
		if ready != nil {
			ready.Store(false)
		}
		cancelConn()
		rt.setControl(nil)
		if ctrl != nil {
			_ = ctrl.Close()
		}
		<-watchDone
		rt.stopManagers()
	}()
	go func() {
		defer close(watchDone)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if rt.channelsReady.Load() {
					if _, _, m := rt.snapshot(); m.terminals != nil {
						m.terminals.Publish()
					}
				}
			}
		}
	}()

	quickDisconnects := 0
	for {
		attemptStarted := time.Now()
		_, _, mgrs := rt.snapshot()
		channelsReady := rt.channelsReady.Load()
		if channelsReady && mgrs.languages != nil {
			mgrs.languages.Reconnect()
		}
		rt.setControl(ctrl)
		if err := ctrl.Write(rt.helloMessage(channelsReady)); err != nil {
			ctrl.Close()
		} else {
			if ready != nil {
				ready.Store(true)
			}
			readySent := channelsReady
			if channelsReady {
				procs.Connect(ctrl)
				if mgrs.commands != nil {
					mgrs.commands.Reconnect()
				}
			}
			readErrors := make(chan error, 1)
			go func() { readErrors <- rt.readLoop(ctx, ctrl) }()
			detach := func() {
				if ready != nil {
					ready.Store(false)
				}
				procs.Connect(nil)
				rt.setControl(nil)
				rt.disconnectStreams()
				_ = ctrl.Close()
			}
			disconnected := false
			for !disconnected {
				select {
				case <-ctx.Done():
					detach()
					return nil
				case err := <-startupErrCh:
					startupErrCh = nil
					if err != nil {
						_ = ctrl.Write(protocol.Message{Type: "status", Phase: "failed", Error: err.Error()})
						if !hasSource {
							detach()
							return err
						}
					} else if !readySent {
						readySent = true
						if err := ctrl.Write(rt.helloMessage(true)); err != nil {
							detach()
							disconnected = true
							continue
						}
						procs.Connect(ctrl)
						if mgrs.commands != nil {
							mgrs.commands.Reconnect()
						}
					}
				case err := <-procs.Fatal():
					_ = ctrl.Write(protocol.Message{Type: "status", Phase: "failed", Error: err.Error()})
					if !hasSource {
						detach()
						return err
					}
				case err := <-readErrors:
					_ = err
					detach()
					disconnected = true
				}
			}
		}
		if ctx.Err() != nil {
			return nil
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
			case <-time.After(50 * time.Millisecond):
			}
		}
		var fatal <-chan error
		if !hasSource {
			fatal = procs.Fatal()
		}
		var err error
		ctrl, err = dialControl(ctx, assignment, token, &backoff, fatal)
		if ctrl == nil {
			return err
		}
	}
}

func (rt *childRuntime) stopManagers() {
	rt.disconnectStreams()
	rt.mu.Lock()
	m := rt.managers
	rt.managers.epochCancel = nil
	rt.mu.Unlock()
	if m.epochCancel != nil {
		m.epochCancel()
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
	rt.assignment = assignment
	rt.managers = childManagers{
		epochCancel: epochCancel, processes: rt.managers.processes,
		terminals: terminal.NewManager(epochCtx, assignment, send, sendBin),
		languages: language.NewManager(epochCtx, assignment, send, sendBin),
		ssh:       ssh, commands: commands.NewManager(epochCtx, assignment, send),
	}
	rt.mu.Unlock()
}

func dialControl(ctx context.Context, assignment protocol.Assignment, token string, backoff *control.Backoff, fatal <-chan error) (*control.Connection, error) {
	for {
		if ctrl, err := control.Dial(ctx, assignment, token); err == nil {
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
		case "stop":
			_ = ctrl.Write(protocol.Message{Type: "status", Phase: "stopping"})
			if rt.cancel != nil {
				rt.cancel()
			}
			return nil
		case "http-request":
			rt.startHTTPRequest(ctx, msg)
		case "stream-data":
			rt.writeSourceBody(msg.StreamID, msg.RawData)
		case "stream-end":
			rt.endSourceBody(msg.StreamID)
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
