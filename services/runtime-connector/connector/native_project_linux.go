package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

const sidecarEnvAddr = "127.0.0.1:18083"

type sidecarEnvPayload struct {
	Environment procutil.RuntimeEnvironment `json:"environment"`
	KabiroCA    string                      `json:"kabiroCA,omitempty"`
}

func applyNativeProjectEnvironment(trustFile string, environment procutil.RuntimeEnvironment) (map[string]string, error) {
	values := map[string]string{}
	for _, v := range environment.Bundle.Variables {
		if !procutil.ValidateEnvironmentName(v.Name) {
			return nil, errors.New("native Project environment name is invalid")
		}
		values[v.Name] = v.Value
	}
	for _, name := range []string{"SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "KABIRO_CONNECTOR_CA_FILE"} {
		values[name] = trustFile
	}
	for _, entry := range os.Environ() {
		if name, _, _ := strings.Cut(entry, "="); strings.HasPrefix(name, "KABIRO_") {
			if err := os.Unsetenv(name); err != nil {
				return nil, err
			}
		}
	}
	for name, val := range values {
		if err := os.Setenv(name, val); err != nil {
			return nil, err
		}
	}
	return values, nil
}

func dropNativeProjectToNonRoot(entry nativeProject) error {
	uid, gid := 1000, 1000
	if entry.Container == "work" {
		for _, dir := range []string{filepath.Dir(entry.WorkspaceFolder), skills.ControlDirectory} {
			if err := chownNativeDirectory(dir, uid, gid); err != nil && !errors.Is(err, unix.ENOENT) {
				return err
			}
		}
	} else {
		candidates, joined := []string{entry.Container}, strings.ToLower(strings.Join(entry.Command, " "))
		for needle, users := range map[string][]string{"postgres": {"postgres"}, "valkey": {"valkey", "redis"}, "redis": {"redis", "valkey"}} {
			if strings.Contains(joined, needle) {
				candidates = append(candidates, users...)
			}
		}
		for _, c := range candidates {
			if acc, err := user.Lookup(c); err == nil {
				u, ue := strconv.Atoi(acc.Uid)
				g, ge := strconv.Atoi(acc.Gid)
				if ue == nil && ge == nil && u > 0 && g > 0 {
					uid, gid = u, g
					break
				}
			}
		}
		if pgdata := os.Getenv("PGDATA"); pgdata != "" {
			parent := filepath.Clean(filepath.Dir(pgdata))
			allowed := false
			for _, prefix := range []string{"/var/lib/postgresql", "/var/lib/postgres", "/data", "/durable"} {
				allowed = allowed || parent == prefix || strings.HasPrefix(parent, prefix+"/")
			}
			if !filepath.IsAbs(pgdata) || !allowed {
				return errors.New("native Project data directory is invalid")
			}
			if err := chownNativeDirectory(parent, uid, gid); err != nil {
				return err
			}
		}
	}
	if err := syscall.Setgroups([]int{gid}); err != nil {
		return err
	}
	if err := syscall.Setgid(gid); err != nil {
		return err
	}
	if err := syscall.Setuid(uid); err != nil {
		return err
	}
	if home := os.Getenv("HOME"); home == "" || home == "/root" {
		resolved := "/tmp"
		if acc, err := user.LookupId(strconv.Itoa(uid)); err == nil && acc.HomeDir != "" && acc.HomeDir != "/root" {
			if info, err := os.Stat(acc.HomeDir); err == nil && info.IsDir() && unix.Access(acc.HomeDir, unix.W_OK) == nil {
				resolved = acc.HomeDir
			}
		}
		_ = os.Setenv("HOME", resolved)
	}
	return nil
}

func openNativeDirectoryNoFollow(dir string) (int, error) {
	// Open each component without following symlinks, including ancestors.
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	if !filepath.IsAbs(dir) {
		_ = unix.Close(fd)
		return -1, errors.New("native Project directory must be absolute")
	}
	for _, component := range strings.Split(strings.TrimPrefix(filepath.Clean(dir), "/"), "/") {
		next, openErr := unix.Openat(fd, component, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if openErr != nil {
			_ = unix.Close(fd)
			return -1, openErr
		}
		_ = unix.Close(fd)
		fd = next
	}
	return fd, nil
}

func chownNativeDirectory(dir string, uid, gid int) error {
	fd, err := openNativeDirectoryNoFollow(dir)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(fd) }()
	return unix.Fchown(fd, uid, gid)
}

