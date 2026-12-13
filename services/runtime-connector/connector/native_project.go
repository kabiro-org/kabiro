package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
)

var nativeProjectActorUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// Kabiro supplies this version: 2 entrypoint configuration; it is not Project
// JSON and never contains a Parent/native provisioner capability or registry credentials.
type nativeProject struct {
	Version         int                       `json:"version"`
	ProjectID       string                    `json:"projectId"`
	Container       string                    `json:"container"`
	ControlURL      string                    `json:"controlUrl"`
	EntryToken      string                    `json:"entryToken"`
	KabiroCA        string                    `json:"kabiroCA"`
	WorkspaceFolder string                    `json:"workspaceFolder,omitempty"`
	Preparation     *nativeProjectPreparation `json:"preparation,omitempty"`
	Command         []string                  `json:"command,omitempty"`
}

type runtimeEnvironmentByActorResponse struct {
	Environment procutil.RuntimeEnvironment `json:"environment"`
	Assignment  protocol.Assignment         `json:"assignment"`
	ChildToken  string                      `json:"childToken,omitempty"`
}

func controlHTTPOrigin(controlURL string) (*url.URL, error) {
	endpoint, err := url.Parse(controlURL)
	if err != nil || endpoint.Host == "" || endpoint.User != nil || endpoint.RawQuery != "" || endpoint.Fragment != "" {
		return nil, errors.New("control URL is invalid")
	}
	var scheme string
	switch endpoint.Scheme {
	case "wss", "https":
		scheme = "https"
	case "ws", "http":
		if !repositoryurl.PrivateHost(endpoint.Hostname()) {
			return nil, errors.New("control URL requires TLS outside private endpoints")
		}
		scheme = "http"
	default:
		return nil, errors.New("control URL scheme is unsupported")
	}
	return &url.URL{Scheme: scheme, Host: endpoint.Host}, nil
}

func decodeNativeProject(text string) (nativeProject, error) {
	if len(text) > 1<<20 {
		return nativeProject{}, errors.New("native Project entry is invalid")
	}
	var raw nativeProject
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&raw) != nil || decoder.Decode(new(any)) != io.EOF {
		return nativeProject{}, errors.New("native Project entry is invalid")
	}
	if raw.Version != 2 {
		return nativeProject{}, errors.New("native Project entry version is unsupported")
	}
	if !protocol.IdentityPattern.MatchString(raw.ProjectID) ||
		!protocol.IdentityPattern.MatchString(raw.Container) || raw.EntryToken == "" ||
		strings.ContainsAny(raw.EntryToken, "\x00\r\n ") {
		return nativeProject{}, errors.New("native Project entry identity is invalid")
	}
	if _, err := controlHTTPOrigin(raw.ControlURL); err != nil {
		return nativeProject{}, errors.New("native Project entry identity is invalid")
	}
	if raw.Container == "work" {
		if len(raw.Command) != 0 {
			return nativeProject{}, errors.New("native Work assignment is invalid")
		}
		if raw.WorkspaceFolder == "" || !filepath.IsAbs(raw.WorkspaceFolder) || filepath.Clean(raw.WorkspaceFolder) != raw.WorkspaceFolder {
			return nativeProject{}, errors.New("native Work workspace folder is invalid")
		}
		if raw.Preparation != nil && !nativeProjectCommand(raw.Preparation.Command) {
			return nativeProject{}, errors.New("native Work preparation command is invalid")
		}
	} else {
		if raw.Preparation != nil || !nativeProjectCommand(raw.Command) {
			return nativeProject{}, errors.New("native service received unsupported execution authority")
		}
	}
	return raw, nil
}

func nativeProjectCommand(argv []string) bool {
	if len(argv) == 0 || len(argv) > 128 {
		return false
	}
	for _, argument := range argv {
		if argument == "" || len(argument) > 4096 || strings.ContainsRune(argument, 0) {
			return false
		}
	}
	return true
}

func nativeProjectVariable(name string) bool {
	if !procutil.ValidateEnvironmentName(name) || strings.HasPrefix(name, "ATE_") {
		return false
	}
	switch strings.ToUpper(name) {
	case "SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY":
		return false
	}
	return true
}

type controlJSONMessages struct {
	boundExceeded string
	invalid       string
	unauthorized  string
	unavailable   string
}

