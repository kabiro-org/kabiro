package workspacefiles

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const binaryExts = ".png.jpg.jpeg.webp.gif.avif.ico.wasm.zip.gz.br.zst.tgz.bz2.xz.pdf.mp4.webm.mov.mp3.ogg.woff.woff2.ttf.otf.eot."

var sourceIdentity = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

type sourceWatchHub struct {
	subscribers map[chan Change]struct{}
}

// Watch shares one native watcher across all services using this Source.
func (s *Source) subscribeWatch(ctx context.Context) (<-chan Change, error) {
	s.watchMu.Lock()
	defer s.watchMu.Unlock()
	if s.ctx.Err() != nil || ctx.Err() != nil {
		return nil, errors.New("Source events are unavailable")
	}
	if s.watchHub == nil {
		stream, err := s.Watch(s.ctx)
		if err != nil {
			return nil, err
		}
		hub := &sourceWatchHub{subscribers: map[chan Change]struct{}{}}
		s.watchHub = hub
		s.watchers.Go(func() {
			for change := range stream {
				s.watchMu.Lock()
				for ch := range hub.subscribers {
					select {
					case ch <- change:
					default:
						select {
						case <-ch:
						default:
						}
						select {
						case ch <- Change{Kind: "resync"}:
						default:
						}
					}
				}
				s.watchMu.Unlock()
			}
			s.watchMu.Lock()
			for ch := range hub.subscribers {
				close(ch)
			}
			s.watchHub = nil
			s.watchMu.Unlock()
		})
	}
	hub := s.watchHub
	if len(hub.subscribers) >= 16 {
		return nil, ErrTooLarge
	}
	ch := make(chan Change, 64)
	hub.subscribers[ch] = struct{}{}
	var stop func() bool
	cleanup := sync.OnceFunc(func() {
		s.watchMu.Lock()
		if s.watchHub == hub {
			if _, exists := hub.subscribers[ch]; exists {
				delete(hub.subscribers, ch)
				close(ch)
			}
		}
		s.watchMu.Unlock()
	})
	stop = context.AfterFunc(ctx, cleanup)
	s.watchers.Go(func() {
		select {
		case <-ctx.Done():
		case <-s.ctx.Done():
		}
		stop()
		cleanup()
	})
	return ch, nil
}

type Service struct {
	source      *Source
	workspaceID string
	ctx         context.Context
	revoke      context.CancelFunc
	revoked     atomic.Bool
}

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

func writeStreamOrGzip(w http.ResponseWriter, r *http.Request, allowGzip bool, size int64, writeFn func(io.Writer)) {
	if allowGzip && size >= 1024 && strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip") {
		if gz, err := gzip.NewWriterLevel(w, gzip.BestSpeed); err == nil {
			w.Header().Set("Vary", "Accept-Encoding")
			w.Header().Set("Content-Encoding", "gzip")
			w.WriteHeader(http.StatusOK)
			writeFn(gz)
			_ = gz.Close()
			return
		}
	}
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.WriteHeader(http.StatusOK)
	writeFn(w)
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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
		s.events(r.Context(), w)
		return
	}
	if r.Method != http.MethodPost {
		sourceError(w, http.StatusMethodNotAllowed, "Source operation requires POST")
		return
	}
	body := io.Reader(r.Body)
	if body == nil {
		body = http.NoBody
	}
	if op == "read" || op == "write" {
		rawPath, err := url.PathUnescape(r.Header.Get("X-Kabiro-Source-Path"))
		if err != nil {
			sourceError(w, http.StatusBadRequest, "Invalid source path")
			return
		}
		if op == "write" {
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
		if inm := r.Header.Get("If-None-Match"); inm == "*" || strings.Contains(inm, etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		ext := strings.ToLower(path.Ext(rawPath))
		comp := ext == "" || !strings.Contains(binaryExts, ext+".")
		if comp {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Vary", "Accept-Encoding")
		} else {
			w.Header().Set("Content-Type", "application/octet-stream")
		}
		writeStreamOrGzip(w, r, comp, meta.Size, func(dst io.Writer) { _, _ = io.CopyN(dst, f, meta.Size) })
		return
	}
	in, err := protocol.DecodeStrictJSON[sourceRequest](io.LimitReader(body, 4<<20))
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
		if in.Search != nil {
			sourceError(w, http.StatusBadRequest, "Invalid source file listing")
			return
		}
		if in.Path != "" {
			if _, err = s.source.Stat(in.Path); err == nil {
				value, err = s.source.FilesAt(r.Context(), in.Path)
			}
		} else {
			value, err = s.source.Files(r.Context())
		}
	case "mkdir":
		err = s.source.Mkdir(in.Path)
	case "rename":
		err = s.source.Rename(in.Path, in.Destination, in.Overwrite)
	case "delete":
		err = s.source.Delete(in.Path, in.Recursive)
	case "search":
		if in.Search == nil {
			sourceError(w, http.StatusBadRequest, "Invalid source search")
			return
		}
		if in.Path != "" {
			if _, err = s.source.Stat(in.Path); err == nil {
				value, err = s.source.SearchAt(r.Context(), in.Path, *in.Search)
			}
		} else {
			value, err = s.source.Search(r.Context(), *in.Search)
		}
	default:
		sourceError(w, http.StatusNotFound, "Source operation is unavailable")
		return
	}
	if err != nil {
		s.error(w, err)
		return
	}
	if encoded, mErr := json.Marshal(value); mErr == nil {
		w.Header().Set("Content-Type", "application/json")
		writeStreamOrGzip(w, r, true, int64(len(encoded)), func(dst io.Writer) { _, _ = dst.Write(encoded) })
	}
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
	case errors.Is(err, ErrReadOnly):
		sourceError(w, http.StatusForbidden, ErrReadOnly.Error())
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
	stream, err := s.source.subscribeWatch(ctx)
	if err != nil {
		s.error(w, err)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		sourceError(w, http.StatusServiceUnavailable, "Source events are unavailable")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	if _, err := io.WriteString(w, "data: {\"kind\":\"resync\",\"path\":\"\"}\n\n"); err != nil {
		return
	}
	flusher.Flush()
	hb := time.NewTicker(25 * time.Second)
	defer hb.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-hb.C:
			if _, err := io.WriteString(w, ": source\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case change, open := <-stream:
			if !open {
				return
			}
			if encoded, err := json.Marshal(change); err != nil {
				return
			} else if _, err := fmt.Fprintf(w, "data: %s\n\n", encoded); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
