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
	"sync"
	"sync/atomic"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type nativeProjectPreparation struct {
	Command []string `json:"command"`
}

type nativeProject struct {
	Version         int                       `json:"version"`
	Container       string                    `json:"container"`
	WorkspaceFolder string                    `json:"workspaceFolder,omitempty"`
	Preparation     *nativeProjectPreparation `json:"preparation,omitempty"`
	Command         []string                  `json:"command,omitempty"`
	Sidecars        []string                  `json:"sidecars,omitempty"`
}

type runtimeAssignPayload struct {
	Environment procutil.RuntimeEnvironment `json:"environment"`
	Assignment  protocol.Assignment         `json:"assignment"`
	Token       string                      `json:"token"`
	Source      json.RawMessage             `json:"source,omitempty"`
	KabiroCA    string                      `json:"kabiroCA,omitempty"`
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

func decodeNativeProject(text string) (nativeProject, error) {
	raw, err := protocol.DecodeStrictJSON[nativeProject](strings.NewReader(text))
	if err != nil || raw.Version != 1 || raw.Container == "" {
		return nativeProject{}, errors.New("native Project entry is invalid")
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

type assignableHandler struct {
	mu        sync.Mutex
	attemptID string
	token     string
	assigned  bool
	target    atomic.Pointer[http.Handler]
	onAssign  func(runtimeAssignPayload) (http.Handler, error)
}

func (s *assignableHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/readyz" {
		w.WriteHeader(http.StatusOK)
		return
	}
	if r.Method == http.MethodPost && r.URL.Path == "/assign" {
		s.serveAssign(w, r)
		return
	}
	if h := s.target.Load(); h != nil {
		(*h).ServeHTTP(w, r)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path == "/events" {
		http.Error(w, "runtime actor awaiting assignment", http.StatusPreconditionRequired)
		return
	}
	w.WriteHeader(http.StatusServiceUnavailable)
}

func (s *assignableHandler) serveAssign(w http.ResponseWriter, r *http.Request) {
	payload, err := protocol.DecodeStrictJSON[runtimeAssignPayload](io.LimitReader(r.Body, 2<<20))
	if err != nil || payload.Token == "" || payload.Assignment.Validate() != nil {
		http.Error(w, "invalid runtime assignment", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.assigned {
		if s.attemptID == payload.Assignment.RuntimeAttemptID && s.token == payload.Token {
			w.WriteHeader(http.StatusOK)
			return
		}
		http.Error(w, "runtime actor already assigned", http.StatusConflict)
		return
	}
	h, err := s.onAssign(payload)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.attemptID = payload.Assignment.RuntimeAttemptID
	s.token = payload.Token
	s.assigned = true
	s.target.Store(&h)
	w.WriteHeader(http.StatusOK)
}
