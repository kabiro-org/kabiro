package procutil

import (
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"kabiro.dev/services/runtime-connector/internal/protocol"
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

func ValidateEnvironmentName(name string) bool {
	if !protocol.EnvNamePattern.MatchString(name) {
		return false
	}
	for _, prefix := range []string{"KABIRO_", "KUBERNETES_"} {
		if strings.HasPrefix(name, prefix) {
			return false
		}
	}
	for _, reserved := range []string{"PATH", "HOME", "LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "ENV", "SHELL", "IFS", "CDPATH", "ENV_SUPATH"} {
		if name == reserved {
			return false
		}
	}
	return true
}

func (environment RuntimeEnvironment) Validate(version uint64) error {
	invalid := errors.New("Runtime environment configuration is invalid")
	if environment.Version != version || len(environment.Bundle.Variables) > 256 {
		return invalid
	}
	names := map[string]bool{}
	for _, variable := range environment.Bundle.Variables {
		if !ValidateEnvironmentName(variable.Name) || names[variable.Name] || len(variable.Value) > 65536 || strings.ContainsRune(variable.Value, 0) {
			return invalid
		}
		names[variable.Name] = true
	}
	return nil
}

func RetryRuntimeEnvironmentRead(err error) bool {
	var untrusted x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var certificate x509.CertificateInvalidError
	if errors.As(err, &untrusted) || errors.As(err, &hostname) || errors.As(err, &certificate) {
		return false
	}
	var lookup *net.DNSError
	if errors.As(err, &lookup) {
		// Native egress denial is NXDOMAIN, not permission to try another host.
		return !lookup.IsNotFound && (lookup.IsTemporary || lookup.IsTimeout)
	}
	var request *url.Error
	if errors.As(err, &request) {
		switch request.Err.Error() {
		case "Unable to connect", http.StatusText(http.StatusInternalServerError), http.StatusText(http.StatusBadGateway),
			http.StatusText(http.StatusServiceUnavailable), http.StatusText(http.StatusGatewayTimeout):
			return true
		}
	}
	var transient net.Error
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, net.ErrClosed) || errors.Is(err, syscall.ECONNRESET) ||
		errors.Is(err, syscall.ECONNREFUSED) ||
		(errors.As(err, &transient) && transient.Timeout())
}

func AssignedEnvironment(base []string, values map[string]string) []string {
	result := make([]string, 0, len(base)+len(values))
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		if _, replace := values[name]; !replace {
			result = append(result, entry)
		}
	}
	for name, value := range values {
		result = append(result, name+"="+value)
	}
	return result
}

// WorkspaceToolDirs returns project-local tool directories that should be
// searchable on PATH for apps, terminals, and commands inside a workspace.
func WorkspaceToolDirs(workspace string) []string {
	if workspace == "" {
		return nil
	}
	var dirs []string
	for _, rel := range []string{".kabiro-tools/bin", ".venv/bin", "node_modules/.bin"} {
		candidate := filepath.Join(workspace, rel)
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			dirs = append(dirs, candidate)
		}
	}
	return dirs
}

// AppendWorkspaceToolPath appends existing workspace-local tool directories
// (.kabiro-tools/bin, .venv/bin, node_modules/.bin) after system PATH entries
// so project tools like pnpm are discoverable without allowing untrusted repos
// to shadow system binaries (/bin/sh, git, env, node).
func AppendWorkspaceToolPath(workspace string, base []string) []string {
	dirs := WorkspaceToolDirs(workspace)
	if len(dirs) == 0 {
		return base
	}
	suffix := strings.Join(dirs, string(os.PathListSeparator))
	out := make([]string, len(base))
	copy(out, base)
	for i, entry := range out {
		if strings.HasPrefix(entry, "PATH=") {
			existing := strings.TrimPrefix(entry, "PATH=")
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

// ResolveWorkspaceExecutable resolves a bare executable name (such as "pnpm")
// against system PATH first, falling back to workspace-local tool directories
// only when not provided by the container image.
func ResolveWorkspaceExecutable(workspace, name string) string {
	if workspace == "" || name == "" || strings.ContainsRune(name, filepath.Separator) {
		return name
	}
	if _, err := exec.LookPath(name); err == nil {
		return name
	}
	for _, dir := range WorkspaceToolDirs(workspace) {
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return name
}
