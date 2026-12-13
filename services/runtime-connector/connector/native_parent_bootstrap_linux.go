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

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/trust"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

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
	Assignment      protocol.Assignment           `json:"assignment"`
	Source          workspacefiles.Initialization `json:"source"`
	ProjectTemplate *trust.ProjectTemplate        `json:"projectTemplate,omitempty"`
}

func decodeSubstrateBootstrap(text string) (dynamicBootstrap, error) {
	if len(text) > 1<<20 {
		return dynamicBootstrap{}, errors.New("invalid native bootstrap assignment")
	}
	var b dynamicBootstrap
	d := json.NewDecoder(strings.NewReader(text))
	d.DisallowUnknownFields()
	if d.Decode(&b) != nil || d.Decode(new(any)) != io.EOF {
		return dynamicBootstrap{}, errors.New("invalid native bootstrap assignment")
	}
	if b.Version != 2 {
		return dynamicBootstrap{}, errors.New("unsupported native bootstrap version")
	}
	if !protocol.IdentityPattern.MatchString(b.ProjectID) ||
		b.BootstrapToken == "" || strings.ContainsAny(b.BootstrapToken, "\x00\r\n ") ||
		b.WorkspaceFolder != "/var/lib/kabiro/source/project" ||
		b.ConnectorStateDir != trust.BootstrapStateDirectory {
		return dynamicBootstrap{}, errors.New("invalid native dynamic bootstrap assignment")
	}
	if _, err := controlHTTPOrigin(b.ControlURL); err != nil {
		return dynamicBootstrap{}, errors.New("invalid native dynamic bootstrap control URL")
	}
	return b, nil
}

func fetchRuntimeBootstrap(ctx context.Context, cfg dynamicBootstrap, actorUID string, client *http.Client) (runtimeBootstrapResponse, error) {
	if _, err := controlHTTPOrigin(cfg.ControlURL); err != nil || !nativeProjectActorUID.MatchString(actorUID) || !protocol.IdentityPattern.MatchString(cfg.ProjectID) {
		return runtimeBootstrapResponse{}, errors.New("native bootstrap identity is invalid")
	}
	result, err := fetchControlJSON[runtimeBootstrapResponse](
		ctx,
		client,
		cfg.ControlURL,
		"/internal/runtime-bootstrap",
		map[string]string{
			"Authorization":              "Bearer " + cfg.BootstrapToken,
			"X-Kabiro-Project-ID":        cfg.ProjectID,
			"X-Kabiro-Runtime-Actor-UID": actorUID,
		},
		controlJSONMessages{
			boundExceeded: "native bootstrap response exceeds its bound",
			invalid:       "native bootstrap response is invalid",
			unauthorized:  "native bootstrap request was not authorized",
			unavailable:   "native bootstrap control endpoint is unavailable",
		},
	)
	if err != nil {
		return runtimeBootstrapResponse{}, err
	}
	if err := validateRuntimeBootstrapResponse(cfg, result); err != nil {
		return runtimeBootstrapResponse{}, err
	}
	return result, nil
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

func handleSourceUpdate(ctx context.Context, assignment protocol.Assignment, message protocol.Message) protocol.Message {
	response := protocol.Message{Type: "operation-response", OperationID: message.OperationID, Action: message.Action}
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
