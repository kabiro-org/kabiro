package procutil

import (
	"bytes"
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/creack/pty"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	ChannelReadinessTimeout         = 420 * time.Second
	OnDemandChannelReadinessTimeout = 120 * time.Second
	ChannelReadinessPollInterval    = 100 * time.Millisecond
	GitOperationTimeout             = 45 * time.Second
	GitRemoteTimeout                = 3 * time.Minute
	BrowserOpenTimeout              = 25 * time.Second
	BrowserCallTimeout              = 15 * time.Second
	ControlHandshakeTimeout         = 15 * time.Second
	ControlWriteTimeout             = 15 * time.Second
	ControlPingInterval             = 10 * time.Second
	ControlReadTimeout              = 90 * time.Second
	ControlReadQueueLimit           = 8
	ControlReconnectMin             = 50 * time.Millisecond
	ControlReconnectMax             = 1 * time.Second
	ParentOperationQueueLimit       = 8

	ProjectTrustDirectory    = "/run/kabiro-public"
	ProjectTrustFile         = "/run/kabiro-public/trust.pem"
	BootstrapTrustProjection = "/run/ate/egress-trust-bundle/trust-bundle.pem"
	BootstrapStateDirectory  = "/var/lib/kabiro/control"
	BootstrapTrustLimit      = 2 << 20
)

var (
	CommandIDPattern              = protocol.UUIDPattern
	blockedProtectedPrefixes      = []string{"LD_", "DYLD_", "KABIRO_", "KUBERNETES_", "OPENCODE_"}
	blockedProtectedNames         = []string{"PATH", "HOME", "SHELL", "USER", "IFS", "ENV", "BASH_ENV", "CDPATH", "ENV_SUPATH"}
	blockedLanguageLoaderPrefixes = []string{"LD_", "DYLD_", "BUN_INSPECT", "BUN_CONFIG"}
	blockedLanguageLoaderNames    = []string{"NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS"}
)

type EnvironmentVariable struct {
	Name         string `json:"name"`
	Value        string `json:"value"`
	Runtime      bool   `json:"runtime"`
	Verification bool   `json:"verification"`
}

type EnvironmentBundle struct {
	Variables []EnvironmentVariable `json:"variables"`
}

type RuntimeEnvironment struct {
	Version uint64            `json:"version"`
	Bundle  EnvironmentBundle `json:"bundle"`
}

func matchesBlockedEnv(name string, names, prefixes []string) bool {
	upper := strings.ToUpper(name)
	return slices.Contains(names, upper) || slices.ContainsFunc(prefixes, func(p string) bool { return strings.HasPrefix(upper, p) })
}

func ValidateEnvironmentName(name string) bool {
	return protocol.EnvNamePattern.MatchString(name) && !matchesBlockedEnv(name, blockedProtectedNames, blockedProtectedPrefixes)
}

func AllowedClientEnv(name, value string) bool {
	return len(name) <= 64 && len(value) <= 4096 && !strings.ContainsRune(value, 0) && ValidateEnvironmentName(name)
}

func FilterLanguageEnvironment(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		if name, _, _ := strings.Cut(entry, "="); !matchesBlockedEnv(name, blockedLanguageLoaderNames, blockedLanguageLoaderPrefixes) {
			out = append(out, entry)
		}
	}
	return out
}

func WorkspaceEnvironment(workspace string, runtimeEnv, extraEnv map[string]string, term string) []string {
	env := AppendWorkspaceToolPath(workspace, AssignedEnvironment(os.Environ(), runtimeEnv))
	if term != "" {
		env = append(env, "TERM="+term)
	}
	for k, v := range extraEnv {
		env = append(env, k+"="+v)
	}
	return env
}

func StartWorkspacePTY(cmd *exec.Cmd, workspace string, runtimeEnv, extraEnv map[string]string, term string, size pty.Winsize) (*os.File, error) {
	if workspace != "" {
		cmd.Dir = workspace
	}
	cmd.Env = WorkspaceEnvironment(workspace, runtimeEnv, extraEnv, term)
	return pty.StartWithSize(cmd, &size)
}

func (e RuntimeEnvironment) Validate(version uint64) error {
	invalid := errors.New("Runtime environment configuration is invalid")
	if e.Version != version || len(e.Bundle.Variables) > 256 {
		return invalid
	}
	names := make(map[string]bool, len(e.Bundle.Variables))
	for _, v := range e.Bundle.Variables {
		if !ValidateEnvironmentName(v.Name) || names[v.Name] || len(v.Value) > 65536 || strings.ContainsRune(v.Value, 0) {
			return invalid
		}
		names[v.Name] = true
	}
	return nil
}

