// The concrete native cold entrypoint. No saved commands or model work are read.
package connector

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type bootstrap struct {
	Version         int                           `json:"version,omitempty"`
	ProjectTemplate *nativeProjectTemplate        `json:"projectTemplate,omitempty"`
	Assignment      Assignment                    `json:"assignment"`
	Source          workspacefiles.Initialization `json:"source"`
	ParentToken     string                        `json:"parentToken"`
	ChildToken      string                        `json:"childToken"`
	KabiroCA        string                        `json:"kabiroCA"`
}

// dynamicBootstrap is the version: 2 parent bootstrap payload injected into
// shared Project ActorTemplates with zero per-attempt tokens or source refs.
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
	AttemptID       string                        `json:"attemptId"`
	Generation      uint64                        `json:"generation"`
	ParentToken     string                        `json:"parentToken"`
	Assignment      Assignment                    `json:"assignment"`
	Source          workspacefiles.Initialization `json:"source"`
	ProjectTemplate *nativeProjectTemplate        `json:"projectTemplate,omitempty"`
}

type nativeControllerOptions struct {
	readyzAddr   string
	readActorUID func() (string, error)
	onFork       func(ctx context.Context, newUID string) (runtimeBootstrapResponse, error)
	reconcile    func(ctx context.Context, checkout string, source workspacefiles.Initialization, verify func(string) error) error
	recordUID    func(uid string) error
}

func decodeSubstrateBootstrap(text string) (*bootstrap, *dynamicBootstrap, error) {
	if len(text) > 1<<20 {
		return nil, nil, errors.New("invalid native bootstrap assignment")
	}
	var probe struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal([]byte(text), &probe); err != nil {
		return nil, nil, errors.New("invalid native bootstrap assignment")
	}
	switch probe.Version {
	case 0, 1:
		var b bootstrap
		d := json.NewDecoder(strings.NewReader(text))
		d.DisallowUnknownFields()
		if d.Decode(&b) != nil || d.Decode(new(any)) != io.EOF {
			return nil, nil, errors.New("invalid native bootstrap assignment")
		}
		if err := b.Assignment.Validate(); err != nil {
			return nil, nil, err
		}
		if b.Assignment.WorkspaceFolder != "/var/lib/kabiro/source/project" || b.Assignment.ConnectorStateDir != nativeBootstrapStateDirectory || !b.Assignment.PreserveWorkspace ||
			b.Source.ProjectID != b.Assignment.RepositoryIdentity || b.Source.Revision != b.Assignment.Revision || b.Source.RepositoryURL != b.Assignment.RepositoryURL || b.ParentToken == "" || b.ChildToken == "" {
			return nil, nil, errors.New("native Source and runtime assignment differ")
		}
		return &b, nil, nil
	case 2:
		var b dynamicBootstrap
		d := json.NewDecoder(strings.NewReader(text))
		d.DisallowUnknownFields()
		if d.Decode(&b) != nil || d.Decode(new(any)) != io.EOF {
			return nil, nil, errors.New("invalid native bootstrap assignment")
		}
		if b.Version != 2 || !identityPattern.MatchString(b.ProjectID) ||
			b.BootstrapToken == "" || strings.ContainsAny(b.BootstrapToken, "\x00\r\n ") ||
			b.WorkspaceFolder != "/var/lib/kabiro/source/project" ||
			b.ConnectorStateDir != nativeBootstrapStateDirectory {
			return nil, nil, errors.New("invalid native dynamic bootstrap assignment")
		}
		if _, err := controlHTTPOrigin(b.ControlURL); err != nil {
			return nil, nil, errors.New("invalid native dynamic bootstrap control URL")
		}
		return nil, &b, nil
	default:
		return nil, nil, errors.New("unsupported native bootstrap version")
	}
}

