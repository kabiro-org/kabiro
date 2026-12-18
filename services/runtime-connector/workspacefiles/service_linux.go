package workspacefiles

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type Access struct {
	WorkspaceID string `json:"workspaceId"`
	ServiceID   string `json:"serviceId"`
	Epoch       uint64 `json:"epoch"`
	Token       string `json:"token"`
}

type Service struct {
	source *Source
	access Access
	ctx    context.Context
	revoke context.CancelFunc
	life   sync.RWMutex
	active bool
}

var sourceIdentity = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

func NewService(source *Source, access Access) (*Service, error) {
	if source == nil || !sourceIdentity.MatchString(access.WorkspaceID) || !sourceIdentity.MatchString(access.ServiceID) ||
		access.Epoch == 0 || len(access.Token) < 32 || len(access.Token) > 256 || strings.ContainsAny(access.Token, "\r\n ") {
		return nil, errors.New("invalid source service assignment")
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Service{source: source, access: access, ctx: ctx, revoke: cancel, active: true}, nil
}

// Kabiro rechecks current human authority before forwarding each operation.
// This service capability is server-only and independent of Runtime Attempts.
func (service *Service) authorized(request *http.Request) bool {
	return service.active &&
		request.Header.Get("X-Kabiro-Source-Service") == service.access.ServiceID &&
		request.Header.Get("X-Kabiro-Source-Epoch") == strconv.FormatUint(service.access.Epoch, 10) &&
		subtle.ConstantTimeCompare([]byte(request.Header.Get("Authorization")), []byte("Bearer "+service.access.Token)) == 1
}

func (service *Service) Revoke() {
	service.life.Lock()
	defer service.life.Unlock()
	service.active = false
	service.revoke()
}

type sourceRequest struct {
	Path        string  `json:"path"`
	Content     []byte  `json:"content,omitempty"`
	Version     string  `json:"version,omitempty"`
	Search      *Search `json:"search,omitempty"`
	Destination string  `json:"destination,omitempty"`
	Overwrite   bool    `json:"overwrite,omitempty"`
	Recursive   bool    `json:"recursive,omitempty"`
}

func (service *Service) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("X-Content-Type-Options", "nosniff")
	service.life.RLock()
	if !service.authorized(request) {
		service.life.RUnlock()
		sourceError(response, http.StatusForbidden, "Source access is unavailable")
		return
	}
	prefix := "/v1/workspaces/" + service.access.WorkspaceID + "/"
	if !strings.HasPrefix(request.URL.Path, prefix) || request.URL.RawQuery != "" {
		service.life.RUnlock()
		sourceError(response, http.StatusNotFound, "Source operation is unavailable")
		return
	}
	operation := strings.TrimPrefix(request.URL.Path, prefix)
	if operation == "events" && request.Method == http.MethodGet {
		service.life.RUnlock() // Revocation must be able to close a long-lived stream.
		service.events(response, request)
		return
	}
	defer service.life.RUnlock()
	if request.Method != http.MethodPost {
		sourceError(response, http.StatusMethodNotAllowed, "Source operation requires POST")
		return
	}
	input, decodeErr := protocol.DecodeStrictJSON[sourceRequest](http.MaxBytesReader(response, request.Body, 4<<20))
	if decodeErr != nil {
		sourceError(response, http.StatusBadRequest, "Invalid source request")
		return
	}
	var value any
	var err error
	switch operation {
	case "stat":
		value, err = service.source.Stat(input.Path)
	case "list":
		value, err = service.source.List(input.Path)
	case "files":
		if input.Path != "" || input.Search != nil {
			sourceError(response, http.StatusBadRequest, "Invalid source file listing")
			return
		}
		value, err = service.source.Files(request.Context())
	case "read":
		value, err = service.source.Read(input.Path)
	case "write":
		value, err = service.source.Write(input.Path, input.Content, input.Version)
	case "mkdir":
		err = service.source.Mkdir(input.Path)
	case "rename":
		err = service.source.Rename(input.Path, input.Destination, input.Overwrite)
	case "delete":
		err = service.source.Delete(input.Path, input.Recursive)
	case "search":
		if input.Search == nil || input.Path != "" {
			sourceError(response, http.StatusBadRequest, "Invalid source search")
			return
		}
		value, err = service.source.Search(request.Context(), *input.Search)
	default:
		sourceError(response, http.StatusNotFound, "Source operation is unavailable")
		return
	}
	if err != nil {
		service.error(response, err)
		return
	}
	response.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(response).Encode(value)
}

func sourceError(response http.ResponseWriter, status int, message string) {
	response.Header().Set("Content-Type", "application/json")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(map[string]string{"error": message})
}

func (service *Service) error(response http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrConflict):
		sourceError(response, http.StatusConflict, ErrConflict.Error())
	case errors.Is(err, ErrTooLarge):
		sourceError(response, http.StatusRequestEntityTooLarge, ErrTooLarge.Error())
	case errors.Is(err, unix.ENOENT):
		sourceError(response, http.StatusNotFound, "Source entry was not found")
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM), errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV), errors.Is(err, ErrPath):
		sourceError(response, http.StatusForbidden, ErrPath.Error())
	default:
		sourceError(response, http.StatusServiceUnavailable, "Source operation is unavailable")
	}
}

func (service *Service) events(response http.ResponseWriter, request *http.Request) {
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	stop := context.AfterFunc(service.ctx, cancel)
	defer stop()
	stream, err := service.source.Watch(ctx)
	if err != nil {
		service.error(response, err)
		return
	}
	flusher, ok := response.(http.Flusher)
	if !ok {
		sourceError(response, http.StatusServiceUnavailable, "Source events are unavailable")
		return
	}
	send := func(frame []byte) bool {
		if _, err := response.Write(frame); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}
	response.Header().Set("Content-Type", "text/event-stream")
	response.WriteHeader(http.StatusOK)
	if !send([]byte("data: {\"kind\":\"resync\",\"path\":\"\"}\n\n")) {
		return
	}
	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-heartbeat.C:
			if !send([]byte(": source\n\n")) {
				return
			}
		case change, open := <-stream:
			if !open {
				return
			}
			encoded, err := json.Marshal(change)
			if err != nil || !send(append(append([]byte("data: "), encoded...), '\n', '\n')) {
				return
			}
		}
	}
}
