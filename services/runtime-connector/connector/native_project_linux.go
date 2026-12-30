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
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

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

func chownNativeDirectory(dir string, uid, gid int) error {
	// Open each component without following symlinks, including ancestors.
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(fd) }()
	if !filepath.IsAbs(dir) {
		return errors.New("native Project directory must be absolute")
	}
	for _, component := range strings.Split(strings.TrimPrefix(filepath.Clean(dir), "/"), "/") {
		next, openErr := unix.Openat(fd, component, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if openErr != nil {
			return openErr
		}
		_ = unix.Close(fd)
		fd = next
	}
	return unix.Fchown(fd, uid, gid)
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
	var swap *swappableHandler
	if entry.Container == "work" {
		actorListener, err := net.Listen("tcp", ":80")
		if err != nil {
			return errors.New("native Work HTTP listener on :80 is unavailable")
		}
		swap = &swappableHandler{}
		earlySrv := &http.Server{Handler: swap, ReadHeaderTimeout: actorReadHeaderTimeout, IdleTimeout: 60 * time.Second, MaxHeaderBytes: actorMaxHeaderBytes}
		go func() { _ = earlySrv.Serve(actorListener) }()
		defer context.AfterFunc(ctx, func() { _ = earlySrv.Close() })()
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
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_CAPSET, uintptr(unsafe.Pointer(&hdr)), uintptr(unsafe.Pointer(&data[0])), 0, 0, 0, 0); errno != 0 {
		return errors.New("native Project capabilities could not be cleared")
	}
	if err := procutil.ProtectProcess(); err != nil {
		return err
	}
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 {
		return errors.New("native Project privileges could not be bounded")
	}
	rawUID, err := os.ReadFile("/run/ate/identity/uid")
	actorUID := strings.TrimSpace(string(rawUID))
	if err != nil || !protocol.UUIDPattern.MatchString(actorUID) {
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
	client := &http.Client{
		Timeout:       15 * time.Second,
		Transport:     &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	reqCtx, cancelReq := context.WithTimeout(ctx, 3*time.Minute)
	resp, err := fetchRuntimeBootstrap(reqCtx, entry, actorUID, client)
	cancelReq()
	if err != nil {
		return err
	}
	values, err := applyNativeProjectEnvironment(trustFile, resp.Environment)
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
	err = workspacefiles.InitializeActor(initCtx, filepath.Dir(resp.Assignment.WorkspaceFolder), sourceInit)
	cancelInit()
	if err != nil {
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
	defer svc.Revoke()

	resp.Assignment.RuntimeEnvironment = values
	resp.Assignment.SetNativeActorUID(actorUID)
	resp.Assignment.SetNativeSource(companionSourceHandler(src, svc, sourceInit.WorkspaceID))
	return runConnector(ctx, resp.Assignment, resp.Token, nil, swap, entry.Preparation)
}
