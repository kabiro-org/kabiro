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
	switch ep.Scheme {
	case "wss", "https":
		return &url.URL{Scheme: "https", Host: ep.Host}, nil
	case "ws", "http":
		if !protocol.PrivateHost(ep.Hostname()) {
			return nil, errors.New("control URL requires TLS outside private endpoints")
		}
		return &url.URL{Scheme: "http", Host: ep.Host}, nil
	default:
		return nil, errors.New("control URL scheme is unsupported")
	}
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

func fetchControlJSON[T any](ctx context.Context, client *http.Client, controlURL, p string, headers map[string]string, label string) (T, error) {
	var zero T
	origin, err := controlHTTPOrigin(controlURL)
	if err != nil {
		return zero, err
	}
	origin.Path = p
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin.String(), nil)
	if err != nil {
		return zero, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	for delay := 100 * time.Millisecond; ; delay = min(2*delay, 500*time.Millisecond) {
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		resp, err := client.Do(req.Clone(ctx))
		if err == nil {
			if resp.StatusCode == http.StatusOK {
				content, readErr := io.ReadAll(io.LimitReader(resp.Body, (2<<20)+1))
				resp.Body.Close()
				if readErr != nil || len(content) > 2<<20 {
					return zero, errors.New(label + " response exceeds its bound")
				}
				res, decErr := protocol.DecodeStrictJSON[T](bytes.NewReader(content))
				if decErr != nil {
					return zero, errors.New(label + " response is invalid")
				}
				return res, nil
			}
			resp.Body.Close()
			switch resp.StatusCode {
			case http.StatusConflict, http.StatusNotFound, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			default:
				return zero, errors.New(label + " was not authorized")
			}
		} else if !procutil.RetryRuntimeEnvironmentRead(err) {
			return zero, errors.New(label + " endpoint is unavailable")
		}
		select {
		case <-ctx.Done():
			return zero, ctx.Err()
		case <-time.After(delay):
		}
	}
}

func fetchRuntimeBootstrap(ctx context.Context, entry nativeProject, actorUID string, client *http.Client) (runtimeBootstrapResponse, error) {
	res, err := fetchControlJSON[runtimeBootstrapResponse](ctx, client, entry.ControlURL, "/internal/runtime-bootstrap", map[string]string{
		"Authorization": "Bearer " + entry.EntryToken, "X-Kabiro-Project-ID": entry.ProjectID,
		"X-Kabiro-Runtime-Actor-UID": actorUID, "X-Kabiro-Runtime-Container": entry.Container,
	}, "native bootstrap")
	if err != nil {
		return runtimeBootstrapResponse{}, err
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

const activeActorUIDFilename = ".kabiro-active-actor-uid"

func shouldReconcileCheckout(checkout, uidFile, actorUID string) bool {
	info, err := os.Lstat(checkout)
	if err != nil || !info.IsDir() {
		return false
	}
	raw, err := os.ReadFile(uidFile)
	if err != nil {
		return true
	}
	return strings.TrimSpace(string(raw)) != actorUID
}