func hardenProcess(entry nativeProject) error {
	if os.Geteuid() == 0 {
		if err := dropNativeProjectToNonRoot(entry); err != nil {
			return errors.New("native Project could not drop to non-root user")
		}
	}
	if os.Geteuid() == 0 || os.Getegid() == 0 {
		return errors.New("native Project requires non-root container PID1")
	}
	_, _, _ = syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_CAP_AMBIENT, unix.PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0, 0)
	hdr, data := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}, [2]unix.CapUserData{}
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_CAPSET, uintptr(unsafe.Pointer(&hdr)), uintptr(unsafe.Pointer(&data[0])), 0, 0, 0, 0); errno != 0 {
		return errors.New("native Project capabilities could not be cleared")
	}
	if err := procutil.ProtectProcess(); err != nil {
		return err
	}
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 {
		return errors.New("native Project privileges could not be bounded")
	}
	return nil
}

func startSidecarEnvServer(sidecars []string, payload runtimeAssignPayload) (func(), error) {
	if len(sidecars) == 0 {
		return func() {}, nil
	}
	raw, err := json.Marshal(sidecarEnvPayload{Environment: payload.Environment, KabiroCA: payload.KabiroCA})
	if err != nil {
		return nil, err
	}
	remaining := make(map[string]struct{}, len(sidecars))
	for _, name := range sidecars {
		if strings.ContainsAny(name, `/\`) || name == "" || name == "." || name == ".." {
			return nil, errors.New("invalid sidecar name")
		}
		remaining[name] = struct{}{}
	}
	ln, err := net.Listen("tcp", sidecarEnvAddr)
	if err != nil {
		return nil, err
	}
	var mu sync.Mutex
	var srv *http.Server
	srv = &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet || !strings.HasPrefix(r.URL.Path, "/env/") {
				http.NotFound(w, r)
				return
			}
			name := strings.TrimPrefix(r.URL.Path, "/env/")
			mu.Lock()
			_, ok := remaining[name]
			if ok {
				delete(remaining, name)
			}
			done := len(remaining) == 0
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Connection", "close")
			_, _ = w.Write(raw)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			if done {
				go func() { _ = srv.Close() }()
			}
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	return func() { _ = srv.Close() }, nil
}

func waitForSidecarEnv(ctx context.Context, container string) (sidecarEnvPayload, error) {
	client := &http.Client{
		Timeout:   2 * time.Second,
		Transport: &http.Transport{DisableKeepAlives: true},
	}
	url := "http://" + sidecarEnvAddr + "/env/" + container
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return sidecarEnvPayload{}, err
		}
		resp, err := client.Do(req)
		if err == nil {
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
			_ = resp.Body.Close()
			if readErr == nil && resp.StatusCode == http.StatusOK {
				return protocol.DecodeStrictJSON[sidecarEnvPayload](bytes.NewReader(body))
			}
		}
		select {
		case <-ctx.Done():
			return sidecarEnvPayload{}, ctx.Err()
		case <-time.After(15 * time.Millisecond):
		}
	}
}

func runNativeSidecar(ctx context.Context, entry nativeProject) error {
	envPayload, err := waitForSidecarEnv(ctx, entry.Container)
	if err != nil {
		return err
	}
	if err := hardenProcess(entry); err != nil {
		return err
	}
	nativeBundle, err := os.ReadFile(procutil.BootstrapTrustProjection)
	if err != nil {
		return errors.New("native trust projection is unavailable")
	}
	trustFile, _, err := procutil.PrepareBootstrapTrustBundle(procutil.RuntimeTrustDir, nativeBundle, envPayload.KabiroCA)
	if err != nil {
		return err
	}
	if _, err := applyNativeProjectEnvironment(trustFile, envPayload.Environment); err != nil {
		return err
	}
	p, err := exec.LookPath(entry.Command[0])
	if err != nil {
		return errors.New("native service entrypoint is unavailable")
	}
	return syscall.Exec(p, entry.Command, os.Environ())
}

func RunSubstrateProject(ctx context.Context) error {
	text := os.Getenv("KABIRO_NATIVE_PROJECT")
	if err := os.Unsetenv("KABIRO_NATIVE_PROJECT"); err != nil {
		return err
	}
	if os.Getpid() != 1 {
		return errors.New("native Project requires container PID1")
	}
	entry, err := decodeNativeProject(text)
	if err != nil {
		return err
	}
	if entry.Container != "work" {
		return runNativeSidecar(ctx, entry)
	}
	actorListener, err := net.Listen("tcp", ":80")
	if err != nil {
		return errors.New("native Work HTTP listener on :80 is unavailable")
	}
	if err := hardenProcess(entry); err != nil {
		_ = actorListener.Close()
		return err
	}
	if os.Geteuid() != 1000 || os.Getegid() != 1000 {
		_ = actorListener.Close()
		return errors.New("native Work image must use the Source development UID/GID 1000")
	}
	procutil.StartPID1ZombieReaper(ctx)

	doneCh := make(chan error, 1)
	var (
		cleanupMu       sync.Mutex
		activeSrv       *actorServer
		cleanupSource   func()
		cleanupSidecars func()
	)
	handler := &assignableHandler{
		onAssign: func(payload runtimeAssignPayload) (http.Handler, error) {
			if filepath.Base(payload.Assignment.WorkspaceFolder) != "project" {
				return nil, errors.New("native Work checkout does not match the Source mount")
			}
			sourceInit, decErr := protocol.DecodeStrictJSON[workspacefiles.Initialization](bytes.NewReader(payload.Source))
			if decErr != nil {
				return nil, errors.New("native Source initialization is invalid")
			}
			nativeBundle, bErr := os.ReadFile(procutil.BootstrapTrustProjection)
			if bErr != nil {
				return nil, errors.New("native trust projection is unavailable")
			}
			trustFile, _, tErr := procutil.PrepareBootstrapTrustBundle(procutil.RuntimeTrustDir, nativeBundle, payload.KabiroCA)
			if tErr != nil {
				return nil, tErr
			}
			values, eErr := applyNativeProjectEnvironment(trustFile, payload.Environment)
			if eErr != nil {
				return nil, eErr
			}
			stopSidecars, sErr := startSidecarEnvServer(entry.Sidecars, payload)
			if sErr != nil {
				return nil, sErr
			}
			payload.Assignment.RuntimeEnvironment = values
			srv := newActorServer(ctx, payload.Assignment, payload.Token)
			cleanupMu.Lock()
			activeSrv = srv
			cleanupSidecars = stopSidecars
			cleanupMu.Unlock()
			go func() {
				initCtx, cancelInit := context.WithTimeout(ctx, 120*time.Second)
				initErr := workspacefiles.InitializeActor(initCtx, filepath.Dir(payload.Assignment.WorkspaceFolder), sourceInit)
				cancelInit()
				if initErr != nil {
					srv.setPhase("failed", initErr.Error())
					doneCh <- initErr
					return
				}
				src, oErr := workspacefiles.Open(payload.Assignment.WorkspaceFolder)
				if oErr != nil {
					srv.setPhase("failed", "native canonical Source is unavailable")
					doneCh <- errors.New("native canonical Source is unavailable")
					return
				}
				svc, sErr := workspacefiles.NewService(src, sourceInit.WorkspaceID)
				if sErr != nil {
					_ = src.Close()
					srv.setPhase("failed", sErr.Error())
					doneCh <- sErr
					return
				}
				cleanupMu.Lock()
				cleanupSource = func() {
					svc.Revoke()
					_ = src.Close()
				}
				cleanupMu.Unlock()
				srv.setNativeSource(svc)
				doneCh <- runAssignedConnector(ctx, srv, entry.Preparation)
			}()
			return srv, nil
		},
	}

	httpSrv := &http.Server{Handler: handler, ReadHeaderTimeout: actorReadHeaderTimeout, IdleTimeout: 60 * time.Second, MaxHeaderBytes: actorMaxHeaderBytes}
	serveErrCh := make(chan error, 1)
	go func() { serveErrCh <- httpSrv.Serve(actorListener) }()
	defer func() {
		_ = httpSrv.Close()
		cleanupMu.Lock()
		srv, cleanup, stopSidecars := activeSrv, cleanupSource, cleanupSidecars
		cleanupMu.Unlock()
		if stopSidecars != nil {
			stopSidecars()
		}
		if srv != nil {
			srv.close()
		}
		if cleanup != nil {
			cleanup()
		}
	}()

	select {
	case <-ctx.Done():
		return nil
	case err := <-doneCh:
		return err
	case err := <-serveErrCh:
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
}
