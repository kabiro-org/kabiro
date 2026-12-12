package connector

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type bootstrap struct {
	Version         int                           `json:"version,omitempty"`
	ProjectTemplate *nativeProjectTemplate        `json:"projectTemplate,omitempty"`
	Assignment      Assignment                    `json:"assignment"`
	Source          workspacefiles.Initialization `json:"source"`
	ParentToken     string                        `json:"parentToken"`
	ChildToken      string                        `json:"childToken"`
	KabiroCA        string                        `json:"kabiroCA"`
}

// dynamicBootstrap is the version: 2 parent bootstrap payload injected into
// shared Project ActorTemplates with zero per-attempt tokens or source refs.
type dynamicBootstrap struct {
	Version           int    `json:"version"`
	ProjectID         string `json:"projectId"`
	ControlURL        string `json:"controlUrl"`
	BootstrapToken    string `json:"bootstrapToken"`
	KabiroCA          string `json:"kabiroCA"`
	WorkspaceFolder   string `json:"workspaceFolder"`
	ConnectorStateDir string `json:"connectorStateDir"`
}

type runtimeBootstrapResponse struct {
	AttemptID       string                        `json:"attemptId"`
	Generation      uint64                        `json:"generation"`
	ParentToken     string                        `json:"parentToken"`
	Assignment      Assignment                    `json:"assignment"`
	Source          workspacefiles.Initialization `json:"source"`
	ProjectTemplate *nativeProjectTemplate        `json:"projectTemplate,omitempty"`
}

func decodeSubstrateBootstrap(text string) (*bootstrap, *dynamicBootstrap, error) {
	if len(text) > 1<<20 {
		return nil, nil, errors.New("invalid native bootstrap assignment")
	}
	var probe struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal([]byte(text), &probe); err != nil {
		return nil, nil, errors.New("invalid native bootstrap assignment")
	}
	switch probe.Version {
	case 0, 1:
		var b bootstrap
		d := json.NewDecoder(strings.NewReader(text))
		d.DisallowUnknownFields()
		if d.Decode(&b) != nil || d.Decode(new(any)) != io.EOF {
			return nil, nil, errors.New("invalid native bootstrap assignment")
		}
		if err := b.Assignment.Validate(); err != nil {
			return nil, nil, err
		}
		if b.Assignment.WorkspaceFolder != "/var/lib/kabiro/source/project" || b.Assignment.ConnectorStateDir != nativeBootstrapStateDirectory || !b.Assignment.PreserveWorkspace ||
			b.Source.ProjectID != b.Assignment.RepositoryIdentity || b.Source.Revision != b.Assignment.Revision || b.Source.RepositoryURL != b.Assignment.RepositoryURL || b.ParentToken == "" || b.ChildToken == "" {
			return nil, nil, errors.New("native Source and runtime assignment differ")
		}
		return &b, nil, nil
	case 2:
		var b dynamicBootstrap
		d := json.NewDecoder(strings.NewReader(text))
		d.DisallowUnknownFields()
		if d.Decode(&b) != nil || d.Decode(new(any)) != io.EOF {
			return nil, nil, errors.New("invalid native bootstrap assignment")
		}
		if b.Version != 2 || !identityPattern.MatchString(b.ProjectID) ||
			b.BootstrapToken == "" || strings.ContainsAny(b.BootstrapToken, "\x00\r\n ") ||
			b.WorkspaceFolder != "/var/lib/kabiro/source/project" ||
			b.ConnectorStateDir != nativeBootstrapStateDirectory {
			return nil, nil, errors.New("invalid native dynamic bootstrap assignment")
		}
		if _, err := controlHTTPOrigin(b.ControlURL); err != nil {
			return nil, nil, errors.New("invalid native dynamic bootstrap control URL")
		}
		return nil, &b, nil
	default:
		return nil, nil, errors.New("unsupported native bootstrap version")
	}
}

