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
)

const nativeActorUIDPath = "/run/ate/identity/uid"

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
	if unix.Lstat(nativeProjectTrustDirectory, &directory) != nil ||
		directory.Mode&unix.S_IFMT != unix.S_IFDIR || directory.Uid != 0 ||
		directory.Gid != 0 || directory.Mode&0022 != 0 {
		return nil, errors.New("native Project public trust owner is unavailable")
	}
	fd, err := unix.Open(nativeProjectTrustFile, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, errors.New("native Project public trust is unavailable")
	}
	file := os.NewFile(uintptr(fd), nativeProjectTrustFile)
	defer file.Close()
	var info unix.Stat_t
	if unix.Fstat(fd, &info) != nil || info.Mode&unix.S_IFMT != unix.S_IFREG ||
		info.Uid != 0 || info.Gid != 0 || info.Mode&0022 != 0 || info.Nlink != 1 {
		return nil, errors.New("native Project public trust is not protected")
	}
	content, err := io.ReadAll(io.LimitReader(file, nativeBootstrapTrustLimit+1))
	if err != nil || !nativeBootstrapCertificates(content) {
		return nil, errors.New("native Project public trust is invalid")
	}
	return content, nil
}

// waitForNativeProjectTrust waits for trustDir to publish a valid trust bundle
// using Linux inotify (IN_MOVED_TO | IN_CREATE | IN_ATTRIB) with an immediate
// check right after adding the watch to avoid any race, eliminating sleep loops.
func waitForNativeProjectTrust(ctx context.Context, trustDir string, readTrust func() ([]byte, error)) ([]byte, error) {
	if trust, err := readTrust(); err == nil {
		return trust, nil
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
	if trust, err := readTrust(); err == nil {
		return trust, nil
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
			if trust, err := readTrust(); err == nil {
				return trust, nil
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
		if trust, err := readTrust(); err == nil {
			return trust, nil
		}
	}
}

func applyNativeProjectEnvironment(previous map[string]struct{}, environment runtimeEnvironment) (map[string]string, map[string]struct{}, error) {
	values := map[string]string{
		"SSL_CERT_FILE": nativeProjectTrustFile, "GIT_SSL_CAINFO": nativeProjectTrustFile,
		"NODE_EXTRA_CA_CERTS": nativeProjectTrustFile,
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
	if err := ProtectProcess(); err != nil {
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
	trust, err := waitForNativeProjectTrust(trustCtx, nativeProjectTrustDirectory, nativeProjectTrust)
	cancelTrust()
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(trust) {
		return errors.New("native Project serving trust is invalid")
	}
	client := &http.Client{Timeout: 15 * time.Second,
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment,
			TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	admission, cancel := context.WithTimeout(ctx, 3*time.Minute)
	var (
		environment runtimeEnvironment
		assignment  Assignment
		childToken  string
	)
	if entry.Version == 2 {
		resp, readErr := readNativeProjectEnvironmentByActor(admission, entry, actorUID, client)
		cancel()
		if readErr != nil {
			return readErr
		}
		environment, assignment, childToken = resp.Environment, resp.Assignment, resp.ChildToken
	} else {
		var readErr error
		environment, readErr = readNativeProjectEnvironment(admission, entry, actorUID, client)
		cancel()
		if readErr != nil {
			return readErr
		}
		assignment, childToken = entry.Assignment, entry.ChildToken
	}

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
	assignment.RuntimeEnvironment = values
	assignment.SetNativeActorUID(actorUID)
	if _, err := runPreparationIfNeeded(ctx, assignment, entry.Preparation, ""); err != nil {
		return err
	}
	opts := childOptions{preparation: entry.Preparation}
	if entry.Version == 2 {
		opts.readActorUID = func() (string, error) {
			return readNativeActorUID(nativeActorUIDPath)
		}
		opts.onFork = func(forkCtx context.Context, newUID string) (Assignment, string, error) {
			fetchCtx, cancelFetch := context.WithTimeout(forkCtx, 3*time.Minute)
			resp, fetchErr := readNativeProjectEnvironmentByActor(fetchCtx, entry, newUID, client)
			cancelFetch()
			if fetchErr != nil {
				return Assignment{}, "", fetchErr
			}
			if filepath.Base(checkoutRootForAssignment(resp.Assignment)) != "project" {
				return Assignment{}, "", errors.New("native Work checkout does not match the Source mount")
			}
			nextValues, nextKeys, envErr := applyNativeProjectEnvironment(appliedKeys, resp.Environment)
			if envErr != nil {
				return Assignment{}, "", envErr
			}
			appliedKeys = nextKeys
			resp.Assignment.RuntimeEnvironment = nextValues
			resp.Assignment.SetNativeActorUID(newUID)
			if _, prepErr := runPreparationIfNeeded(forkCtx, resp.Assignment, entry.Preparation, ""); prepErr != nil {
				return Assignment{}, "", prepErr
			}
			return resp.Assignment, resp.ChildToken, nil
		}
	}
	return runChild(ctx, assignment, childToken, opts)
}
