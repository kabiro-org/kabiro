package connector

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

// Keep the generic source service unchanged; the Actor command boundary owns
// read-only admission and explicit companion indexing/search.
func companionSourceHandler(source *workspacefiles.Source, service http.Handler, workspaceID string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		op, ok := strings.CutPrefix(r.URL.Path, "/v1/workspaces/"+workspaceID+"/")
		if !ok || r.Method != http.MethodPost {
			service.ServeHTTP(w, r)
			return
		}
		fail := func(err error) {
			status := http.StatusForbidden
			if errors.Is(err, io.EOF) {
				status = http.StatusBadRequest
			}
			if errors.Is(err, workspacefiles.ErrTooLarge) {
				status = http.StatusRequestEntityTooLarge
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		}
		if op == "write" {
			name, err := url.PathUnescape(r.Header.Get("X-Kabiro-Source-Path"))
			if err == nil && workspacefiles.IsCompanionPath(name) {
				fail(workspacefiles.ErrReadOnly)
				return
			}
		}
		if op != "mkdir" && op != "rename" && op != "delete" && op != "files" && op != "search" {
			service.ServeHTTP(w, r)
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, (4<<20)+1))
		if err != nil {
			fail(err)
			return
		}
		if len(body) > 4<<20 {
			fail(workspacefiles.ErrTooLarge)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		in, err := protocol.DecodeStrictJSON[struct {
			Path        string                 `json:"path"`
			Destination string                 `json:"destination,omitempty"`
			Overwrite   bool                   `json:"overwrite,omitempty"`
			Recursive   bool                   `json:"recursive,omitempty"`
			Search      *workspacefiles.Search `json:"search,omitempty"`
		}](bytes.NewReader(body))
		if err != nil {
			service.ServeHTTP(w, r)
			return
		}
		if op == "mkdir" || op == "rename" || op == "delete" {
			if workspacefiles.IsCompanionPath(in.Path) || (op == "rename" && workspacefiles.IsCompanionPath(in.Destination)) {
				fail(workspacefiles.ErrReadOnly)
				return
			}
		} else if in.Path != "" {
			// Use the existing service's stat operation as the single admission
			// gate, retaining revocation and native path-error status mapping.
			admission := &sourceAdmissionResponse{headers: make(http.Header)}
			check := r.Clone(r.Context())
			check.URL.Path = "/v1/workspaces/" + workspaceID + "/stat"
			payload, _ := json.Marshal(map[string]string{"path": in.Path})
			check.Body = io.NopCloser(bytes.NewReader(payload))
			service.ServeHTTP(admission, check)
			if admission.status != http.StatusOK {
				for name, values := range admission.headers {
					w.Header()[name] = values
				}
				w.WriteHeader(admission.status)
				_, _ = w.Write(admission.body.Bytes())
				return
			}
			var value any
			if op == "files" && in.Search == nil {
				value, err = source.FilesAt(r.Context(), in.Path)
			} else if op == "search" && in.Search != nil {
				value, err = source.SearchAt(r.Context(), in.Path, *in.Search)
			} else {
				service.ServeHTTP(w, r)
				return
			}
			if err != nil {
				fail(err)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(value)
			return
		}
		service.ServeHTTP(w, r)
	})
}

type sourceAdmissionResponse struct {
	headers http.Header
	status  int
	body    bytes.Buffer
}

func (r *sourceAdmissionResponse) Header() http.Header    { return r.headers }
func (r *sourceAdmissionResponse) WriteHeader(status int) { r.status = status }
func (r *sourceAdmissionResponse) Write(data []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.body.Write(data)
}
