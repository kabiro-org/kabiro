package connector

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
)

var nativeProjectActorUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// Kabiro supplies this entrypoint configuration; it is not Project JSON and
// never contains a Parent/native provisioner capability or registry credentials.
type nativeProject struct {
	Version         int                       `json:"version,omitempty"`
	ProjectID       string                    `json:"projectId,omitempty"`
	Container       string                    `json:"container"`
	ControlURL      string                    `json:"controlUrl,omitempty"`
	EntryToken      string                    `json:"entryToken"`
	KabiroCA        string                    `json:"kabiroCA"`
	WorkspaceFolder string                    `json:"workspaceFolder,omitempty"`
	Assignment      Assignment                `json:"assignment"`
	ChildToken      string                    `json:"childToken,omitempty"`
	Preparation     *nativeProjectPreparation `json:"preparation,omitempty"`
	Command         []string                  `json:"command,omitempty"`
}

type nativeProjectV1 struct {
	Version     int                       `json:"version,omitempty"`
	Container   string                    `json:"container"`
	EntryToken  string                    `json:"entryToken"`
	KabiroCA    string                    `json:"kabiroCA"`
	Assignment  Assignment                `json:"assignment"`
	ChildToken  string                    `json:"childToken,omitempty"`
	Preparation *nativeProjectPreparation `json:"preparation,omitempty"`
	Command     []string                  `json:"command,omitempty"`
}

type nativeProjectV2 struct {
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
	Environment runtimeEnvironment `json:"environment"`
	Assignment  Assignment         `json:"assignment"`
	ChildToken  string             `json:"childToken,omitempty"`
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
	var probe struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal([]byte(text), &probe); err != nil {
		return nativeProject{}, errors.New("native Project entry is invalid")
	}
	switch probe.Version {
	case 0, 1:
		return decodeNativeProjectV1(text)
	case 2:
		return decodeNativeProjectV2(text)
	default:
		return nativeProject{}, errors.New("native Project entry version is unsupported")
	}
}

func decodeNativeProjectV1(text string) (nativeProject, error) {
	var raw nativeProjectV1
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&raw) != nil || decoder.Decode(new(any)) != io.EOF {
		return nativeProject{}, errors.New("native Project entry is invalid")
	}
	entry := nativeProject{
		Version:     1,
		Container:   raw.Container,
		EntryToken:  raw.EntryToken,
		KabiroCA:    raw.KabiroCA,
		Assignment:  raw.Assignment,
		ChildToken:  raw.ChildToken,
		Preparation: raw.Preparation,
		Command:     raw.Command,
	}
	assignment := entry.Assignment
	endpoint, err := url.Parse(assignment.ControlURL)
	if !identityPattern.MatchString(entry.Container) || entry.EntryToken == "" ||
		strings.ContainsAny(entry.EntryToken, "\x00\r\n ") || assignment.Version != AssignmentVersion ||
		!identityPattern.MatchString(assignment.RuntimeAttemptID) || assignment.Generation == 0 ||
		assignment.EnvironmentVersion == nil || err != nil || endpoint.Scheme != "wss" ||
		endpoint.Host == "" || endpoint.User != nil || endpoint.Path != "/internal/runtime-connect" ||
		endpoint.RawQuery != "" || endpoint.Fragment != "" {
		return nativeProject{}, errors.New("native Project entry identity is invalid")
	}
	if entry.Container == "work" {
		if assignment.Validate() != nil || entry.ChildToken == "" || len(entry.Command) != 0 {
			return nativeProject{}, errors.New("native Work assignment is invalid")
		}
		if entry.Preparation != nil && !nativeProjectCommand(entry.Preparation.Command) {
			return nativeProject{}, errors.New("native Work preparation command is invalid")
		}
	} else if entry.ChildToken != "" || entry.Preparation != nil ||
		assignment.RepositoryURL != "" || assignment.RepositoryIdentity != "" ||
		assignment.WorkspaceFolder != "" || assignment.RemoteWorkspaceFolder != "" ||
		assignment.ConnectorStateDir != "" || len(assignment.Channels) != 0 ||
		len(assignment.Processes) != 0 || !nativeProjectCommand(entry.Command) {
		return nativeProject{}, errors.New("native service received unsupported execution authority")
	}
	return entry, nil
}

func decodeNativeProjectV2(text string) (nativeProject, error) {
	var raw nativeProjectV2
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&raw) != nil || decoder.Decode(new(any)) != io.EOF {
		return nativeProject{}, errors.New("native Project entry is invalid")
	}
	if raw.Version != 2 || !identityPattern.MatchString(raw.ProjectID) ||
		!identityPattern.MatchString(raw.Container) || raw.EntryToken == "" ||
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
	return nativeProject{
		Version:         2,
		ProjectID:       raw.ProjectID,
		Container:       raw.Container,
		ControlURL:      raw.ControlURL,
		EntryToken:      raw.EntryToken,
		KabiroCA:        raw.KabiroCA,
		WorkspaceFolder: raw.WorkspaceFolder,
		Preparation:     raw.Preparation,
		Command:         raw.Command,
	}, nil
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
	if !validateEnvironmentName(name) || strings.HasPrefix(name, "ATE_") {
		return false
	}
	switch strings.ToUpper(name) {
	case "SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY":
		return false
	}
	return true
}

