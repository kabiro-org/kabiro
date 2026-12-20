// The concrete native cold entrypoint. No saved commands or model work are read.
package connector

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
	"kabiro.dev/services/runtime-connector/internal/trust"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type dynamicBootstrap struct {
	Version           int    `json:"version"`
	ProjectID         string `json:"projectId"`
	ControlURL        string `json:"controlUrl"`
	BootstrapToken    string `json:"bootstrapToken"`
	KabiroCA          string `json:"kabiroCA"`
	WorkspaceFolder   string `json:"workspaceFolder"`
	ConnectorStateDir string `json:"connectorStateDir"`
}

type runtimeBootstrapResponse struct {
	AttemptID   string                        `json:"attemptId"`
	Generation  uint64                        `json:"generation"`
	ParentToken string                        `json:"parentToken"`
	Assignment  protocol.Assignment           `json:"assignment"`
	Source      workspacefiles.Initialization `json:"source"`
}

func decodeSubstrateBootstrap(text string) (dynamicBootstrap, error) {
	b, err := protocol.DecodeStrictJSON[dynamicBootstrap](strings.NewReader(text))
	if err != nil || b.Version != 2 || b.ProjectID == "" || b.BootstrapToken == "" ||
		b.WorkspaceFolder != "/var/lib/kabiro/source/project" || b.ConnectorStateDir != trust.BootstrapStateDirectory {
		return dynamicBootstrap{}, errors.New("invalid native bootstrap assignment")
	}
	if _, err := controlHTTPOrigin(b.ControlURL); err != nil {
		return dynamicBootstrap{}, errors.New("invalid native bootstrap control URL")
	}
	return b, nil
}

func fetchRuntimeBootstrap(ctx context.Context, cfg dynamicBootstrap, actorUID string, client *http.Client) (runtimeBootstrapResponse, error) {
	res, err := fetchControlJSON[runtimeBootstrapResponse](ctx, client, cfg.ControlURL, "/internal/runtime-bootstrap", map[string]string{
		"Authorization": "Bearer " + cfg.BootstrapToken, "X-Kabiro-Project-ID": cfg.ProjectID, "X-Kabiro-Runtime-Actor-UID": actorUID,
	}, "native bootstrap")
	if err != nil {
		return runtimeBootstrapResponse{}, err
	}
	if err := res.Assignment.Validate(); err != nil {
		return runtimeBootstrapResponse{}, err
	}
	if res.AttemptID == "" || res.Generation == 0 || res.ParentToken == "" {
		return runtimeBootstrapResponse{}, errors.New("native bootstrap attempt identity is invalid")
	}
	return res, nil
}

