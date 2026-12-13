// The concrete native cold entrypoint. No saved commands or model work are read.
package connector

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
	"kabiro.dev/services/runtime-connector/internal/trust"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type nativeControllerOptions struct {
	readyzAddr   string
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (runtimeBootstrapResponse, error)
	reconcile    func(ctx context.Context, checkout string, source workspacefiles.Initialization, verify func(string) error) error
	recordUID    func(uid string) error
}

func selectNativeBootstrapTrust(workspaceFolder, connectorStateDir, kabiroCA string, prepare bool) (string, error) {
	if workspaceFolder != "/var/lib/kabiro/source/project" ||
		connectorStateDir != trust.BootstrapStateDirectory {
		return "", errors.New("native bootstrap trust requires its fixed private paths")
	}
	// Always read the native projection, never ambient SSL_CERT_FILE or a
	// retained combined bundle. A cold boot must not accumulate old Kabiro CAs.
	bundle, err := os.ReadFile(trust.BootstrapTrustProjection)
	if err != nil {
		return "", errors.New("native trust projection is unavailable")
	}
	return trust.PrepareBootstrapTrust(trust.BootstrapStateDirectory, bundle, kabiroCA, prepare)
}

func RunSubstrateParent(ctx context.Context) error {
	text := os.Getenv("KABIRO_SUBSTRATE_BOOTSTRAP")
	if err := os.Unsetenv("KABIRO_SUBSTRATE_BOOTSTRAP"); err != nil {
		return err
	}
	if err := procutil.ProtectProcess(); err != nil {
		return err
	}
	cfg, err := decodeSubstrateBootstrap(text)
	if err != nil {
		return err
	}
	actorUID, err := readNativeActorUID(nativeActorUIDPath)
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
	ca, err := selectNativeBootstrapTrust(cfg.WorkspaceFolder, cfg.ConnectorStateDir, cfg.KabiroCA, true)
	if err != nil {
		return err
	}
	for _, name := range []string{"SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "KABIRO_CONNECTOR_CA_FILE"} {
		if err := os.Setenv(name, ca); err != nil {
			return err
		}
	}
	if err := publishNativeProjectTrust(ca); err != nil {
		return err
	}

	tlsConfig, err := control.TLSConfig()
	if err != nil {
		return err
	}
	bootstrapClient := &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			Proxy:           http.ProxyFromEnvironment,
			TLSClientConfig: tlsConfig,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	fetchCtx, cancelFetch := context.WithTimeout(ctx, 3*time.Minute)
	resp, err := fetchRuntimeBootstrap(fetchCtx, cfg, actorUID, bootstrapClient)
	cancelFetch()
	if err != nil {
		return err
	}
	assignment, sourceInit, projectTemplate, parentToken := resp.Assignment, resp.Source, resp.ProjectTemplate, resp.ParentToken
	initCtx, cancelInit := context.WithTimeout(ctx, 120*time.Second)
	verify := func(checkoutDir string) error {
		return trust.VerifyProjectTemplate(checkoutDir, assignment.ActorTemplatePath, projectTemplate)
	}
	_, checkoutStatErr := os.Lstat("/var/lib/kabiro/source/project")
	savedUID := readSavedActorUID(cfg.ConnectorStateDir)
	if checkoutStatErr == nil && savedUID != "" && savedUID != actorUID {
		// Rootfs-snapshot SourceTag fork: existing checkout came from another Actor UID.
		err = workspacefiles.ReconcileForkedCheckout(initCtx, "/var/lib/kabiro/source/project", sourceInit, verify)
	} else {
		// Cold boot (checkout absent) or same-actor resume (keeps dirty worktree untouched).
		err = workspacefiles.InitializeActor(initCtx, "/var/lib/kabiro/source", sourceInit, verify)
	}
	cancelInit()
	if err != nil {
		return err
	}
	if err := writeSavedActorUID(cfg.ConnectorStateDir, actorUID); err != nil {
		return err
	}

	parentContext := ctx
	ctx, cancelSource := context.WithCancel(ctx)
	defer cancelSource()
	startSource := func(workspaceID string, epoch uint64) (*nativeSourceService, func(), error) {
		return startNativeSource(ctx, workspaceID, epoch, assignment.ConnectorStateDir, cancelSource)
	}
	handler, closeSource, err := startSource(sourceInit.WorkspaceID, assignment.Generation)
	if err != nil {
		return err
	}
	owner := &nativeSourceOwner{
		service:     handler,
		stop:        closeSource,
		start:       startSource,
		workspaceID: sourceInit.WorkspaceID,
	}
	owner.epoch.Store(assignment.Generation)
	owner.ready.Store(true)
	defer owner.close()
	assignment.SetNativeSource(owner)
	assignment.SetNativeActorUID(actorUID)

	opts := nativeControllerOptions{
		readActorUID: func() (string, error) {
			return readNativeActorUID(nativeActorUIDPath)
		},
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
	err = runNativeControllerWithOptions(ctx, assignment, parentToken, owner, opts)
	if parentContext.Err() == nil && ctx.Err() != nil {
		return errors.New("native Source process exited; canonical access was revoked")
	}
	return err
}

func publishNativeProjectTrust(private string) error {
	var directory unix.Stat_t
	if unix.Lstat(trust.ProjectTrustDirectory, &directory) != nil ||
		directory.Mode&unix.S_IFMT != unix.S_IFDIR || directory.Uid != 0 ||
		directory.Gid != 0 || directory.Mode&0022 != 0 {
		return errors.New("native public trust volume owner is invalid")
	}
	content, err := os.ReadFile(private)
	if err != nil || !trust.ValidCertificates(content) {
		return errors.New("native public trust bytes are invalid")
	}
	file, err := os.CreateTemp(trust.ProjectTrustDirectory, ".trust-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := file.Chmod(0644); err != nil {
		return err
	}
	if _, err := file.Write(content); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), trust.ProjectTrustFile)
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
			if r.Method != http.MethodGet || r.URL.Path != "/readyz" || !ready.Load() || !source.ready.Load() {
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
		case "browser-inspection":
			return handleNativeBrowserInspection(ctx, cur, source, message)
		case "source-update":
			return handleSourceUpdate(ctx, cur, message)
		case "skills-install", "workspace-git", "git-prepare-commit", "git-observe-commit", "git-prepare-integration", "git-push":
			return handleParentOperation(ctx, cur, message)
		default:
			return protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action,
				Error: "operation requires its native Work or isolated browser owner"}
		}
	}
	operations := startParentOperations(ctx, handle)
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
					verify := func(checkoutDir string) error {
						return trust.VerifyProjectTemplate(checkoutDir, resp.Assignment.ActorTemplatePath, resp.ProjectTemplate)
					}
					forkErr = reconcile(reconcileCtx, resp.Assignment.WorkspaceFolder, resp.Source, verify)
					cancelReconcile()
				}
				if forkErr == nil && source != nil {
					forkErr = source.Rebind(resp.Source.WorkspaceID, resp.Assignment.Generation)
				}
				if forkErr == nil && opts.recordUID != nil {
					forkErr = opts.recordUID(uid)
				}
				if forkErr != nil {
					if wake, _ := sleepWithWakeDetection(ctx, backoff.Next(), nil); wake {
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
			if wake, _ := sleepWithWakeDetection(ctx, backoff.Next(), nil); wake {
				backoff.Reset()
			}
			if ctx.Err() != nil {
				return nil
			}
			continue
		}
		closeOnCancel := context.AfterFunc(ctx, func() { _ = controlConn.Close() })
		hello := protocol.Message{Type: "hello", Role: "parent", AttemptID: assignment.RuntimeAttemptID, Generation: assignment.Generation}
		if source.ready.Load() {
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
				closeOnCancel()
				controlConn.Close()
				return nil
			case "operation-request":
				if !operations.submit(controlConn, message) {
					_ = controlConn.Write(protocol.Message{Type: "operation-response", OperationID: message.OperationID,
						Action: message.Action, Error: "native controller operation queue is full"})
				}
			}
		}
		ready.Store(false)
		closeOnCancel()
		controlConn.Close()
	}
	return nil
}