func RetryRuntimeEnvironmentRead(err error) bool {
	var (
		untrusted x509.UnknownAuthorityError
		hostname  x509.HostnameError
		certErr   x509.CertificateInvalidError
		lookup    *net.DNSError
		reqErr    *url.Error
		transient net.Error
	)
	if errors.As(err, &untrusted) || errors.As(err, &hostname) || errors.As(err, &certErr) {
		return false
	}
	if errors.As(err, &lookup) {
		return !lookup.IsNotFound && (lookup.IsTemporary || lookup.IsTimeout)
	}
	if errors.As(err, &reqErr) {
		switch reqErr.Err.Error() {
		case "Unable to connect", http.StatusText(http.StatusInternalServerError), http.StatusText(http.StatusBadGateway), http.StatusText(http.StatusServiceUnavailable), http.StatusText(http.StatusGatewayTimeout):
			return true
		}
	}
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, net.ErrClosed) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) || (errors.As(err, &transient) && transient.Timeout())
}

func AssignedEnvironment(base []string, values map[string]string) []string {
	out := make([]string, 0, len(base)+len(values))
	for _, entry := range base {
		if name, _, _ := strings.Cut(entry, "="); values[name] == "" {
			if _, replace := values[name]; !replace {
				out = append(out, entry)
			}
		}
	}
	for k, v := range values {
		out = append(out, k+"="+v)
	}
	return out
}

func WorkspaceToolDirs(workspace string) []string {
	if workspace == "" {
		return nil
	}
	var dirs []string
	for _, rel := range []string{".kabiro-tools/bin", ".venv/bin", "node_modules/.bin"} {
		if c := filepath.Join(workspace, rel); func() bool { i, e := os.Stat(c); return e == nil && i.IsDir() }() {
			dirs = append(dirs, c)
		}
	}
	return dirs
}

func AppendWorkspaceToolPath(workspace string, base []string) []string {
	dirs := WorkspaceToolDirs(workspace)
	if len(dirs) == 0 {
		return base
	}
	suffix, out := strings.Join(dirs, string(os.PathListSeparator)), slices.Clone(base)
	for i, entry := range out {
		if existing, ok := strings.CutPrefix(entry, "PATH="); ok {
			if existing != "" {
				out[i] = "PATH=" + existing + string(os.PathListSeparator) + suffix
			} else {
				out[i] = "PATH=" + suffix
			}
			return out
		}
	}
	return append(out, "PATH="+suffix)
}

func ResolveWorkspaceExecutable(workspace, name string) string {
	if workspace == "" || name == "" || strings.ContainsRune(name, filepath.Separator) {
		return name
	}
	if _, err := exec.LookPath(name); err == nil {
		return name
	}
	for _, dir := range WorkspaceToolDirs(workspace) {
		c := filepath.Join(dir, name)
		if info, err := os.Stat(c); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return c
		}
	}
	return name
}

func DefaultShell() string {
	for _, c := range []string{os.Getenv("SHELL"), "/bin/bash", "/bin/sh"} {
		if filepath.IsAbs(c) {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	return "/bin/sh"
}

func WriteFileAtomic(p string, data []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(p), ".kabiro-tmp-*")
	if err != nil {
		return err
	}
	tmp, ok := f.Name(), false
	defer func() {
		if !ok {
			_ = f.Close()
			_ = os.Remove(tmp)
		}
	}()
	if err := f.Chmod(mode); err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		return err
	}
	ok = true
	return nil
}

func OwnedCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	PrepareAssignedProcess(cmd)
	cmd.Cancel = func() error { StopAssignedProcess(cmd); return nil }
	cmd.WaitDelay = 2 * time.Second
	return cmd
}

func ValidCertificates(data []byte) bool {
	return len(data) > 0 && len(data) <= BootstrapTrustLimit &&
		!bytes.Contains(data, []byte("PRIVATE KEY")) &&
		x509.NewCertPool().AppendCertsFromPEM(data)
}

func PrepareBootstrapTrustBundle(directory string, native []byte, kabiro string) (string, []byte, error) {
	denied := errors.New("native bootstrap public trust is unavailable")
	if !ValidCertificates(native) {
		return "", nil, denied
	}
	expected := bytes.Clone(native)
	if kabiro != "" {
		if !ValidCertificates([]byte(kabiro)) || len(native)+1+len(kabiro) > BootstrapTrustLimit {
			return "", nil, denied
		}
		expected = append(append(expected, '\n'), kabiro...)
	}
	if err := os.MkdirAll(directory, 0700); err != nil {
		return "", nil, denied
	}
	path := filepath.Join(directory, "trust.pem")
	if current, err := os.ReadFile(path); err == nil && bytes.Equal(current, expected) {
		return path, expected, nil
	}
	if err := WriteFileAtomic(path, expected, 0600); err != nil {
		return "", nil, denied
	}
	return path, expected, nil
}