// Waiting for Source is a fixed authenticated GET, not a lifecycle retry.
// Neither a pending lease nor a transport failure grants Project execution.
func readNativeProjectEnvironment(ctx context.Context, entry nativeProject, actorUID string, client *http.Client) (runtimeEnvironment, error) {
	endpoint, err := url.Parse(entry.Assignment.ControlURL)
	if err != nil || endpoint.Scheme != "wss" || !nativeProjectActorUID.MatchString(actorUID) ||
		entry.Assignment.EnvironmentVersion == nil {
		return runtimeEnvironment{}, errors.New("native Project admission identity is invalid")
	}
	endpoint.Scheme, endpoint.Path, endpoint.RawQuery, endpoint.Fragment = "https", "/internal/runtime-environment/"+entry.Assignment.RuntimeAttemptID, "", ""
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return runtimeEnvironment{}, err
	}
	request.Header.Set("Authorization", "Bearer "+entry.EntryToken)
	request.Header.Set("X-Kabiro-Runtime-Generation", fmt.Sprint(entry.Assignment.Generation))
	request.Header.Set("X-Kabiro-Runtime-Actor-UID", actorUID)
	request.Header.Set("X-Kabiro-Runtime-Container", entry.Container)
	delay := 100 * time.Millisecond
	for {
		if err := ctx.Err(); err != nil {
			return runtimeEnvironment{}, err
		}
		response, err := client.Do(request.Clone(ctx))
		if err == nil {
			if response.StatusCode == http.StatusOK {
				var environment runtimeEnvironment
				content, readErr := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
				response.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return runtimeEnvironment{}, errors.New("native Project environment exceeds its bound")
				}
				decoder := json.NewDecoder(strings.NewReader(string(content)))
				decoder.DisallowUnknownFields()
				decodeErr := decoder.Decode(&environment)
				if decodeErr == nil && decoder.Decode(new(any)) != io.EOF {
					decodeErr = errors.New("native Project environment contains trailing data")
				}
				if decodeErr != nil || environment.Validate(*entry.Assignment.EnvironmentVersion) != nil {
					return runtimeEnvironment{}, errors.New("native Project environment is invalid")
				}
				for _, variable := range environment.Bundle.Variables {
					if !variable.Runtime || !nativeProjectVariable(variable.Name) {
						return runtimeEnvironment{}, errors.New("native Project received non-runtime authority")
					}
				}
				return environment, nil
			}
			response.Body.Close()
			if response.StatusCode != http.StatusConflict && response.StatusCode != http.StatusBadGateway &&
				response.StatusCode != http.StatusServiceUnavailable && response.StatusCode != http.StatusGatewayTimeout {
				return runtimeEnvironment{}, errors.New("native Project execution was not authorized")
			}
		} else if !retryRuntimeEnvironmentRead(err) {
			return runtimeEnvironment{}, errors.New("native Project serving identity is unavailable")
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return runtimeEnvironment{}, ctx.Err()
		case <-timer.C:
		}
		delay = min(2*delay, 500*time.Millisecond)
	}
}

// readNativeProjectEnvironmentByActor fetches dynamic per-Actor environment,
// live Assignment (processes + channels), and childToken for version: 2
// native-project containers using /run/ate/identity/uid.
func readNativeProjectEnvironmentByActor(ctx context.Context, entry nativeProject, actorUID string, client *http.Client) (runtimeEnvironmentByActorResponse, error) {
	origin, err := controlHTTPOrigin(entry.ControlURL)
	if err != nil || !nativeProjectActorUID.MatchString(actorUID) || !identityPattern.MatchString(entry.ProjectID) {
		return runtimeEnvironmentByActorResponse{}, errors.New("native Project admission identity is invalid")
	}
	origin.Path = "/internal/runtime-environment/by-actor"
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return runtimeEnvironmentByActorResponse{}, err
	}
	request.Header.Set("Authorization", "Bearer "+entry.EntryToken)
	request.Header.Set("X-Kabiro-Project-ID", entry.ProjectID)
	request.Header.Set("X-Kabiro-Runtime-Actor-UID", actorUID)
	request.Header.Set("X-Kabiro-Runtime-Container", entry.Container)
	delay := 100 * time.Millisecond
	for {
		if err := ctx.Err(); err != nil {
			return runtimeEnvironmentByActorResponse{}, err
		}
		response, err := client.Do(request.Clone(ctx))
		if err == nil {
			if response.StatusCode == http.StatusOK {
				content, readErr := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
				response.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return runtimeEnvironmentByActorResponse{}, errors.New("native Project environment exceeds its bound")
				}
				var result runtimeEnvironmentByActorResponse
				decoder := json.NewDecoder(strings.NewReader(string(content)))
				decoder.DisallowUnknownFields()
				decodeErr := decoder.Decode(&result)
				if decodeErr == nil && decoder.Decode(new(any)) != io.EOF {
					decodeErr = errors.New("native Project environment contains trailing data")
				}
				if decodeErr != nil {
					return runtimeEnvironmentByActorResponse{}, errors.New("native Project environment is invalid")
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
					result.Assignment.RemoteWorkspaceFolder != "" || result.Assignment.ConnectorStateDir != "" ||
					len(result.Assignment.Channels) != 0 || len(result.Assignment.Processes) != 0 {
					return runtimeEnvironmentByActorResponse{}, errors.New("native service received unsupported execution authority")
				}
				return result, nil
			}
			response.Body.Close()
			if response.StatusCode != http.StatusConflict && response.StatusCode != http.StatusNotFound &&
				response.StatusCode != http.StatusBadGateway && response.StatusCode != http.StatusServiceUnavailable &&
				response.StatusCode != http.StatusGatewayTimeout {
				return runtimeEnvironmentByActorResponse{}, errors.New("native Project execution was not authorized")
			}
		} else if !retryRuntimeEnvironmentRead(err) {
			return runtimeEnvironmentByActorResponse{}, errors.New("native Project serving identity is unavailable")
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return runtimeEnvironmentByActorResponse{}, ctx.Err()
		case <-timer.C:
		}
		delay = min(2*delay, 500*time.Millisecond)
	}
}