func fetchControlJSON[T any](
	ctx context.Context,
	client *http.Client,
	controlURL string,
	path string,
	headers map[string]string,
	msgs controlJSONMessages,
) (T, error) {
	var zero T
	origin, err := controlHTTPOrigin(controlURL)
	if err != nil {
		return zero, err
	}
	origin.Path = path
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return zero, err
	}
	for k, v := range headers {
		request.Header.Set(k, v)
	}
	delay := 100 * time.Millisecond
	for {
		if err := ctx.Err(); err != nil {
			return zero, err
		}
		response, err := client.Do(request.Clone(ctx))
		if err == nil {
			if response.StatusCode == http.StatusOK {
				content, readErr := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
				response.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return zero, errors.New(msgs.boundExceeded)
				}
				var result T
				decoder := json.NewDecoder(bytes.NewReader(content))
				decoder.DisallowUnknownFields()
				if decoder.Decode(&result) != nil || decoder.Decode(new(any)) != io.EOF {
					return zero, errors.New(msgs.invalid)
				}
				return result, nil
			}
			response.Body.Close()
			if response.StatusCode != http.StatusConflict && response.StatusCode != http.StatusNotFound &&
				response.StatusCode != http.StatusBadGateway && response.StatusCode != http.StatusServiceUnavailable &&
				response.StatusCode != http.StatusGatewayTimeout {
				return zero, errors.New(msgs.unauthorized)
			}
		} else if !procutil.RetryRuntimeEnvironmentRead(err) {
			return zero, errors.New(msgs.unavailable)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return zero, ctx.Err()
		case <-timer.C:
		}
		delay = min(2*delay, 500*time.Millisecond)
	}
}

// readNativeProjectEnvironmentByActor fetches dynamic per-Actor environment,
// live Assignment (processes + channels), and childToken for version: 2
// native-project containers using /run/ate/identity/uid.
func readNativeProjectEnvironmentByActor(ctx context.Context, entry nativeProject, actorUID string, client *http.Client) (runtimeEnvironmentByActorResponse, error) {
	if _, err := controlHTTPOrigin(entry.ControlURL); err != nil || !nativeProjectActorUID.MatchString(actorUID) || !protocol.IdentityPattern.MatchString(entry.ProjectID) {
		return runtimeEnvironmentByActorResponse{}, errors.New("native Project admission identity is invalid")
	}
	result, err := fetchControlJSON[runtimeEnvironmentByActorResponse](
		ctx,
		client,
		entry.ControlURL,
		"/internal/runtime-environment/by-actor",
		map[string]string{
			"Authorization":              "Bearer " + entry.EntryToken,
			"X-Kabiro-Project-ID":        entry.ProjectID,
			"X-Kabiro-Runtime-Actor-UID": actorUID,
			"X-Kabiro-Runtime-Container": entry.Container,
		},
		controlJSONMessages{
			boundExceeded: "native Project environment exceeds its bound",
			invalid:       "native Project environment is invalid",
			unauthorized:  "native Project execution was not authorized",
			unavailable:   "native Project serving identity is unavailable",
		},
	)
	if err != nil {
		return runtimeEnvironmentByActorResponse{}, err
	}
	expectedEnvVersion := result.Environment.Version
	if result.Assignment.EnvironmentVersion != nil {
		expectedEnvVersion = *result.Assignment.EnvironmentVersion
	}
	if result.Environment.Validate(expectedEnvVersion) != nil {
		return runtimeEnvironmentByActorResponse{}, errors.New("native Project environment is invalid")
	}
	for _, variable := range result.Environment.Bundle.Variables {
		if !variable.Runtime || !nativeProjectVariable(variable.Name) {
			return runtimeEnvironmentByActorResponse{}, errors.New("native Project received non-runtime authority")
		}
	}
	if entry.Container == "work" {
		if result.Assignment.Validate() != nil || result.ChildToken == "" ||
			strings.ContainsAny(result.ChildToken, "\x00\r\n ") ||
			result.Assignment.RepositoryIdentity != entry.ProjectID {
			return runtimeEnvironmentByActorResponse{}, errors.New("native Work assignment is invalid")
		}
	} else if result.ChildToken != "" || result.Assignment.RepositoryURL != "" ||
		result.Assignment.RepositoryIdentity != "" || result.Assignment.WorkspaceFolder != "" ||
		result.Assignment.ConnectorStateDir != "" ||
		len(result.Assignment.Channels) != 0 || len(result.Assignment.Processes) != 0 {
		return runtimeEnvironmentByActorResponse{}, errors.New("native service received unsupported execution authority")
	}
	return result, nil
}
