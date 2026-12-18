// The concrete native cold entrypoint. No saved commands or model work are read.
package connector

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"strconv"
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

// nativeSourceOwner serves the canonical checkout in-process inside the trusted
// kabiro-control container. Project code runs in the separate untrusted work
// container and never sees control credentials or this handler.
type nativeSourceOwner struct {
	mu          sync.RWMutex
	service     http.Handler
	stop        func()
	start       func(workspaceID string, epoch uint64) (http.Handler, func(), error)
	workspaceID string
	ready       atomic.Bool
	epoch       atomic.Uint64
}

func (owner *nativeSourceOwner) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	owner.mu.RLock()
	service := owner.service
	ready := owner.ready.Load()
	owner.mu.RUnlock()
	if !ready || service == nil {
		http.Error(w, "Native Source is unavailable", http.StatusServiceUnavailable)
		return
	}
	service.ServeHTTP(w, r)
}

func (owner *nativeSourceOwner) Rebind(workspaceID string, epoch uint64) error {
	if !protocol.IdentityPattern.MatchString(workspaceID) || epoch == 0 {
		return errors.New("native Source rebind identity is invalid")
	}
	owner.mu.Lock()
	defer owner.mu.Unlock()
	if owner.start != nil {
		owner.ready.Store(false)
		if owner.stop != nil {
			owner.stop()
			owner.stop = nil
		}
		owner.service = nil
		service, stop, err := owner.start(workspaceID, epoch)
		if err != nil {
			return err
		}
		owner.service, owner.stop = service, stop
		owner.workspaceID = workspaceID
		owner.epoch.Store(epoch)
		owner.ready.Store(true)
		return nil
	}
	owner.workspaceID = workspaceID
	owner.epoch.Store(epoch)
	return nil
}

func (owner *nativeSourceOwner) close() {
	owner.mu.Lock()
	defer owner.mu.Unlock()
	owner.ready.Store(false)
	if owner.stop != nil {
		owner.stop()
		owner.stop = nil
	}
}

func startNativeSource(workspaceID string, epoch uint64) (http.Handler, func(), error) {
	source, err := workspacefiles.Open("/var/lib/kabiro/source/project")
	if err != nil {
		return nil, nil, errors.New("native canonical Source is unavailable")
	}
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		_ = source.Close()
		return nil, nil, errors.New("native Source identity is unavailable")
	}
	access := workspacefiles.Access{
		WorkspaceID: workspaceID,
		ServiceID:   "source-" + strings.ReplaceAll(workspaceID, "-", ""),
		Epoch:       epoch,
		Token:       hex.EncodeToString(token[:]),
	}
	svc, err := workspacefiles.NewService(source, access)
	if err != nil {
		_ = source.Close()
		return nil, nil, err
	}
	epochHeader := strconv.FormatUint(access.Epoch, 10)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+access.Token)
		r.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
		r.Header.Set("X-Kabiro-Source-Epoch", epochHeader)
		svc.ServeHTTP(w, r)
	})
	cleanup := func() {
		svc.Revoke()
		_ = source.Close()
	}
	return handler, cleanup, nil
}

type nativeControllerOptions struct {
	readyzAddr   string
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (runtimeBootstrapResponse, error)
	reconcile    func(ctx context.Context, checkout string, source workspacefiles.Initialization) error
	recordUID    func(uid string) error
}

