package workspacefiles

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var binarySourceExts = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".webp": true, ".gif": true, ".avif": true,
	".ico": true, ".wasm": true, ".zip": true, ".gz": true, ".br": true, ".zst": true,
	".tgz": true, ".bz2": true, ".xz": true, ".pdf": true, ".mp4": true, ".webm": true,
	".mov": true, ".mp3": true, ".ogg": true, ".woff": true, ".woff2": true, ".ttf": true,
	".otf": true, ".eot": true,
}

func isCompressibleSourcePath(rawPath string) bool {
	return !binarySourceExts[strings.ToLower(path.Ext(rawPath))]
}

func acceptsGzip(header string) bool {
	for part := range strings.SplitSeq(strings.ToLower(header), ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.TrimSpace(name) != "gzip" {
			continue
		}
		if params == "" {
			return true
		}
		for param := range strings.SplitSeq(params, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
			if ok && strings.TrimSpace(k) == "q" {
				q, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
				return err == nil && q > 0
			}
		}
		return true
	}
	return false
}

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
	Search      *Search `json:"search,omitempty"`
	Destination string  `json:"destination,omitempty"`
	Overwrite   bool    `json:"overwrite,omitempty"`
	Recursive   bool    `json:"recursive,omitempty"`
}

func (s *Service) handleRaw(op string, r *http.Request, w http.ResponseWriter) {
	rawPath, err := url.PathUnescape(r.Header.Get("X-Kabiro-Source-Path"))
	if err != nil {
		sourceError(w, http.StatusBadRequest, "Invalid source path")
		return
	}
	if op == "write" {
		body := io.Reader(r.Body)
		if body == nil {
			body = bytes.NewReader(nil)
		}
		value, err := s.source.WriteStream(rawPath, body, r.Header.Get("X-Kabiro-Source-Version"))
		if err != nil {
			s.error(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(value)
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
	if inm := r.Header.Get("If-None-Match"); inm != "" {
		for part := range strings.SplitSeq(inm, ",") {
			if trimmed := strings.TrimPrefix(strings.TrimSpace(part), "W/"); trimmed == "*" || trimmed == etag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
	}
	compressible := isCompressibleSourcePath(rawPath)
	if compressible {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Vary", "Accept-Encoding")
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	if compressible && meta.Size >= 1024 && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		w.Header().Set("Content-Encoding", "gzip")
		w.WriteHeader(http.StatusOK)
		gz, err := gzip.NewWriterLevel(w, gzip.BestSpeed)
		if err != nil {
			_, _ = io.CopyN(w, f, meta.Size)
			return
		}
		_, _ = io.CopyN(gz, f, meta.Size)
		_ = gz.Close()
		return
	}
	w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.CopyN(w, f, meta.Size)
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if s.revoked.Load() {
		sourceError(w, http.StatusForbidden, "Source access is unavailable")
		return
	}
	op, ok := strings.CutPrefix(r.URL.Path, "/v1/workspaces/"+s.workspaceID+"/")
	if !ok {
		sourceError(w, http.StatusNotFound, "Source operation is unavailable")
		return
	}
	if op == "events" && r.Method == http.MethodGet {
		s.events(ctx, w)
		return
	}
	if r.Method != http.MethodPost {
		sourceError(w, http.StatusMethodNotAllowed, "Source operation requires POST")
		return
	}
	if op == "read" || op == "write" {
		s.handleRaw(op, r, w)
		return
	}
	var body []byte
	if r.Body != nil {
		var rErr error
		body, rErr = io.ReadAll(io.LimitReader(r.Body, (4<<20)+1))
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
	encoded, mErr := json.Marshal(value)
	if mErr != nil {
		return
	}
	if len(encoded) >= 1024 && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		w.Header().Set("Vary", "Accept-Encoding")
		w.Header().Set("Content-Encoding", "gzip")
		if gz, gErr := gzip.NewWriterLevel(w, gzip.BestSpeed); gErr == nil {
			_, _ = gz.Write(encoded)
			_ = gz.Close()
			return
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(encoded)))
	_, _ = w.Write(encoded)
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