func readSavedActorUID(stateDir string) string {
	b, err := os.ReadFile(filepath.Join(stateDir, "active-actor-uid"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func writeSavedActorUID(stateDir, uid string) error {
	return procutil.WriteFileAtomic(filepath.Join(stateDir, "active-actor-uid"), []byte(uid+"\n"), 0600)
}

// nativeSourceOwner serves the canonical checkout in-process inside kabiro-control.
type nativeSourceOwner struct {
	mu          sync.RWMutex
	service     protocol.SourceHandler
	stop        func()
	start       func(workspaceID string, epoch uint64) (protocol.SourceHandler, func(), error)
	workspaceID string
	ready       atomic.Bool
	epoch       atomic.Uint64
}

func (o *nativeSourceOwner) Handle(ctx context.Context, req protocol.SourceRequest, w http.ResponseWriter) {
	o.mu.RLock()
	svc, ready := o.service, o.ready.Load()
	o.mu.RUnlock()
	if !ready || svc == nil {
		http.Error(w, "Native Source is unavailable", http.StatusServiceUnavailable)
		return
	}
	svc(ctx, req, w)
}

func (o *nativeSourceOwner) Rebind(workspaceID string, epoch uint64) error {
	if !protocol.IdentityPattern.MatchString(workspaceID) || epoch == 0 {
		return errors.New("native Source rebind identity is invalid")
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.start != nil {
		o.ready.Store(false)
		if o.stop != nil {
			o.stop()
			o.stop = nil
		}
		o.service = nil
		svc, stop, err := o.start(workspaceID, epoch)
		if err != nil {
			return err
		}
		o.service, o.stop = svc, stop
		o.ready.Store(true)
	}
	o.workspaceID = workspaceID
	o.epoch.Store(epoch)
	return nil
}

func (o *nativeSourceOwner) close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.ready.Store(false)
	if o.stop != nil {
		o.stop()
		o.stop = nil
	}
}

func startNativeSource(workspaceID string, _ uint64) (protocol.SourceHandler, func(), error) {
	source, err := workspacefiles.Open("/var/lib/kabiro/source/project")
	if err != nil {
		return nil, nil, errors.New("native canonical Source is unavailable")
	}
	svc, err := workspacefiles.NewService(source, workspaceID)
	if err != nil {
		_ = source.Close()
		return nil, nil, err
	}
	return svc.Handle, func() { svc.Revoke(); _ = source.Close() }, nil
}

type nativeControllerOptions struct {
	readyzAddr   string
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (runtimeBootstrapResponse, error)
	reconcile    func(ctx context.Context, checkout string, source workspacefiles.Initialization) error
	recordUID    func(uid string) error
}

func selectNativeBootstrapTrust(workspaceFolder, connectorStateDir, kabiroCA string) (string, []byte, error) {
	if workspaceFolder != "/var/lib/kabiro/source/project" || connectorStateDir != trust.BootstrapStateDirectory {
		return "", nil, errors.New("native bootstrap trust requires its fixed private paths")
	}
	bundle, err := os.ReadFile(trust.BootstrapTrustProjection)
	if err != nil {
		return "", nil, errors.New("native trust projection is unavailable")
	}
	return trust.PrepareBootstrapTrustBundle(trust.BootstrapStateDirectory, bundle, kabiroCA)
}

func RunSubstrateParent(ctx context.Context) error {
	text := os.Getenv("KABIRO_SUBSTRATE_BOOTSTRAP")
	if err := os.Unsetenv("KABIRO_SUBSTRATE_BOOTSTRAP"); err != nil {
		return err
	}
	procutil.StartPID1ZombieReaper(ctx)
	cfg, err := decodeSubstrateBootstrap(text)
	if err != nil {
		return err
	}
	actorUID, err := readNativeActorUID()
	if err != nil {
		return errors.New("native Actor UID is unavailable")
	}
	if err := os.Setenv("KABIRO_SUBSTRATE_ACTOR_UID", actorUID); err != nil {
		return err
	}
	if err := workspacefiles.ValidateActorSourceIdentity("/var/lib/kabiro/source"); err != nil {
		return err
	}
	for p, mode := range map[string]os.FileMode{
		trust.BootstrapStateDirectory: 0700, "/var/lib/kabiro/source": 0755,
		trust.ProjectTrustDirectory: 0755, skills.ControlDirectory: 0755,
	} {
		var st unix.Stat_t
		if unix.Lstat(p, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Uid != 0 || st.Gid != 0 {
			return errors.New("native controller volume owner is unavailable")
		}
		if err := os.Chmod(p, mode); err != nil {
			return err
		}
	}
	ca, caBytes, err := selectNativeBootstrapTrust(cfg.WorkspaceFolder, cfg.ConnectorStateDir, cfg.KabiroCA)
	if err != nil {
		return err
	}
	for _, name := range []string{"SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "KABIRO_CONNECTOR_CA_FILE"} {
		if err := os.Setenv(name, ca); err != nil {
			return err
		}
	}
	var dirSt unix.Stat_t
	if unix.Lstat(trust.ProjectTrustDirectory, &dirSt) != nil || dirSt.Mode&unix.S_IFMT != unix.S_IFDIR || dirSt.Uid != 0 || dirSt.Gid != 0 || dirSt.Mode&0022 != 0 {
		return errors.New("native public trust volume owner is invalid")
	}
	if len(caBytes) == 0 {
		return errors.New("native public trust bytes are invalid")
	}
	if err := procutil.WriteFileAtomic(trust.ProjectTrustFile, caBytes, 0644); err != nil {
		return err
	}
	tlsConfig, err := control.TLSConfig()
	if err != nil {
		return err
	}
	bootstrapClient := newControlHTTPClient(tlsConfig)
	fetchCtx, cancelFetch := context.WithTimeout(ctx, 3*time.Minute)
	resp, err := fetchRuntimeBootstrap(fetchCtx, cfg, actorUID, bootstrapClient)
	cancelFetch()
	if err != nil {
		return err
	}
	assignment, sourceInit, parentToken := resp.Assignment, resp.Source, resp.ParentToken
	initCtx, cancelInit := context.WithTimeout(ctx, 120*time.Second)
	_, checkoutStatErr := os.Lstat("/var/lib/kabiro/source/project")
	savedUID := readSavedActorUID(cfg.ConnectorStateDir)
	if checkoutStatErr == nil && savedUID != "" && savedUID != actorUID {
		err = workspacefiles.ReconcileForkedCheckout(initCtx, "/var/lib/kabiro/source/project", sourceInit)
	} else {
		err = workspacefiles.InitializeActor(initCtx, "/var/lib/kabiro/source", sourceInit)
	}
	cancelInit()
	if err != nil {
		return err
	}
	if err := writeSavedActorUID(cfg.ConnectorStateDir, actorUID); err != nil {
		return err
	}
	handler, closeSource, err := startNativeSource(sourceInit.WorkspaceID, assignment.Generation)
	if err != nil {
		return err
	}
	owner := &nativeSourceOwner{service: handler, stop: closeSource, start: startNativeSource, workspaceID: sourceInit.WorkspaceID}
	owner.epoch.Store(assignment.Generation)
	owner.ready.Store(true)
	defer owner.close()
	assignment.SetNativeSource(owner.Handle)
	assignment.SetNativeActorUID(actorUID)

	return runNativeControllerWithOptions(ctx, assignment, parentToken, owner, nativeControllerOptions{
		readActorUID: readNativeActorUID,
		onFork: func(forkCtx context.Context, newUID string) (runtimeBootstrapResponse, error) {
			fCtx, cancel := context.WithTimeout(forkCtx, 3*time.Minute)
			defer cancel()
			r, err := fetchRuntimeBootstrap(fCtx, cfg, newUID, bootstrapClient)
			if err == nil {
				_ = os.Setenv("KABIRO_SUBSTRATE_ACTOR_UID", newUID)
			}
			return r, err
		},
		reconcile: workspacefiles.ReconcileForkedCheckout,
		recordUID: func(uid string) error { return writeSavedActorUID(cfg.ConnectorStateDir, uid) },
	})
}

func runNativeControllerWithOptions(ctx context.Context, assignment protocol.Assignment, token string, source *nativeSourceOwner, opts nativeControllerOptions) error {
	var ready atomic.Bool
	addr := opts.readyzAddr
	if addr == "" {
		addr = ":18081"
	}
	server := &http.Server{Addr: addr, ReadHeaderTimeout: time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet || r.URL.Path != "/readyz" || !ready.Load() || source == nil || !source.ready.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
		})}
	listener, err := net.Listen("tcp4", server.Addr)
	if err != nil {
		return errors.New("native controller readiness listener is unavailable")
	}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()
	defer context.AfterFunc(ctx, func() { _ = server.Close() })()

	var currentAssignment atomic.Pointer[protocol.Assignment]
	aCopy := assignment
	currentAssignment.Store(&aCopy)

	handle := func(ctx context.Context, msg protocol.Message) protocol.Message {
		switch msg.Action {
		case "skills-install", "workspace-git", "git-prepare-commit", "git-prepare-integration", "git-push":
			return handleParentOperation(ctx, *currentAssignment.Load(), msg)
		default:
			return protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action,
				Error: "operation requires its native Work or isolated browser owner"}
		}
	}
	opCtx, cancelOps := context.WithCancel(ctx)
	var inspectionWG sync.WaitGroup
	inspectionSlots := make(chan struct{}, procutil.ParentOperationQueueLimit)
	defer func() { cancelOps(); inspectionWG.Wait() }()
	operations := startParentOperations(opCtx, handle)
	defer operations.stop()

	activeUID, reconcile := assignment.NativeActorUID(), opts.reconcile
	if reconcile == nil {
		reconcile = workspacefiles.ReconcileForkedCheckout
	}

	var backoff control.Backoff
	sleepBackoff := func() bool {
		if wake, _ := control.SleepWithWakeDetection(ctx, backoff.Next(), nil); wake {
			backoff.Reset()
		}
		return ctx.Err() != nil
	}
	for ctx.Err() == nil {
		if opts.readActorUID != nil && opts.onFork != nil {
			if uid, uidErr := opts.readActorUID(); uidErr == nil && uid != "" && uid != activeUID {
				resp, forkErr := opts.onFork(ctx, uid)
				if forkErr == nil {
					rCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
					forkErr = reconcile(rCtx, resp.Assignment.WorkspaceFolder, resp.Source)
					cancel()
				}
				if forkErr == nil && source != nil {
					forkErr = source.Rebind(resp.Source.WorkspaceID, resp.Assignment.Generation)
				}
				if forkErr == nil && opts.recordUID != nil {
					forkErr = opts.recordUID(uid)
				}
				if forkErr != nil {
					if sleepBackoff() {
						return nil
					}
					continue
				}
				resp.Assignment.SetNativeSource(source.Handle)
				resp.Assignment.SetNativeActorUID(uid)
				next := resp.Assignment
				currentAssignment.Store(&next)
				assignment, token, activeUID = next, resp.ParentToken, uid
				backoff.Reset()
			}
		}

		controlConn, err := control.Dial(ctx, assignment, "parent", token)
		if err != nil {
			if sleepBackoff() {
				return nil
			}
			continue
		}
		connCtx, cancelConn := context.WithCancel(ctx)
		var sourceStreams *control.ParentSourceStreams
		if h := assignment.NativeSource(); h != nil {
			sourceStreams = control.NewParentSourceStreams(h)
		}
		closeOnCancel := context.AfterFunc(ctx, func() { _ = controlConn.Close() })
		hello := protocol.Message{Type: "hello", Role: "parent", AttemptID: assignment.RuntimeAttemptID, Generation: assignment.Generation}
		if source != nil && source.ready.Load() {
			hello.Channels = control.ParentChannels(assignment)
		}
		err = controlConn.Write(hello)
		if err == nil {
			err = controlConn.Write(protocol.Message{Type: "status", Phase: "child-started"})
		}
		ready.Store(err == nil)
		backoff.Reset()
		for err == nil {
			var msg protocol.Message
			if err = controlConn.Read(&msg); err != nil {
				break
			}
			switch msg.Type {
			case "stop":
				_ = controlConn.Write(protocol.Message{Type: "status", Phase: "stopping"})
				ready.Store(false)
				cancelConn()
				closeOnCancel()
				controlConn.Close()
				return nil
			case "http-request":
				if sourceStreams != nil {
					sourceStreams.Start(connCtx, controlConn, msg)
				}
			case "stream-data":
				if sourceStreams != nil {
					sourceStreams.WriteBody(msg.StreamID, msg.RawData)
				}
			case "stream-end":
				if sourceStreams != nil {
					sourceStreams.EndBody(msg.StreamID)
				}
			case "stream-close":
				if sourceStreams != nil {
					sourceStreams.Close(msg.StreamID)
				}
			case "operation-request":
				if msg.Action == "browser-inspection" {
					select {
					case inspectionSlots <- struct{}{}:
						inspectionWG.Go(func() {
							defer func() { <-inspectionSlots }()
							if controlConn.Write(handleNativeBrowserInspection(opCtx, *currentAssignment.Load(), source, msg)) != nil {
								controlConn.Close()
							}
						})
					default:
						_ = controlConn.Write(protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: "native controller operation queue is full"})
					}
					break
				}
				if !operations.submit(controlConn, msg) {
					_ = controlConn.Write(protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action, Error: "native controller operation queue is full"})
				}
			}
		}
		ready.Store(false)
		cancelConn()
		if sourceStreams != nil {
			sourceStreams.CloseAll()
		}
		closeOnCancel()
		controlConn.Close()
	}
	return nil
}

func handleNativeBrowserInspection(ctx context.Context, assignment protocol.Assignment, source *nativeSourceOwner, msg protocol.Message) protocol.Message {
	resp := protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action}
	scope, app, err := browser.DecodeInspectionRequest(msg, assignment)
	if err == nil && source == nil {
		err = errors.New("browser inspection native Source is unavailable")
	}
	if err == nil {
		source.mu.RLock()
		ready := source.ready.Load()
		source.mu.RUnlock()
		if !ready {
			err = errors.New("browser inspection native Source is unavailable")
		}
	}
	if err == nil {
		bounded, cancel := context.WithDeadline(ctx, scope.ExpiresAt)
		defer cancel()
		if inspection, e := readBrowserCheckoutContext(bounded, assignment, scope, app); e == nil {
			var data []byte
			data, err = json.Marshal(inspection)
			resp.Data = string(data)
		} else {
			err = e
		}
	}
	resp.Error = protocol.ErrorText(err)
	return resp
}
