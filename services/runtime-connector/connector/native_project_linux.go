package connector

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func newControlHTTPClient(tlsConfig *tls.Config) *http.Client {
	return &http.Client{
		Timeout:       15 * time.Second,
		Transport:     &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: tlsConfig},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func readNativeActorUID() (string, error) {
	raw, err := os.ReadFile("/run/ate/identity/uid")
	if err != nil {
		return "", err
	}
	uid := strings.TrimSpace(string(raw))
	if !protocol.UUIDPattern.MatchString(uid) {
		return "", errors.New("native Actor identity is invalid")
	}
	return uid, nil
}

func applyNativeProjectEnvironment(previous map[string]struct{}, trustFile string, environment procutil.RuntimeEnvironment) (map[string]string, map[string]struct{}, error) {
	values := map[string]string{
		"SSL_CERT_FILE": trustFile, "GIT_SSL_CAINFO": trustFile,
		"NODE_EXTRA_CA_CERTS": trustFile, "KABIRO_CONNECTOR_CA_FILE": trustFile,
	}
	nextKeys := make(map[string]struct{}, len(environment.Bundle.Variables))
	for _, v := range environment.Bundle.Variables {
		values[v.Name], nextKeys[v.Name] = v.Value, struct{}{}
	}
	if previous == nil {
		for _, entry := range os.Environ() {
			if name, _, _ := strings.Cut(entry, "="); strings.HasPrefix(name, "KABIRO_") {
				if err := os.Unsetenv(name); err != nil {
					return nil, nil, err
				}
			}
		}
	} else {
		for name := range previous {
			if _, keep := nextKeys[name]; !keep {
				if err := os.Unsetenv(name); err != nil {
					return nil, nil, err
				}
			}
		}
	}
	for name, val := range values {
		if err := os.Setenv(name, val); err != nil {
			return nil, nil, err
		}
	}
	return values, nextKeys, nil
}

func dropNativeProjectToNonRoot(entry nativeProject) error {
	uid, gid := 1000, 1000
	if entry.Container == "work" {
		for _, dir := range []string{filepath.Dir(entry.WorkspaceFolder), skills.ControlDirectory} {
			if info, err := os.Lstat(dir); err == nil && info.IsDir() {
				_ = os.Chown(dir, uid, gid)
			}
		}
	} else {
		candidates, joined := []string{entry.Container}, strings.ToLower(strings.Join(entry.Command, " "))
		for _, pair := range []struct {
			needle string
			users  []string
		}{{"postgres", []string{"postgres"}}, {"valkey", []string{"valkey", "redis"}}, {"redis", []string{"redis", "valkey"}}} {
			if strings.Contains(joined, pair.needle) {
				candidates = append(candidates, pair.users...)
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
			if parent := filepath.Clean(filepath.Dir(pgdata)); parent != "/" && parent != "/tmp" && parent != "." {
				if info, err := os.Stat(parent); err == nil && info.IsDir() {
					_ = os.Chown(parent, uid, gid)
				}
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

func startReadyzListener(ctx context.Context, addr string, ready *atomic.Bool) (*http.Server, error) {
	if addr == "" {
		addr = ":18081"
	}
	server := &http.Server{Addr: addr, ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/readyz" || !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})}
	listener, err := net.Listen("tcp4", server.Addr)
	if err != nil {
		return nil, errors.New("native readiness listener is unavailable")
	}
	go func() { _ = server.Serve(listener) }()
	context.AfterFunc(ctx, func() { _ = server.Close() })
	return server, nil
}

func prepareSourceCheckout(ctx context.Context, checkout string, sourceInit workspacefiles.Initialization, actorUID string) error {
	parent := filepath.Dir(checkout)
	uidFile := filepath.Join(parent, activeActorUIDFilename)
	var err error
	if shouldReconcileCheckout(checkout, uidFile, actorUID) {
		err = workspacefiles.ReconcileForkedCheckout(ctx, checkout, sourceInit)
	} else {
		err = workspacefiles.InitializeActor(ctx, parent, sourceInit)
	}
	if err != nil {
		return err
	}
	return procutil.WriteFileAtomic(uidFile, []byte(actorUID+"\n"), 0600)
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
	_, _, _ = syscall.AllThreadsSyscall6(unix.SYS_CAPSET, uintptr(unsafe.Pointer(&hdr)), uintptr(unsafe.Pointer(&data[0])), 0, 0, 0, 0)
	if err := procutil.ProtectProcess(); err != nil {
		return err
	}
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 {
		return errors.New("native Project privileges could not be bounded")
	}
	actorUID, err := readNativeActorUID()
	if err != nil {
		return errors.New("native Project Actor identity is unavailable")
	}
	nativeBundle, err := os.ReadFile(procutil.BootstrapTrustProjection)
	if err != nil {
		return errors.New("native trust projection is unavailable")
	}
	trustFile, trustBytes, err := procutil.PrepareBootstrapTrustBundle(procutil.RuntimeTrustDir, nativeBundle, entry.KabiroCA)
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(trustBytes) {
		return errors.New("native Project serving trust is invalid")
	}
	client := newControlHTTPClient(&tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots})
	var appliedKeys map[string]struct{}
	fetchAndPrepare := func(fetchCtx context.Context, uid string) (runtimeBootstrapResponse, error) {
		reqCtx, cancelReq := context.WithTimeout(fetchCtx, 3*time.Minute)
		resp, err := fetchRuntimeBootstrap(reqCtx, entry, uid, client)
		cancelReq()
		if err != nil {
			return runtimeBootstrapResponse{}, err
		}
		values, nextKeys, err := applyNativeProjectEnvironment(appliedKeys, trustFile, resp.Environment)
		if err != nil {
			return runtimeBootstrapResponse{}, err
		}
		appliedKeys = nextKeys
		resp.Assignment.RuntimeEnvironment = values
		resp.Assignment.SetNativeActorUID(uid)
		return resp, nil
	}
	resp, err := fetchAndPrepare(ctx, actorUID)
	if err != nil {
		return err
	}
	if entry.Container != "work" {
		p, err := exec.LookPath(entry.Command[0])
		if err != nil {
			return errors.New("native service entrypoint is unavailable")
		}
		return syscall.Exec(p, entry.Command, os.Environ())
	}
	if os.Geteuid() != 1000 || os.Getegid() != 1000 {
		return errors.New("native Work image must use the Source development UID/GID 1000")
	}
	if filepath.Base(resp.Assignment.WorkspaceFolder) != "project" {
		return errors.New("native Work checkout does not match the Source mount")
	}
	sourceInit, err := protocol.DecodeStrictJSON[workspacefiles.Initialization](bytes.NewReader(resp.Source))
	if err != nil {
		return errors.New("native Source initialization is invalid")
	}
	procutil.StartPID1ZombieReaper(ctx)
	initCtx, cancelInit := context.WithTimeout(ctx, 120*time.Second)
	err = prepareSourceCheckout(initCtx, resp.Assignment.WorkspaceFolder, sourceInit, actorUID)
	cancelInit()
	if err != nil {
		reportPreChildFailure(ctx, resp.Assignment, resp.Token, err)
		return err
	}
	src, err := workspacefiles.Open(resp.Assignment.WorkspaceFolder)
	if err != nil {
		return errors.New("native canonical Source is unavailable")
	}
	defer func() { _ = src.Close() }()
	svc, err := workspacefiles.NewService(src, sourceInit.WorkspaceID)
	if err != nil {
		return err
	}
	defer func() {
		if svc != nil {
			svc.Revoke()
		}
	}()
	resp.Assignment.SetNativeSource(svc.Handle)

	var ready atomic.Bool
	readyz, err := startReadyzListener(ctx, ":18081", &ready)
	if err != nil {
		return err
	}
	defer readyz.Close()
	return runConnector(ctx, resp.Assignment, resp.Token, connectorOptions{
		prep:         entry.Preparation,
		ready:        &ready,
		readActorUID: readNativeActorUID,
		onFork: func(forkCtx context.Context, newUID string) (protocol.Assignment, string, error) {
			nextResp, err := fetchAndPrepare(forkCtx, newUID)
			if err != nil {
				return protocol.Assignment{}, "", err
			}
			if filepath.Base(nextResp.Assignment.WorkspaceFolder) != "project" {
				return protocol.Assignment{}, "", errors.New("native Work checkout does not match the Source mount")
			}
			nextSourceInit, err := protocol.DecodeStrictJSON[workspacefiles.Initialization](bytes.NewReader(nextResp.Source))
			if err != nil {
				return protocol.Assignment{}, "", errors.New("native Source initialization is invalid")
			}
			fInitCtx, cancelFInit := context.WithTimeout(forkCtx, 120*time.Second)
			err = prepareSourceCheckout(fInitCtx, nextResp.Assignment.WorkspaceFolder, nextSourceInit, newUID)
			cancelFInit()
			if err != nil {
				reportPreChildFailure(forkCtx, nextResp.Assignment, nextResp.Token, err)
				return protocol.Assignment{}, "", err
			}
			nextSvc, err := workspacefiles.NewService(src, nextSourceInit.WorkspaceID)
			if err != nil {
				return protocol.Assignment{}, "", err
			}
			if svc != nil {
				svc.Revoke()
			}
			svc = nextSvc
			nextResp.Assignment.SetNativeSource(svc.Handle)
			return nextResp.Assignment, nextResp.Token, nil
		},
	})
}
