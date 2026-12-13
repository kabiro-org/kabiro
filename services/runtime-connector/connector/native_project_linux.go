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

func readNativeActorUID(path string) (string, error) {
	uid, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	actorUID := strings.TrimSpace(string(uid))
	if !nativeProjectActorUID.MatchString(actorUID) {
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

// waitForNativeProjectTrust waits for trustDir to publish a valid trust bundle
// using Linux inotify (IN_MOVED_TO | IN_CREATE | IN_ATTRIB) with an immediate
// check right after adding the watch to avoid any race, eliminating sleep loops.
func waitForNativeProjectTrust(ctx context.Context, trustDir string, readTrust func() ([]byte, error)) ([]byte, error) {
	if bundle, err := readTrust(); err == nil {
		return bundle, nil
	}
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errors.New("native Project trust preparation is unconfirmed")
		}
		return nil, err
	}
	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		return nil, errors.New("native Project trust watcher is unavailable")
	}
	defer func() { _ = unix.Close(fd) }()
	if _, err := unix.InotifyAddWatch(fd, trustDir, unix.IN_MOVED_TO|unix.IN_CREATE|unix.IN_ATTRIB); err != nil {
		return nil, errors.New("native Project trust watch registration failed")
	}
	// Immediate check after watch registration closes the TOCTOU window where
	// trust.pem was renamed into place before InotifyAddWatch completed.
	if bundle, err := readTrust(); err == nil {
		return bundle, nil
	}
	var wakePipe [2]int
	if err := unix.Pipe2(wakePipe[:], unix.O_CLOEXEC|unix.O_NONBLOCK); err != nil {
		return nil, errors.New("native Project trust wake pipe is unavailable")
	}
	defer func() { _ = unix.Close(wakePipe[0]) }()
	stopWake := make(chan struct{})
	wakeDone := make(chan struct{})
	go func() {
		defer close(wakeDone)
		defer func() { _ = unix.Close(wakePipe[1]) }()
		select {
		case <-ctx.Done():
		case <-stopWake:
		}
	}()
	defer func() {
		close(stopWake)
		<-wakeDone
	}()
	buffer := make([]byte, 4096)
	for {
		fds := []unix.PollFd{
			{Fd: int32(fd), Events: unix.POLLIN},
			{Fd: int32(wakePipe[0]), Events: unix.POLLIN},
		}
		_, pollErr := unix.Poll(fds, -1)
		if pollErr != nil {
			if errors.Is(pollErr, unix.EINTR) {
				continue
			}
			return nil, errors.New("native Project trust preparation is unconfirmed")
		}
		if fds[1].Revents&(unix.POLLIN|unix.POLLHUP|unix.POLLERR) != 0 || ctx.Err() != nil {
			if bundle, err := readTrust(); err == nil {
				return bundle, nil
			}
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("native Project trust preparation is unconfirmed")
			}
			return nil, ctx.Err()
		}
		for {
			_, readErr := unix.Read(fd, buffer)
			if readErr != nil {
				break
			}
		}
		if bundle, err := readTrust(); err == nil {
			return bundle, nil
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
	actorUID, err := readNativeActorUID(nativeActorUIDPath)
	if err != nil {
		return errors.New("native Project Actor identity is unavailable")
	}
	trustCtx, cancelTrust := context.WithTimeout(ctx, 120*time.Second)
	bundle, err := waitForNativeProjectTrust(trustCtx, trust.ProjectTrustDirectory, nativeProjectTrust)
	cancelTrust()
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(bundle) {
		return errors.New("native Project serving trust is invalid")
	}
	client := &http.Client{Timeout: 15 * time.Second,
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment,
			TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	admission, cancel := context.WithTimeout(ctx, 3*time.Minute)
	resp, err := readNativeProjectEnvironmentByActor(admission, entry, actorUID, client)
	cancel()
	if err != nil {
		return err
	}
	environment, assignment, childToken := resp.Environment, resp.Assignment, resp.ChildToken

	values, appliedKeys, err := applyNativeProjectEnvironment(nil, environment)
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
	if filepath.Base(checkoutRootForAssignment(assignment)) != "project" {
		return errors.New("native Work checkout does not match the Source mount")
	}
	if err := applyDefaultPackageCacheEnvironment(values, defaultPackageCacheDir); err != nil {
		return err
	}
	assignment.RuntimeEnvironment = values
	assignment.SetNativeActorUID(actorUID)
	if _, err := runPreparationIfNeeded(ctx, assignment, entry.Preparation, ""); err != nil {
		return err
	}
	opts := childOptions{
		preparation: entry.Preparation,
		readActorUID: func() (string, error) {
			return readNativeActorUID(nativeActorUIDPath)
		},
		onFork: func(forkCtx context.Context, newUID string) (protocol.Assignment, string, error) {
			fetchCtx, cancelFetch := context.WithTimeout(forkCtx, 3*time.Minute)
			resp, fetchErr := readNativeProjectEnvironmentByActor(fetchCtx, entry, newUID, client)
			cancelFetch()
			if fetchErr != nil {
				return protocol.Assignment{}, "", fetchErr
			}
			if filepath.Base(checkoutRootForAssignment(resp.Assignment)) != "project" {
				return protocol.Assignment{}, "", errors.New("native Work checkout does not match the Source mount")
			}
			nextValues, nextKeys, envErr := applyNativeProjectEnvironment(appliedKeys, resp.Environment)
			if envErr != nil {
				return protocol.Assignment{}, "", envErr
			}
			if envErr := applyDefaultPackageCacheEnvironment(nextValues, defaultPackageCacheDir); envErr != nil {
				return protocol.Assignment{}, "", envErr
			}
			appliedKeys = nextKeys
			resp.Assignment.RuntimeEnvironment = nextValues
			resp.Assignment.SetNativeActorUID(newUID)
			if _, prepErr := runPreparationIfNeeded(forkCtx, resp.Assignment, entry.Preparation, ""); prepErr != nil {
				return protocol.Assignment{}, "", prepErr
			}
			return resp.Assignment, resp.ChildToken, nil
		},
	}
	return runChild(ctx, assignment, childToken, opts)
}