func selectNativeBootstrapTrust(workspaceFolder, connectorStateDir, kabiroCA string) (string, []byte, error) {
	if workspaceFolder != "/var/lib/kabiro/source/project" ||
		connectorStateDir != trust.BootstrapStateDirectory {
		return "", nil, errors.New("native bootstrap trust requires its fixed private paths")
	}
	// Always read the native projection, never ambient SSL_CERT_FILE or a
	// retained combined bundle. A cold boot must not accumulate old Kabiro CAs.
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
	for path, mode := range map[string]os.FileMode{
		trust.BootstrapStateDirectory: 0700,
		"/var/lib/kabiro/source":      0755,
		trust.ProjectTrustDirectory:   0755,
		skills.ControlDirectory:       0755,
	} {
		var state unix.Stat_t
		if unix.Lstat(path, &state) != nil || state.Mode&unix.S_IFMT != unix.S_IFDIR ||
			state.Uid != 0 || state.Gid != 0 {
			return errors.New("native controller volume owner is unavailable")
		}
		// Native durable directories may initially be world-writable. Tighten
		// only these fixed, root-owned Kabiro mounts before any entry grant.
		if err := os.Chmod(path, mode); err != nil {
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
	if err := publishNativeProjectTrust(caBytes); err != nil {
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
		// Rootfs-snapshot SourceTag fork: existing checkout came from another Actor UID.
		err = workspacefiles.ReconcileForkedCheckout(initCtx, "/var/lib/kabiro/source/project", sourceInit)
	} else {
		// Cold boot (checkout absent) or same-actor resume (keeps dirty worktree untouched).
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
	owner := &nativeSourceOwner{
		service:     handler,
		stop:        closeSource,
		start:       startNativeSource,
		workspaceID: sourceInit.WorkspaceID,
	}
	owner.epoch.Store(assignment.Generation)
	owner.ready.Store(true)
	defer owner.close()
	assignment.SetNativeSource(owner)
	assignment.SetNativeActorUID(actorUID)

	opts := nativeControllerOptions{
		readActorUID: readNativeActorUID,
		onFork: func(forkCtx context.Context, newUID string) (runtimeBootstrapResponse, error) {
			fetchCtx, cancelFetch := context.WithTimeout(forkCtx, 3*time.Minute)
			defer cancelFetch()
			resp, fetchErr := fetchRuntimeBootstrap(fetchCtx, cfg, newUID, bootstrapClient)
			if fetchErr != nil {
				return runtimeBootstrapResponse{}, fetchErr
			}
			_ = os.Setenv("KABIRO_SUBSTRATE_ACTOR_UID", newUID)
			return resp, nil
		},
		reconcile: workspacefiles.ReconcileForkedCheckout,
		recordUID: func(uid string) error {
			return writeSavedActorUID(cfg.ConnectorStateDir, uid)
		},
	}
	return runNativeControllerWithOptions(ctx, assignment, parentToken, owner, opts)
}

func publishNativeProjectTrust(content []byte) error {
	var directory unix.Stat_t
	if unix.Lstat(trust.ProjectTrustDirectory, &directory) != nil ||
		directory.Mode&unix.S_IFMT != unix.S_IFDIR || directory.Uid != 0 ||
		directory.Gid != 0 || directory.Mode&0022 != 0 {
		return errors.New("native public trust volume owner is invalid")
	}
	if len(content) == 0 {
		return errors.New("native public trust bytes are invalid")
	}
	return procutil.WriteFileAtomic(trust.ProjectTrustFile, content, 0644)
}

// Only Kabiro control and Source operations live here. Substrate owns Project
// containers; this process never starts, supervises or stops a container daemon.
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
	stop := context.AfterFunc(ctx, func() { _ = server.Close() })
	defer stop()

	var assignmentMu sync.RWMutex
	currentAssignment := assignment
	getAssignment := func() protocol.Assignment {
		assignmentMu.RLock()
		cur := currentAssignment
		assignmentMu.RUnlock()
		return cur
	}
	setAssignment := func(next protocol.Assignment) {
		assignmentMu.Lock()
		currentAssignment = next
		assignmentMu.Unlock()
	}

	handle := func(ctx context.Context, message protocol.Message) protocol.Message {
		cur := getAssignment()
		switch message.Action {
		case "skills-install", "workspace-git", "git-prepare-commit", "git-prepare-integration", "git-push":
			return handleParentOperation(ctx, cur, message)
		default:
			return protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action,
				Error: "operation requires its native Work or isolated browser owner"}
		}
	}
	opCtx, cancelOps := context.WithCancel(ctx)
	var inspectionWG sync.WaitGroup
	inspectionSlots := make(chan struct{}, procutil.ParentOperationQueueLimit)
	defer func() {
		cancelOps()
		inspectionWG.Wait()
	}()
	operations := startParentOperations(opCtx, handle)
	defer operations.stop()

	activeUID := assignment.NativeActorUID()
	reconcile := opts.reconcile
	if reconcile == nil {
		reconcile = workspacefiles.ReconcileForkedCheckout
	}

	var backoff control.Backoff
	for ctx.Err() == nil {
		if opts.readActorUID != nil && opts.onFork != nil {
			if uid, uidErr := opts.readActorUID(); uidErr == nil && uid != "" && uid != activeUID {
				resp, forkErr := opts.onFork(ctx, uid)
				if forkErr == nil {
					reconcileCtx, cancelReconcile := context.WithTimeout(ctx, 120*time.Second)
					forkErr = reconcile(reconcileCtx, resp.Assignment.WorkspaceFolder, resp.Source)
					cancelReconcile()
				}
				if forkErr == nil && source != nil {
					forkErr = source.Rebind(resp.Source.WorkspaceID, resp.Assignment.Generation)
				}
				if forkErr == nil && opts.recordUID != nil {
					forkErr = opts.recordUID(uid)
				}
				if forkErr != nil {
					if wake, _ := control.SleepWithWakeDetection(ctx, backoff.Next(), nil); wake {
						backoff.Reset()
					}
					if ctx.Err() != nil {
						return nil
					}
					continue
				}
				resp.Assignment.SetNativeSource(source)
				resp.Assignment.SetNativeActorUID(uid)
				setAssignment(resp.Assignment)
				assignment = resp.Assignment
				token = resp.ParentToken
				activeUID = uid
				backoff.Reset()
			}
		}

		controlConn, err := control.Dial(ctx, assignment, "parent", token)
		if err != nil {
			if wake, _ := control.SleepWithWakeDetection(ctx, backoff.Next(), nil); wake {
				backoff.Reset()
			}
			if ctx.Err() != nil {
				return nil
			}
			continue
		}
		connCtx, cancelConn := context.WithCancel(ctx)
		var sourceStreams *control.ParentSourceStreams
		if handler := assignment.NativeSource(); handler != nil {
			sourceStreams = control.NewParentSourceStreams(handler)
		}
		closeOnCancel := context.AfterFunc(ctx, func() { _ = controlConn.Close() })
		hello := protocol.Message{Type: "hello", Role: "parent", AttemptID: assignment.RuntimeAttemptID, Generation: assignment.Generation}
		if source != nil && source.ready.Load() {
			hello.Channels = control.ParentChannels(assignment)
			epoch := source.epoch.Load()
			hello.SourceEpoch = &epoch
		}
		err = controlConn.Write(hello)
		if err == nil {
			err = controlConn.Write(protocol.Message{Type: "status", Phase: "child-started"})
		}
		ready.Store(err == nil)
		backoff.Reset()
		for err == nil {
			var message protocol.Message
			err = controlConn.Read(&message)
			if err != nil {
				break
			}
			switch message.Type {
			case "stop":
				_ = controlConn.Write(protocol.Message{Type: "status", Phase: "stopping"})
				ready.Store(false)
				cancelConn()
				closeOnCancel()
				controlConn.Close()
				return nil
			case "http-request":
				if sourceStreams != nil {
					sourceStreams.Start(connCtx, controlConn, message)
				}
			case "stream-close":
				if sourceStreams != nil {
					sourceStreams.Close(message.StreamID)
				}
			case "operation-request":
				if message.Action == "browser-inspection" {
					select {
					case inspectionSlots <- struct{}{}:
						inspectionWG.Add(1)
						go func(conn *control.Connection, msg protocol.Message) {
							defer func() {
								<-inspectionSlots
								inspectionWG.Done()
							}()
							response := handleNativeBrowserInspection(opCtx, getAssignment(), source, msg)
							if err := conn.Write(response); err != nil {
								conn.Close()
							}
						}(controlConn, message)
					default:
						_ = controlConn.Write(protocol.Message{Type: "operation-response", OperationID: message.OperationID,
							Action: message.Action, Error: "native controller operation queue is full"})
					}
					break
				}
				if !operations.submit(controlConn, message) {
					_ = controlConn.Write(protocol.Message{Type: "operation-response", OperationID: message.OperationID,
						Action: message.Action, Error: "native controller operation queue is full"})
				}
			}
		}
		ready.Store(false)
		cancelConn()
		closeOnCancel()
		controlConn.Close()
	}
	return nil
}

func handleNativeBrowserInspection(ctx context.Context, assignment protocol.Assignment, source *nativeSourceOwner, message protocol.Message) protocol.Message {
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	scope, app, err := browser.DecodeInspectionRequest(message, assignment)
	if err == nil && source == nil {
		err = errors.New("browser inspection native Source is unavailable")
	}
	if err == nil {
		source.mu.RLock()
		defer source.mu.RUnlock()
		if !source.ready.Load() {
			err = errors.New("browser inspection native Source is unavailable")
		}
	}
	if err == nil {
		bounded, cancel := context.WithDeadline(ctx, scope.ExpiresAt)
		defer cancel()
		var inspection *browser.InspectionContext
		if inspection, err = readBrowserCheckoutContext(bounded, assignment, scope, app); err == nil {
			var data []byte
			data, err = json.Marshal(inspection)
			response.Data = string(data)
		}
	}
	response.Error = protocol.ErrorText(err)
	return response
}
