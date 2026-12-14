package connector

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/trust"
)

const nativeActorUIDPath = "/run/ate/identity/uid"

func newControlHTTPClient(tlsConfig *tls.Config) *http.Client {
	return &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			Proxy:           http.ProxyFromEnvironment,
			TLSClientConfig: tlsConfig,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func defaultPackageCacheEnv(cacheRoot string) map[string]string {
	pnpmStore := filepath.Join(cacheRoot, "pnpm-store")
	return map[string]string{
		"PNPM_STORE_DIR":        pnpmStore,
		"pnpm_config_store_dir": pnpmStore,
		"npm_config_store_dir":  pnpmStore,
		"NPM_CONFIG_CACHE":      filepath.Join(cacheRoot, "npm"),
		"BUN_INSTALL_CACHE_DIR": filepath.Join(cacheRoot, "bun"),
		"UV_CACHE_DIR":          filepath.Join(cacheRoot, "uv"),
		"PIP_CACHE_DIR":         filepath.Join(cacheRoot, "pip"),
		"GOCACHE":               filepath.Join(cacheRoot, "go-build"),
	}
}

// applyDefaultPackageCacheEnvironment redirects stack-agnostic package-manager
// caches to ephemeral /tmp storage when neither the container nor the project
// explicitly configured them, keeping durable source volumes lean.
func applyDefaultPackageCacheEnvironment(values map[string]string, cacheRoot string) error {
	if cacheRoot == "" {
		cacheRoot = defaultPackageCacheDir
	}
	if err := os.MkdirAll(cacheRoot, 0755); err != nil {
		return nil
	}
	for name, defaultValue := range defaultPackageCacheEnv(cacheRoot) {
		if values != nil {
			if _, exists := values[name]; exists {
				continue
			}
		}
		if _, exists := os.LookupEnv(name); exists {
			continue
		}
		if err := os.Setenv(name, defaultValue); err != nil {
			return err
		}
		if values != nil {
			values[name] = defaultValue
		}
	}
	return nil
}

func readNativeActorUID() (string, error) {
	uid, err := os.ReadFile(nativeActorUIDPath)
	if err != nil {
		return "", err
	}
	actorUID := strings.TrimSpace(string(uid))
	if !protocol.UUIDPattern.MatchString(actorUID) {
		return "", errors.New("native Actor identity is invalid")
	}
	return actorUID, nil
}

func nativeProjectTrust() ([]byte, error) {
	var directory unix.Stat_t
	if unix.Lstat(trust.ProjectTrustDirectory, &directory) != nil ||
		directory.Mode&unix.S_IFMT != unix.S_IFDIR || directory.Uid != 0 ||
		directory.Gid != 0 || directory.Mode&0022 != 0 {
		return nil, errors.New("native Project public trust owner is unavailable")
	}
	fd, err := unix.Open(trust.ProjectTrustFile, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, errors.New("native Project public trust is unavailable")
	}
	file := os.NewFile(uintptr(fd), trust.ProjectTrustFile)
	defer file.Close()
	var info unix.Stat_t
	if unix.Fstat(fd, &info) != nil || info.Mode&unix.S_IFMT != unix.S_IFREG ||
		info.Uid != 0 || info.Gid != 0 || info.Mode&0022 != 0 || info.Nlink != 1 {
		return nil, errors.New("native Project public trust is not protected")
	}
	content, err := io.ReadAll(io.LimitReader(file, trust.BootstrapTrustLimit+1))
	if err != nil || !trust.ValidCertificates(content) {
		return nil, errors.New("native Project public trust is invalid")
	}
	return content, nil
}

// waitForNativeProjectTrust polls readTrust with a capped backoff (5ms -> 50ms)
// until a valid trust bundle is published or ctx ends.
func waitForNativeProjectTrust(ctx context.Context, readTrust func() ([]byte, error)) ([]byte, error) {
	for delay := 5 * time.Millisecond; ; delay = min(delay*2, 50*time.Millisecond) {
		if bundle, err := readTrust(); err == nil {
			return bundle, nil
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("native Project trust preparation is unconfirmed")
			}
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

func applyNativeProjectEnvironment(previous map[string]struct{}, environment procutil.RuntimeEnvironment) (map[string]string, map[string]struct{}, error) {
	values := map[string]string{
		"SSL_CERT_FILE": trust.ProjectTrustFile, "GIT_SSL_CAINFO": trust.ProjectTrustFile,
		"NODE_EXTRA_CA_CERTS": trust.ProjectTrustFile,
	}
	nextKeys := make(map[string]struct{}, len(environment.Bundle.Variables))
	for _, variable := range environment.Bundle.Variables {
		values[variable.Name] = variable.Value
		nextKeys[variable.Name] = struct{}{}
	}
	if previous == nil {
		// No bootstrap capability is inherited by Project preparation or services.
		for _, value := range os.Environ() {
			name, _, _ := strings.Cut(value, "=")
			if strings.HasPrefix(name, "KABIRO_") {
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
	for name, value := range values {
		if err := os.Setenv(name, value); err != nil {
			return nil, nil, err
		}
	}
	return values, nextKeys, nil
}

// Substrate starts this process directly as the OCI image's existing user.
// It creates no container, namespace, daemon or lifecycle supervisor.
func RunSubstrateProject(ctx context.Context) error {
	text := os.Getenv("KABIRO_NATIVE_PROJECT")
	if err := os.Unsetenv("KABIRO_NATIVE_PROJECT"); err != nil {
		return err
	}
	if os.Getpid() != 1 || os.Geteuid() == 0 || os.Getegid() == 0 {
		return errors.New("native Project requires non-root container PID1")
	}
	if err := procutil.ProtectProcess(); err != nil {
		return err
	}
	entry, err := decodeNativeProject(text)
	if err != nil {
		return err
	}
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 {
		return errors.New("native Project privileges could not be bounded")
	}
	actorUID, err := readNativeActorUID()
	if err != nil {
		return errors.New("native Project Actor identity is unavailable")
	}
	trustCtx, cancelTrust := context.WithTimeout(ctx, 120*time.Second)
	bundle, err := waitForNativeProjectTrust(trustCtx, nativeProjectTrust)
	cancelTrust()
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(bundle) {
		return errors.New("native Project serving trust is invalid")
	}
	client := newControlHTTPClient(&tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots})

	var appliedKeys map[string]struct{}
	fetchAndPrepareWork := func(fetchCtx context.Context, uid string) (runtimeEnvironmentByActorResponse, map[string]string, error) {
		reqCtx, cancel := context.WithTimeout(fetchCtx, 3*time.Minute)
		resp, err := readNativeProjectEnvironmentByActor(reqCtx, entry, uid, client)
		cancel()
		if err != nil {
			return runtimeEnvironmentByActorResponse{}, nil, err
		}
		if entry.Container == "work" && filepath.Base(checkoutRootForAssignment(resp.Assignment)) != "project" {
			return runtimeEnvironmentByActorResponse{}, nil, errors.New("native Work checkout does not match the Source mount")
		}
		values, nextKeys, err := applyNativeProjectEnvironment(appliedKeys, resp.Environment)
		if err != nil {
			return runtimeEnvironmentByActorResponse{}, nil, err
		}
		appliedKeys = nextKeys
		return resp, values, nil
	}

	resp, values, err := fetchAndPrepareWork(ctx, actorUID)
	if err != nil {
		return err
	}
	if entry.Container != "work" {
		path, err := exec.LookPath(entry.Command[0])
		if err != nil {
			return errors.New("native service entrypoint is unavailable")
		}
		return syscall.Exec(path, entry.Command, os.Environ())
	}
	if os.Geteuid() != 1000 || os.Getegid() != 1000 {
		return errors.New("native Work image must use the Source development UID/GID 1000")
	}
	finalizeWork := func(workCtx context.Context, resp runtimeEnvironmentByActorResponse, values map[string]string, uid string) (protocol.Assignment, string, error) {
		if err := applyDefaultPackageCacheEnvironment(values, defaultPackageCacheDir); err != nil {
			return protocol.Assignment{}, "", err
		}
		resp.Assignment.RuntimeEnvironment = values
		resp.Assignment.SetNativeActorUID(uid)
		if _, err := runPreparationIfNeeded(workCtx, resp.Assignment, entry.Preparation, ""); err != nil {
			return protocol.Assignment{}, "", err
		}
		return resp.Assignment, resp.ChildToken, nil
	}
	assignment, childToken, err := finalizeWork(ctx, resp, values, actorUID)
	if err != nil {
		return err
	}
	opts := childOptions{
		preparation:  entry.Preparation,
		readActorUID: readNativeActorUID,
		onFork: func(forkCtx context.Context, newUID string) (protocol.Assignment, string, error) {
			forkResp, forkValues, fetchErr := fetchAndPrepareWork(forkCtx, newUID)
			if fetchErr != nil {
				return protocol.Assignment{}, "", fetchErr
			}
			return finalizeWork(forkCtx, forkResp, forkValues, newUID)
		},
	}
	return runChild(ctx, assignment, childToken, opts)
}