func fetchRuntimeBootstrap(ctx context.Context, cfg dynamicBootstrap, actorUID string, client *http.Client) (runtimeBootstrapResponse, error) {
	origin, err := controlHTTPOrigin(cfg.ControlURL)
	if err != nil || !nativeProjectActorUID.MatchString(actorUID) || !identityPattern.MatchString(cfg.ProjectID) {
		return runtimeBootstrapResponse{}, errors.New("native bootstrap identity is invalid")
	}
	origin.Path = "/internal/runtime-bootstrap"
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return runtimeBootstrapResponse{}, err
	}
	request.Header.Set("Authorization", "Bearer "+cfg.BootstrapToken)
	request.Header.Set("X-Kabiro-Project-ID", cfg.ProjectID)
	request.Header.Set("X-Kabiro-Runtime-Actor-UID", actorUID)
	delay := 100 * time.Millisecond
	for {
		if err := ctx.Err(); err != nil {
			return runtimeBootstrapResponse{}, err
		}
		response, err := client.Do(request.Clone(ctx))
		if err == nil {
			if response.StatusCode == http.StatusOK {
				content, readErr := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
				response.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return runtimeBootstrapResponse{}, errors.New("native bootstrap response exceeds its bound")
				}
				var result runtimeBootstrapResponse
				decoder := json.NewDecoder(strings.NewReader(string(content)))
				decoder.DisallowUnknownFields()
				decodeErr := decoder.Decode(&result)
				if decodeErr == nil && decoder.Decode(new(any)) != io.EOF {
					decodeErr = errors.New("native bootstrap response contains trailing data")
				}
				if decodeErr != nil {
					return runtimeBootstrapResponse{}, errors.New("native bootstrap response is invalid")
				}
				if err := validateRuntimeBootstrapResponse(cfg, result); err != nil {
					return runtimeBootstrapResponse{}, err
				}
				return result, nil
			}
			response.Body.Close()
			if response.StatusCode != http.StatusConflict && response.StatusCode != http.StatusNotFound &&
				response.StatusCode != http.StatusBadGateway && response.StatusCode != http.StatusServiceUnavailable &&
				response.StatusCode != http.StatusGatewayTimeout {
				return runtimeBootstrapResponse{}, errors.New("native bootstrap request was not authorized")
			}
		} else if !retryRuntimeEnvironmentRead(err) {
			return runtimeBootstrapResponse{}, errors.New("native bootstrap control endpoint is unavailable")
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return runtimeBootstrapResponse{}, ctx.Err()
		case <-timer.C:
		}
		delay = min(2*delay, 500*time.Millisecond)
	}
}

func validateRuntimeBootstrapResponse(cfg dynamicBootstrap, result runtimeBootstrapResponse) error {
	if err := result.Assignment.Validate(); err != nil {
		return err
	}
	if result.AttemptID == "" || result.AttemptID != result.Assignment.RuntimeAttemptID ||
		result.Generation == 0 || result.Generation != result.Assignment.Generation ||
		result.ParentToken == "" || strings.ContainsAny(result.ParentToken, "\x00\r\n ") {
		return errors.New("native bootstrap attempt identity is invalid")
	}
	if result.Assignment.WorkspaceFolder != cfg.WorkspaceFolder ||
		result.Assignment.ConnectorStateDir != cfg.ConnectorStateDir ||
		!result.Assignment.PreserveWorkspace ||
		result.Source.ProjectID != cfg.ProjectID ||
		result.Source.ProjectID != result.Assignment.RepositoryIdentity ||
		result.Source.Revision != result.Assignment.Revision ||
		result.Source.RepositoryURL != result.Assignment.RepositoryURL {
		return errors.New("native Source and dynamic runtime assignment differ")
	}
	return nil
}

func selectNativeBootstrapTrust(workspaceFolder, connectorStateDir, kabiroCA string, prepare bool) (string, error) {
	if workspaceFolder != "/var/lib/kabiro/source/project" ||
		connectorStateDir != nativeBootstrapStateDirectory {
		return "", errors.New("native bootstrap trust requires its fixed private paths")
	}
	// Always read the native projection, never ambient SSL_CERT_FILE or a
	// retained combined bundle. A cold boot must not accumulate old Kabiro CAs.
	trust, err := os.ReadFile(nativeBootstrapTrustProjection)
	if err != nil {
		return "", errors.New("native trust projection is unavailable")
	}
	return nativeBootstrapTrust(nativeBootstrapStateDirectory, trust, kabiroCA, prepare)
}

func activeActorUIDFile(connectorStateDir string) string {
	return filepath.Join(connectorStateDir, "active-actor-uid")
}

func readSavedActorUID(connectorStateDir string) string {
	content, err := os.ReadFile(activeActorUIDFile(connectorStateDir))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(content))
}

func writeSavedActorUID(connectorStateDir, uid string) error {
	return os.WriteFile(activeActorUIDFile(connectorStateDir), []byte(uid+"\n"), 0600)
}

