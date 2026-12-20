package workspacefiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type Service struct {
	source      *Source
	workspaceID string
	ctx         context.Context
	revoke      context.CancelFunc
	revoked     atomic.Bool
}

var sourceIdentity = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

func NewService(source *Source, workspaceID string) (*Service, error) {
	if source == nil || !sourceIdentity.MatchString(workspaceID) {
		return nil, errors.New("invalid source service assignment")
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Service{source: source, workspaceID: workspaceID, ctx: ctx, revoke: cancel}, nil
}

func (s *Service) Revoke() { s.revoked.Store(true); s.revoke() }

type sourceRequest struct {
	Path        string  `json:"path"`
	Content     []byte  `json:"content,omitempty"`
	Version     string  `json:"version,omitempty"`
	Search      *Search `json:"search,omitempty"`
	Destination string  `json:"destination,omitempty"`
	Overwrite   bool    `json:"overwrite,omitempty"`
	Recursive   bool    `json:"recursive,omitempty"`
}

func headerValue(headers map[string]string, name string) string {
	for k, v := range headers {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

func (s *Service) handleRawRead(req protocol.SourceRequest, w http.ResponseWriter) {
	rawPath, err := url.PathUnescape(headerValue(req.Headers, "x-kabiro-source-path"))
	if err != nil {
		sourceError(w, http.StatusBadRequest, "Invalid source path")
		return
	}
	f, meta, version, err := s.source.OpenRead(rawPath)
	if err != nil {
		s.error(w, err)
		return
	}
	defer f.Close()
	etag := `"` + version + `"`
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Kabiro-Source-Version", version)
	w.Header().Set("X-Kabiro-Source-Size", strconv.FormatInt(meta.Size, 10))
	w.Header().Set("X-Kabiro-Source-Mtime", strconv.FormatInt(meta.Mtime, 10))
	w.Header().Set("X-Kabiro-Source-Ctime", strconv.FormatInt(meta.Ctime, 10))
	if inm := headerValue(req.Headers, "if-none-match"); inm != "" {
		for part := range strings.SplitSeq(inm, ",") {
			trimmed := strings.TrimPrefix(strings.TrimSpace(part), "W/")
			if trimmed == "*" || trimmed == etag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.CopyN(w, f, meta.Size)
}

func (s *Service) handleRawWrite(req protocol.SourceRequest, w http.ResponseWriter) {
	rawPath, err := url.PathUnescape(headerValue(req.Headers, "x-kabiro-source-path"))
	if err != nil {
		sourceError(w, http.StatusBadRequest, "Invalid source path")
		return
	}
	body := req.Body
	if body == nil {
		body = bytes.NewReader(nil)
	}
	value, err := s.source.WriteStream(rawPath, body, headerValue(req.Headers, "x-kabiro-source-version"))
	if err != nil {
		s.error(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func (s *Service) Handle(ctx context.Context, req protocol.SourceRequest, w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if s.revoked.Load() {
		sourceError(w, http.StatusForbidden, "Source access is unavailable")
		return
	}
	op, ok := strings.CutPrefix(req.Path, "/v1/workspaces/"+s.workspaceID+"/")
	if !ok {
		sourceError(w, http.StatusNotFound, "Source operation is unavailable")
		return
	}
	if op == "events" && req.Method == http.MethodGet {
		s.events(ctx, w)
		return
	}
	if req.Method != http.MethodPost {
		sourceError(w, http.StatusMethodNotAllowed, "Source operation requires POST")
		return
	}
	if headerValue(req.Headers, "x-kabiro-source-raw") == "1" {
		if op == "read" {
			s.handleRawRead(req, w)
			return
		}
		if op == "write" {
			s.handleRawWrite(req, w)
			return
		}
	}
	var body []byte
	if req.Body != nil {
		var rErr error
		body, rErr = io.ReadAll(io.LimitReader(req.Body, (4<<20)+1))
		if rErr != nil || len(body) > 4<<20 {
			sourceError(w, http.StatusBadRequest, "Invalid source request")
			return
		}
	}
	in, err := protocol.DecodeStrictJSON[sourceRequest](bytes.NewReader(body))
	if err != nil {
		sourceError(w, http.StatusBadRequest, "Invalid source request")
		return
	}
	var value any
	switch op {
	case "stat":
		value, err = s.source.Stat(in.Path)
	case "list":
		value, err = s.source.List(in.Path)
	case "files":
		if in.Path != "" || in.Search != nil {
			sourceError(w, http.StatusBadRequest, "Invalid source file listing")
			return
		}
		value, err = s.source.Files(ctx)
	case "read":
		value, err = s.source.Read(in.Path)
	case "write":
		value, err = s.source.Write(in.Path, in.Content, in.Version)
	case "mkdir":
		err = s.source.Mkdir(in.Path)
	case "rename":
		err = s.source.Rename(in.Path, in.Destination, in.Overwrite)
	case "delete":
		err = s.source.Delete(in.Path, in.Recursive)
	case "search":
		if in.Search == nil || in.Path != "" {
			sourceError(w, http.StatusBadRequest, "Invalid source search")
			return
		}
		value, err = s.source.Search(ctx, *in.Search)
	default:
		sourceError(w, http.StatusNotFound, "Source operation is unavailable")
		return
	}
	if err != nil {
		s.error(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func sourceError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func (s *Service) error(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrConflict), errors.Is(err, unix.EISDIR), errors.Is(err, unix.ENOTDIR):
		sourceError(w, http.StatusConflict, ErrConflict.Error())
	case errors.Is(err, ErrTooLarge):
		sourceError(w, http.StatusRequestEntityTooLarge, ErrTooLarge.Error())
	case errors.Is(err, unix.ENOENT):
		sourceError(w, http.StatusNotFound, "Source entry was not found")
	case errors.Is(err, unix.EACCES), errors.Is(err, unix.EPERM), errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV), errors.Is(err, ErrPath):
		sourceError(w, http.StatusForbidden, ErrPath.Error())
	default:
		sourceError(w, http.StatusServiceUnavailable, "Source operation is unavailable")
	}
}

func (s *Service) events(reqCtx context.Context, w http.ResponseWriter) {
	ctx, cancel := context.WithCancel(reqCtx)
	defer cancel()
	defer context.AfterFunc(s.ctx, cancel)()
	stream, err := s.source.Watch(ctx)
	if err != nil {
		s.error(w, err)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		sourceError(w, http.StatusServiceUnavailable, "Source events are unavailable")
		return
	}
	send := func(frame []byte) bool {
		if _, err := w.Write(frame); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	if !send([]byte("data: {\"kind\":\"resync\",\"path\":\"\"}\n\n")) {
		return
	}
	hb := time.NewTicker(25 * time.Second)
	defer hb.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-hb.C:
			if !send([]byte(": source\n\n")) {
				return
			}
		case change, open := <-stream:
			if !open {
				return
			}
			if encoded, err := json.Marshal(change); err != nil || !send(append(append([]byte("data: "), encoded...), '\n', '\n')) {
				return
			}
		}
	}
}
