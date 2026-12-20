package connector

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/control"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/trust"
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

func nativeProjectTrust() ([]byte, error) {
	content, err := os.ReadFile(trust.ProjectTrustFile)
	if err != nil {
		return nil, errors.New("native Project public trust is unavailable")
	}
	if !trust.ValidCertificates(content) {
		return nil, errors.New("native Project public trust is invalid")
	}
	return content, nil
}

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
		"SSL_CERT_FILE": trust.ProjectTrustFile, "GIT_SSL_CAINFO": trust.ProjectTrustFile, "NODE_EXTRA_CA_CERTS": trust.ProjectTrustFile,
	}
	nextKeys := make(map[string]struct{}, len(environment.Bundle.Variables))
	for _, v := range environment.Bundle.Variables {
		values[v.Name] = v.Value
		nextKeys[v.Name] = struct{}{}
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

func dropNativeProjectToNonRoot(container string, command []string) error {
	uid, gid := 1000, 1000
	if container != "work" {
		candidates, joined := []string{container}, strings.ToLower(strings.Join(command, " "))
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

func reportPreChildFailure(ctx context.Context, assignment protocol.Assignment, childToken string, cause error) {
	if childToken == "" || assignment.ControlURL == "" {
		return
	}
	rCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if conn, err := control.Dial(rCtx, assignment, "child", childToken); err == nil {
		defer conn.Close()
		_ = conn.Write(protocol.Message{Type: "status", Phase: "failed", Error: cause.Error()})
	}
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
		if err := dropNativeProjectToNonRoot(entry.Container, entry.Command); err != nil {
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
	fetchAndPrepare := func(fetchCtx context.Context, uid string) (runtimeEnvironmentByActorResponse, map[string]string, error) {
		reqCtx, cancel := context.WithTimeout(fetchCtx, 3*time.Minute)
		resp, err := readNativeProjectEnvironmentByActor(reqCtx, entry, uid, client)
		cancel()
		if err != nil {
			return runtimeEnvironmentByActorResponse{}, nil, err
		}
		checkoutRoot := resp.Assignment.CheckoutFolder
		if checkoutRoot == "" {
			checkoutRoot = resp.Assignment.WorkspaceFolder
		}
		if entry.Container == "work" && filepath.Base(checkoutRoot) != "project" {
			return runtimeEnvironmentByActorResponse{}, nil, errors.New("native Work checkout does not match the Source mount")
		}
		values, nextKeys, err := applyNativeProjectEnvironment(appliedKeys, resp.Environment)
		if err != nil {
			return runtimeEnvironmentByActorResponse{}, nil, err
		}
		appliedKeys = nextKeys
		return resp, values, nil
	}

	resp, values, err := fetchAndPrepare(ctx, actorUID)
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
		err := errors.New("native Work image must use the Source development UID/GID 1000")
		reportPreChildFailure(ctx, resp.Assignment, resp.ChildToken, err)
		return err
	}
	procutil.StartPID1ZombieReaper(ctx)
	finalizeWork := func(workCtx context.Context, resp runtimeEnvironmentByActorResponse, values map[string]string, uid string) (protocol.Assignment, string, error) {
		resp.Assignment.RuntimeEnvironment = values
		resp.Assignment.SetNativeActorUID(uid)
		if err := runPreparation(workCtx, resp.Assignment, entry.Preparation); err != nil {
			return protocol.Assignment{}, "", err
		}
		return resp.Assignment, resp.ChildToken, nil
	}
	assignment, childToken, err := finalizeWork(ctx, resp, values, actorUID)
	if err != nil {
		reportPreChildFailure(ctx, resp.Assignment, resp.ChildToken, err)
		return err
	}
	return runChild(ctx, assignment, childToken, childOptions{
		readActorUID: readNativeActorUID,
		onFork: func(forkCtx context.Context, newUID string) (protocol.Assignment, string, error) {
			r, vals, err := fetchAndPrepare(forkCtx, newUID)
			if err != nil {
				return protocol.Assignment{}, "", err
			}
			return finalizeWork(forkCtx, r, vals, newUID)
		},
	})
}