func RunSubstrateParent(ctx context.Context) error {
	text := os.Getenv("KABIRO_SUBSTRATE_BOOTSTRAP")
	if err := os.Unsetenv("KABIRO_SUBSTRATE_BOOTSTRAP"); err != nil {
		return err
	}
	if err := ProtectProcess(); err != nil {
		return err
	}
	v1, v2, err := decodeSubstrateBootstrap(text)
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
		nativeBootstrapStateDirectory: 0700,
		"/var/lib/kabiro/source":      0755,
		nativeProjectTrustDirectory:   0755,
		nativeSkillsControlDirectory:  0755,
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
	var workspaceFolder, connectorStateDir, kabiroCA string
	if v2 != nil {
		workspaceFolder, connectorStateDir, kabiroCA = v2.WorkspaceFolder, v2.ConnectorStateDir, v2.KabiroCA
	} else {
		workspaceFolder, connectorStateDir, kabiroCA = v1.Assignment.WorkspaceFolder, v1.Assignment.ConnectorStateDir, v1.KabiroCA
	}
	ca, err := selectNativeBootstrapTrust(workspaceFolder, connectorStateDir, kabiroCA, true)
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

	var (
		assignment      Assignment
		sourceInit      workspacefiles.Initialization
		projectTemplate *nativeProjectTemplate
		parentToken     string
		bootstrapClient *http.Client
	)
	if v2 != nil {
		tlsConfig, tlsErr := control.TLSConfig()
		if tlsErr != nil {
			return tlsErr
		}
		bootstrapClient = &http.Client{
			Timeout: 15 * time.Second,
			Transport: &http.Transport{
				Proxy:           http.ProxyFromEnvironment,
				TLSClientConfig: tlsConfig,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
		fetchCtx, cancelFetch := context.WithTimeout(ctx, 3*time.Minute)
		resp, fetchErr := fetchRuntimeBootstrap(fetchCtx, *v2, actorUID, bootstrapClient)
		cancelFetch()
		if fetchErr != nil {
			return fetchErr
		}
		assignment, sourceInit, projectTemplate, parentToken = resp.Assignment, resp.Source, resp.ProjectTemplate, resp.ParentToken
		initCtx, cancelInit := context.WithTimeout(ctx, 120*time.Second)
		verify := func(checkoutDir string) error {
			return verifyNativeProjectTemplate(checkoutDir, assignment.ActorTemplatePath, projectTemplate)
		}
		_, checkoutStatErr := os.Lstat("/var/lib/kabiro/source/project")
		savedUID := readSavedActorUID(connectorStateDir)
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
		if err := writeSavedActorUID(connectorStateDir, actorUID); err != nil {
			return err
		}
	} else {
		assignment, sourceInit, projectTemplate, parentToken = v1.Assignment, v1.Source, v1.ProjectTemplate, v1.ParentToken
		initCtx, cancelInit := context.WithTimeout(ctx, 120*time.Second)
		err = workspacefiles.InitializeActor(initCtx, "/var/lib/kabiro/source", sourceInit, func(checkoutDir string) error {
			return verifyNativeProjectTemplate(checkoutDir, assignment.ActorTemplatePath, projectTemplate)
		})
		cancelInit()
		if err != nil {
			return err
		}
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

	var opts nativeControllerOptions
	if v2 != nil {
		opts = nativeControllerOptions{
			readActorUID: func() (string, error) {
				return readNativeActorUID(nativeActorUIDPath)
			},
			onFork: func(forkCtx context.Context, newUID string) (runtimeBootstrapResponse, error) {
				fetchCtx, cancelFetch := context.WithTimeout(forkCtx, 3*time.Minute)
				defer cancelFetch()
				resp, fetchErr := fetchRuntimeBootstrap(fetchCtx, *v2, newUID, bootstrapClient)
				if fetchErr != nil {
					return runtimeBootstrapResponse{}, fetchErr
				}
				_ = os.Setenv("KABIRO_SUBSTRATE_ACTOR_UID", newUID)
				return resp, nil
			},
			reconcile: workspacefiles.ReconcileForkedCheckout,
			recordUID: func(uid string) error {
				return writeSavedActorUID(connectorStateDir, uid)
			},
		}
	}
	err = runNativeControllerWithOptions(ctx, assignment, parentToken, owner, opts)
	if parentContext.Err() == nil && ctx.Err() != nil {
		return errors.New("native Source process exited; canonical access was revoked")
	}
	return err
}

func publishNativeProjectTrust(private string) error {
	var directory unix.Stat_t
	if unix.Lstat(nativeProjectTrustDirectory, &directory) != nil ||
		directory.Mode&unix.S_IFMT != unix.S_IFDIR || directory.Uid != 0 ||
		directory.Gid != 0 || directory.Mode&0022 != 0 {
		return errors.New("native public trust volume owner is invalid")
	}
	content, err := os.ReadFile(private)
	if err != nil || !nativeBootstrapCertificates(content) {
		return errors.New("native public trust bytes are invalid")
	}
	file, err := os.CreateTemp(nativeProjectTrustDirectory, ".trust-")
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
	return os.Rename(file.Name(), nativeProjectTrustFile)
}

func handleSourceUpdate(ctx context.Context, assignment Assignment, message Message) Message {
	response := Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	if message.OperationID == "" {
		response.Error = "operation identity is required"
		return response
	}
	expectedSHA := message.ExpectedSHA
	repositoryURL := message.RepositoryURL
	if strings.TrimSpace(message.Data) != "" {
		var payload struct {
			ExpectedSHA   string `json:"expectedSha"`
			RepositoryURL string `json:"repositoryUrl"`
		}
		decoder := json.NewDecoder(strings.NewReader(message.Data))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&payload); err != nil || decoder.Decode(new(any)) != io.EOF {
			response.Error = "invalid source-update payload"
			return response
		}
		if expectedSHA == "" {
			expectedSHA = payload.ExpectedSHA
		}
		if repositoryURL == "" {
			repositoryURL = payload.RepositoryURL
		}
	}
	updateCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	lockfileHash, err := workspacefiles.UpdateCheckout(updateCtx, assignment.WorkspaceFolder, expectedSHA, repositoryURL)
	if err != nil {
		response.Error = err.Error()
		return response
	}
	data, err := json.Marshal(map[string]string{"lockfileHash": lockfileHash})
	if err != nil {
		response.Error = err.Error()
		return response
	}
	response.CommitSHA = expectedSHA
	response.Data = string(data)
	return response
}

// Only Kabiro control and Source operations live here. Substrate owns Project
// containers; this process never starts, supervises or stops a container daemon.
func runNativeController(ctx context.Context, assignment Assignment, token string, source *nativeSourceOwner) error {
	return runNativeControllerWithOptions(ctx, assignment, token, source, nativeControllerOptions{})
}

func runNativeControllerWithOptions(ctx context.Context, assignment Assignment, token string, source *nativeSourceOwner, opts nativeControllerOptions) error {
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
	getAssignment := func() Assignment {
		assignmentMu.RLock()
		cur := currentAssignment
		assignmentMu.RUnlock()
		return cur
	}
	setAssignment := func(next Assignment) {
		assignmentMu.Lock()
		currentAssignment = next
		assignmentMu.Unlock()
	}

	handle := func(ctx context.Context, message Message) Message {
		cur := getAssignment()
		switch message.Action {
		case "browser-inspection":
			return handleNativeBrowserInspection(ctx, cur, source, message)
		case "skills-install":
			return Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action,
				Error: errorText(installAdmittedSkills(ctx, cur, message.Data))}
		case "source-update":
			return handleSourceUpdate(ctx, cur, message)
		case "workspace-git", "git-prepare-commit", "git-observe-commit", "git-prepare-integration", "git-push":
			return handleParentOperation(ctx, cur, message)
		default:
			return Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action,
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

	var backoff reconnectBackoff
	for ctx.Err() == nil {
		if opts.readActorUID != nil && opts.onFork != nil {
			if uid, uidErr := opts.readActorUID(); uidErr == nil && uid != "" && uid != activeUID {
				resp, forkErr := opts.onFork(ctx, uid)
				if forkErr == nil {
					reconcileCtx, cancelReconcile := context.WithTimeout(ctx, 120*time.Second)
					verify := func(checkoutDir string) error {
						return verifyNativeProjectTemplate(checkoutDir, resp.Assignment.ActorTemplatePath, resp.ProjectTemplate)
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
					select {
					case <-ctx.Done():
						return nil
					case <-time.After(backoff.Next()):
						continue
					}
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

		controlConn, err := dialControl(ctx, assignment, "parent", token)
		if err != nil {
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(backoff.Next()):
				continue
			}
		}
		closeOnCancel := context.AfterFunc(ctx, func() { _ = controlConn.Close() })
		hello := Message{Type: "hello", Role: "parent", AttemptID: assignment.RuntimeAttemptID, Generation: assignment.Generation}
		if source.ready.Load() {
			hello.Channels = parentChannels(assignment)
			epoch := source.epoch.Load()
			hello.SourceEpoch = &epoch
		}
		err = controlConn.Write(hello)
		if err == nil {
			err = controlConn.Write(Message{Type: "status", Phase: "child-started"})
		}
		ready.Store(err == nil)
		backoff.Reset()
		for err == nil {
			var message Message
			err = controlConn.Read(&message)
			if err != nil {
				break
			}
			switch message.Type {
			case "stop":
				_ = controlConn.Write(Message{Type: "status", Phase: "stopping"})
				ready.Store(false)
				closeOnCancel()
				controlConn.Close()
				return nil
			case "operation-request":
				if !operations.submit(controlConn, message) {
					_ = controlConn.Write(Message{Type: "operation-response", OperationID: message.OperationID,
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
