package protocol

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
)

const AssignmentVersion = 1

var (
	IdentityPattern          = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	ChannelPattern           = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	languageExtensionPattern = regexp.MustCompile(`^\.[a-z0-9]{1,12}$`)
	EnvNamePattern           = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	UUIDPattern              = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	serviceName              = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc$`)
)

func ValidRepositoryURL(value string) bool {
	u, err := url.Parse(value)
	if err != nil || u.User != nil || strings.ContainsAny(value, "\r\n\x00") {
		return false
	}
	switch u.Scheme {
	case "https":
		return u.Host != ""
	case "file":
		return u.Host == "" && filepath.IsAbs(u.Path)
	case "http":
		return PrivateHost(u.Hostname())
	default:
		return false
	}
}

func PrivateHost(host string) bool {
	if host == "host.orb.internal" || host == "localhost" || serviceName.MatchString(host) {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil || addr.Zone() != "" {
		return false
	}
	addr = addr.Unmap()
	return addr.IsPrivate() || addr.IsLoopback()
}

type Assignment struct {
	Version            int                           `json:"version"`
	RuntimeAttemptID   string                        `json:"runtimeAttemptId"`
	WorkspaceFolder    string                        `json:"workspaceFolder"`
	RepositoryURL      string                        `json:"repositoryUrl"`
	Revision           string                        `json:"revision"`
	ControlURL         string                        `json:"controlUrl"`
	Interactive        bool                          `json:"interactive,omitempty"`
	Channels           []Channel                     `json:"channels"`
	Processes          []Process                     `json:"processes"`
	EnvironmentVersion *uint64                       `json:"environmentVersion,omitempty"`
	RuntimeEnvironment map[string]string             `json:"-"`
	LanguageServers    map[string]LanguageServerSpec `json:"languageServers,omitempty"`
	nativeActorUID     string
	nativeSource       http.Handler
}

func (a Assignment) NativeActorUID() string          { return a.nativeActorUID }
func (a *Assignment) SetNativeActorUID(u string)     { a.nativeActorUID = u }
func (a Assignment) NativeSource() http.Handler      { return a.nativeSource }
func (a *Assignment) SetNativeSource(h http.Handler) { a.nativeSource = h }

type Channel struct {
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Target     string `json:"target"`
	HealthPath string `json:"healthPath"`
}

type LanguageServerSpec struct {
	Command    []string `json:"command,omitempty"`
	Extensions []string `json:"extensions,omitempty"`
	Disabled   bool     `json:"disabled,omitempty"`
}

type Process struct {
	Name      string            `json:"name"`
	Label     string            `json:"label,omitempty"`
	Command   []string          `json:"command"`
	Env       map[string]string `json:"env,omitempty"`
	AutoStart *bool             `json:"autoStart,omitempty"`
}

func (p Process) ShouldAutoStart() bool { return p.AutoStart == nil || *p.AutoStart }

func (a Assignment) Validate() error {
	if len(a.LanguageServers) > 16 {
		return errors.New("at most 16 language server overrides are allowed")
	}
	for lang, spec := range a.LanguageServers {
		if !ChannelPattern.MatchString(lang) || (!spec.Disabled && len(spec.Command) == 0) || len(spec.Command) > 32 || len(spec.Extensions) > 16 || (spec.Extensions != nil && len(spec.Extensions) == 0) || (spec.Disabled && (len(spec.Command) > 0 || len(spec.Extensions) > 0)) {
			return fmt.Errorf("language server %q is invalid", lang)
		}
		for _, arg := range spec.Command {
			if strings.TrimSpace(arg) == "" || len(arg) > 1024 || strings.ContainsRune(arg, '\x00') {
				return fmt.Errorf("language server %q has invalid command", lang)
			}
		}
		for _, ext := range spec.Extensions {
			if !languageExtensionPattern.MatchString(ext) {
				return fmt.Errorf("language server %q has invalid extension", lang)
			}
		}
	}
	if a.Version != AssignmentVersion || a.RuntimeAttemptID == "" {
		return errors.New("assignment version or attempt identity is invalid")
	}
	if !filepath.IsAbs(a.WorkspaceFolder) || filepath.Clean(a.WorkspaceFolder) != a.WorkspaceFolder {
		return errors.New("workspace folder must be a clean absolute path")
	}
	seenCh := make(map[string]bool, len(a.Channels))
	for _, ch := range a.Channels {
		if ch.Name == "" || seenCh[ch.Name] {
			return fmt.Errorf("channel %q is missing or duplicated", ch.Name)
		}
		seenCh[ch.Name] = true
		if ch.Target != "" {
			if err := ValidateTarget(ch.Target); err != nil {
				return fmt.Errorf("channel %q: %w", ch.Name, err)
			}
		}
	}
	seenProc := make(map[string]bool, len(a.Processes))
	for _, proc := range a.Processes {
		if proc.Name == "" || len(proc.Command) == 0 || seenProc[proc.Name] {
			return fmt.Errorf("process %q is invalid or duplicated", proc.Name)
		}
		seenProc[proc.Name] = true
	}
	return nil
}

func ValidateTarget(value string) error {
	t, err := url.Parse(value)
	if err != nil || t.Scheme != "http" || t.Host == "" || t.User != nil || t.RawQuery != "" || t.Fragment != "" || t.Port() == "" || (t.Path != "" && t.Path != "/") {
		return errors.New("target must be an absolute local HTTP URL with a port and no path")
	}
	if host := t.Hostname(); host != "localhost" {
		if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
			return errors.New("target host must be loopback")
		}
	}
	return nil
}

func (a Assignment) Channel(name string) (Channel, bool) {
	for _, ch := range a.Channels {
		if ch.Name == name {
			return ch, true
		}
	}
	return Channel{}, false
}

func (a Assignment) Process(name string) (Process, bool) {
	for _, p := range a.Processes {
		if p.Name == name {
			return p, true
		}
	}
	return Process{}, false
}
