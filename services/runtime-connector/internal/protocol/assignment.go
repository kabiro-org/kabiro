package protocol

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
)

type SourceRequest struct {
	Method  string
	Path    string
	Headers map[string]string
	Body    io.Reader
}

type SourceHandler func(ctx context.Context, req SourceRequest, w http.ResponseWriter)

const AssignmentVersion = 1

var (
	IdentityPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	ChannelPattern  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	EnvNamePattern  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	UUIDPattern     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	serviceName     = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc$`)
)

func ValidRepositoryURL(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil || parsed.User != nil || strings.ContainsAny(value, "\r\n\x00") {
		return false
	}
	switch parsed.Scheme {
	case "https":
		return parsed.Host != ""
	case "file":
		return parsed.Host == "" && filepath.IsAbs(parsed.Path)
	case "http":
		return PrivateHost(parsed.Hostname())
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
	Version            int               `json:"version"`
	RuntimeAttemptID   string            `json:"runtimeAttemptId"`
	Generation         uint64            `json:"generation"`
	WorkspaceFolder    string            `json:"workspaceFolder"`
	CheckoutFolder     string            `json:"checkoutFolder,omitempty"`
	RepositoryURL      string            `json:"repositoryUrl"`
	RepositoryIdentity string            `json:"repositoryIdentity"`
	Revision           string            `json:"revision"`
	ActorTemplatePath  string            `json:"actorTemplatePath"`
	ControlURL         string            `json:"controlUrl"`
	Channels           []Channel         `json:"channels"`
	Processes          []Process         `json:"processes"`
	ConnectorStateDir  string            `json:"connectorStateDir,omitempty"`
	EnvironmentVersion *uint64           `json:"environmentVersion,omitempty"`
	RuntimeEnvironment map[string]string `json:"-"`
	nativeActorUID     string
	nativeSource       SourceHandler
}

func (a Assignment) NativeActorUID() string           { return a.nativeActorUID }
func (a *Assignment) SetNativeActorUID(u string)      { a.nativeActorUID = u }
func (a Assignment) NativeSource() SourceHandler      { return a.nativeSource }
func (a *Assignment) SetNativeSource(h SourceHandler) { a.nativeSource = h }

type Channel struct {
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Target     string `json:"target"`
	HealthPath string `json:"healthPath"`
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
	if a.Version != AssignmentVersion || a.RuntimeAttemptID == "" || a.Generation == 0 {
		return errors.New("assignment version, attempt identity, or generation is invalid")
	}
	if !filepath.IsAbs(a.WorkspaceFolder) || filepath.Clean(a.WorkspaceFolder) != a.WorkspaceFolder {
		return errors.New("workspace folder must be a clean absolute path")
	}
	if a.CheckoutFolder != "" {
		rel, err := filepath.Rel(a.CheckoutFolder, a.WorkspaceFolder)
		if !filepath.IsAbs(a.CheckoutFolder) || filepath.Clean(a.CheckoutFolder) != a.CheckoutFolder || err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return errors.New("checkout folder must be a clean absolute ancestor of the workspace folder")
		}
	}
	if !ValidRepositoryURL(a.RepositoryURL) {
		return errors.New("repository URL must use HTTPS, file, or a private Kabiro endpoint without credentials")
	}
	if filepath.IsAbs(a.ActorTemplatePath) || filepath.Clean(a.ActorTemplatePath) != a.ActorTemplatePath || strings.HasPrefix(a.ActorTemplatePath, "..") {
		return errors.New("Project ActorTemplate path must stay within the workspace")
	}
	ctrl, err := url.Parse(a.ControlURL)
	if err != nil || (ctrl.Scheme != "ws" && ctrl.Scheme != "wss") || ctrl.Host == "" || ctrl.User != nil || (ctrl.Scheme == "ws" && !PrivateHost(ctrl.Hostname())) {
		return errors.New("control URL is invalid or requires wss")
	}
	if len(a.Channels) == 0 {
		return errors.New("assignment must declare at least one channel")
	}
	seenCh := make(map[string]bool, len(a.Channels))
	for _, ch := range a.Channels {
		if ch.Name == "" || seenCh[ch.Name] {
			return fmt.Errorf("channel %q is missing or duplicated", ch.Name)
		}
		seenCh[ch.Name] = true
		if ch.Kind == "ide" {
			if ch.Target != "" || ch.HealthPath != "" {
				return errors.New("interactive capability cannot declare an editor target")
			}
		} else if err := ValidateTarget(ch.Target); err != nil {
			return fmt.Errorf("channel %q: %w", ch.Name, err)
		}
	}
	seenProc := make(map[string]bool, len(a.Processes))
	for _, proc := range a.Processes {
		if proc.Name == "" || len(proc.Command) == 0 || seenProc[proc.Name] {
			return fmt.Errorf("process %q is invalid or duplicated", proc.Name)
		}
		seenProc[proc.Name] = true
		for k, v := range proc.Env {
			if !EnvNamePattern.MatchString(k) || strings.ContainsRune(v, 0) {
				return fmt.Errorf("process %q has an invalid environment entry", proc.Name)
			}
		}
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