func fetchRuntimeBootstrap(ctx context.Context, cfg dynamicBootstrap, actorUID string, client *http.Client) (runtimeBootstrapResponse, error) {
	origin, err := controlHTTPOrigin(cfg.ControlURL)
	if err != nil || !nativeProjectActorUID.MatchString(actorUID) || !identityPattern.MatchString(cfg.ProjectID) {
		return runtimeBootstrapResponse{}, errors.New("native bootstrap identity is invalid")
	}
	origin.Path = "/internal/runtime-bootstrap"
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return runtimeBootstrapResponse{}, err
	}
	request.Header.Set("Authorization", "Bearer "+cfg.BootstrapToken)
	request.Header.Set("X-Kabiro-Project-ID", cfg.ProjectID)
	request.Header.Set("X-Kabiro-Runtime-Actor-UID", actorUID)
	delay := 100 * time.Millisecond
	for {
		if err := ctx.Err(); err != nil {
			return runtimeBootstrapResponse{}, err
		}
		response, err := client.Do(request.Clone(ctx))
		if err == nil {
			if response.StatusCode == http.StatusOK {
				content, readErr := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
				response.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return runtimeBootstrapResponse{}, errors.New("native bootstrap response exceeds its bound")
				}
				var result runtimeBootstrapResponse
				decoder := json.NewDecoder(strings.NewReader(string(content)))
				decoder.DisallowUnknownFields()
				decodeErr := decoder.Decode(&result)
				if decodeErr == nil && decoder.Decode(new(any)) != io.EOF {
					decodeErr = errors.New("native bootstrap response contains trailing data")
				}
				if decodeErr != nil {
					return runtimeBootstrapResponse{}, errors.New("native bootstrap response is invalid")
				}
				if err := validateRuntimeBootstrapResponse(cfg, result); err != nil {
					return runtimeBootstrapResponse{}, err
				}
				return result, nil
			}
			response.Body.Close()
			if response.StatusCode != http.StatusConflict && response.StatusCode != http.StatusNotFound &&
				response.StatusCode != http.StatusBadGateway && response.StatusCode != http.StatusServiceUnavailable &&
				response.StatusCode != http.StatusGatewayTimeout {
				return runtimeBootstrapResponse{}, errors.New("native bootstrap request was not authorized")
			}
		} else if !retryRuntimeEnvironmentRead(err) {
			return runtimeBootstrapResponse{}, errors.New("native bootstrap control endpoint is unavailable")
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return runtimeBootstrapResponse{}, ctx.Err()
		case <-timer.C:
		}
		delay = min(2*delay, 500*time.Millisecond)
	}
}

func validateRuntimeBootstrapResponse(cfg dynamicBootstrap, result runtimeBootstrapResponse) error {
	if err := result.Assignment.Validate(); err != nil {
		return err
	}
	if result.AttemptID == "" || result.AttemptID != result.Assignment.RuntimeAttemptID ||
		result.Generation == 0 || result.Generation != result.Assignment.Generation ||
		result.ParentToken == "" || strings.ContainsAny(result.ParentToken, "\x00\r\n ") {
		return errors.New("native bootstrap attempt identity is invalid")
	}
	if result.Assignment.WorkspaceFolder != cfg.WorkspaceFolder ||
		result.Assignment.ConnectorStateDir != cfg.ConnectorStateDir ||
		!result.Assignment.PreserveWorkspace ||
		result.Source.ProjectID != cfg.ProjectID ||
		result.Source.ProjectID != result.Assignment.RepositoryIdentity ||
		result.Source.Revision != result.Assignment.Revision ||
		result.Source.RepositoryURL != result.Assignment.RepositoryURL {
		return errors.New("native Source and dynamic runtime assignment differ")
	}
	return nil
}

func activeActorUIDFile(connectorStateDir string) string {
	return filepath.Join(connectorStateDir, "active-actor-uid")
}

func readSavedActorUID(connectorStateDir string) string {
	content, err := os.ReadFile(activeActorUIDFile(connectorStateDir))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(content))
}

func writeSavedActorUID(connectorStateDir, uid string) error {
	return os.WriteFile(activeActorUIDFile(connectorStateDir), []byte(uid+"\n"), 0600)
}

func handleSourceUpdate(ctx context.Context, assignment Assignment, message Message) Message {
	response := Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
	if message.OperationID == "" {
		response.Error = "operation identity is required"
		return response
	}
	expectedSHA := message.ExpectedSHA
	repositoryURL := message.RepositoryURL
	if strings.TrimSpace(message.Data) != "" {
		var payload struct {
			ExpectedSHA   string `json:"expectedSha"`
			RepositoryURL string `json:"repositoryUrl"`
		}
		decoder := json.NewDecoder(strings.NewReader(message.Data))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&payload); err != nil || decoder.Decode(new(any)) != io.EOF {
			response.Error = "invalid source-update payload"
			return response
		}
		if expectedSHA == "" {
			expectedSHA = payload.ExpectedSHA
		}
		if repositoryURL == "" {
			repositoryURL = payload.RepositoryURL
		}
	}
	updateCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	lockfileHash, err := workspacefiles.UpdateCheckout(updateCtx, assignment.WorkspaceFolder, expectedSHA, repositoryURL)
	if err != nil {
		response.Error = err.Error()
		return response
	}
	data, err := json.Marshal(map[string]string{"lockfileHash": lockfileHash})
	if err != nil {
		response.Error = err.Error()
		return response
	}
	response.CommitSHA = expectedSHA
	response.Data = string(data)
	return response
}
