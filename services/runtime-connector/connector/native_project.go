package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type nativeProjectPreparation struct {
	Command []string `json:"command"`
}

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

type runtimeBootstrapResponse struct {
	Environment procutil.RuntimeEnvironment `json:"environment"`
	Assignment  protocol.Assignment         `json:"assignment"`
	Token       string                      `json:"token,omitempty"`
	Source      json.RawMessage             `json:"source,omitempty"`
}

type tailWriter func([]byte) (int, error)

func (f tailWriter) Write(p []byte) (int, error) { return f(p) }

func runPreparation(ctx context.Context, a protocol.Assignment, prep *nativeProjectPreparation) error {
	if prep == nil || len(prep.Command) == 0 {
		return nil
	}
	cmd := procutil.OwnedCommand(ctx, prep.Command[0], prep.Command[1:]...)
	cmd.Dir, cmd.Env = a.WorkspaceFolder, os.Environ()
	var mu sync.Mutex
	var tail procutil.TailBuffer
	w := tailWriter(func(p []byte) (int, error) { mu.Lock(); tail.Append(p, 800); mu.Unlock(); return len(p), nil })
	cmd.Stdout, cmd.Stderr = io.MultiWriter(os.Stdout, w), io.MultiWriter(os.Stderr, w)
	if cmd.Run() != nil {
		mu.Lock()
		s := strings.TrimSpace(string(tail.Data))
		mu.Unlock()
		if s != "" {
			return errors.New("native Work preparation failed: " + s)
		}
		return errors.New("native Work preparation failed")
	}
	return nil
}

func controlHTTPOrigin(controlURL string) (*url.URL, error) {
	ep, err := url.Parse(controlURL)
	if err != nil || ep.Host == "" || ep.User != nil {
		return nil, errors.New("control URL is invalid")
	}
	if ep.Scheme == "https" || (ep.Scheme == "http" && protocol.PrivateHost(ep.Hostname())) {
		return &url.URL{Scheme: ep.Scheme, Host: ep.Host}, nil
	}
	return nil, errors.New("control URL requires TLS outside private endpoints")
}

func decodeNativeProject(text string) (nativeProject, error) {
	raw, err := protocol.DecodeStrictJSON[nativeProject](strings.NewReader(text))
	if err != nil || raw.Version != 2 || raw.ProjectID == "" || raw.Container == "" || raw.EntryToken == "" {
		return nativeProject{}, errors.New("native Project entry is invalid")
	}
	if _, err := controlHTTPOrigin(raw.ControlURL); err != nil {
		return nativeProject{}, errors.New("native Project entry control URL is invalid")
	}
	if raw.Container == "work" {
		if len(raw.Command) != 0 || !filepath.IsAbs(raw.WorkspaceFolder) || filepath.Clean(raw.WorkspaceFolder) != raw.WorkspaceFolder {
			return nativeProject{}, errors.New("native Work assignment is invalid")
		}
	} else if raw.Preparation != nil || len(raw.Command) == 0 {
		return nativeProject{}, errors.New("native service assignment is invalid")
	}
	return raw, nil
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

func fetchRuntimeBootstrap(ctx context.Context, entry nativeProject, actorUID string, client *http.Client) (runtimeBootstrapResponse, error) {
	origin, err := controlHTTPOrigin(entry.ControlURL)
	if err != nil {
		return runtimeBootstrapResponse{}, err
	}
	origin.Path = "/internal/runtime-bootstrap"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return runtimeBootstrapResponse{}, err
	}
	req.Header.Set("Authorization", "Bearer "+entry.EntryToken)
	req.Header.Set("X-Kabiro-Project-ID", entry.ProjectID)
	req.Header.Set("X-Kabiro-Runtime-Actor-UID", actorUID)
	req.Header.Set("X-Kabiro-Runtime-Container", entry.Container)

	var res runtimeBootstrapResponse
	for delay := 100 * time.Millisecond; ; delay = min(2*delay, 500*time.Millisecond) {
		if ctx.Err() != nil {
			return runtimeBootstrapResponse{}, ctx.Err()
		}
		resp, err := client.Do(req.Clone(ctx))
		if err == nil {
			if resp.StatusCode == http.StatusOK {
				content, readErr := io.ReadAll(io.LimitReader(resp.Body, (2<<20)+1))
				resp.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return runtimeBootstrapResponse{}, errors.New("native bootstrap response exceeds its bound")
				}
				if res, err = protocol.DecodeStrictJSON[runtimeBootstrapResponse](bytes.NewReader(content)); err != nil {
					return runtimeBootstrapResponse{}, errors.New("native bootstrap response is invalid")
				}
				break
			}
			resp.Body.Close()
			switch resp.StatusCode {
			case http.StatusConflict, http.StatusNotFound, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			default:
				return runtimeBootstrapResponse{}, errors.New("native bootstrap was not authorized")
			}
		} else if !procutil.RetryRuntimeEnvironmentRead(err) {
			return runtimeBootstrapResponse{}, errors.New("native bootstrap endpoint is unavailable")
		}
		select {
		case <-ctx.Done():
			return runtimeBootstrapResponse{}, ctx.Err()
		case <-time.After(delay):
		}
	}
	expected := res.Environment.Version
	if res.Assignment.EnvironmentVersion != nil {
		expected = *res.Assignment.EnvironmentVersion
	}
	if res.Environment.Validate(expected) != nil {
		return runtimeBootstrapResponse{}, errors.New("native Project environment is invalid")
	}
	for _, v := range res.Environment.Bundle.Variables {
		if !v.Runtime || !nativeProjectVariable(v.Name) {
			return runtimeBootstrapResponse{}, errors.New("native Project received non-runtime authority")
		}
	}
	if entry.Container == "work" {
		if res.Assignment.Validate() != nil || res.Token == "" || len(res.Source) == 0 {
			return runtimeBootstrapResponse{}, errors.New("native Work assignment is invalid")
		}
	} else if res.Token != "" || len(res.Source) != 0 {
		return runtimeBootstrapResponse{}, errors.New("native service received unsupported execution authority")
	}
	return res, nil
}
