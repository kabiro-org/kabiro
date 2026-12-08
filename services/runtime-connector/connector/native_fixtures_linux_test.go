package connector

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

type nativeMemorySourceReceipt struct {
	Version       int                   `json:"version"`
	AttemptID     string                `json:"attemptID"`
	Seed          sourceRestoreResponse `json:"seed"`
	Imported      bool                  `json:"imported"`
	ModelRequests int                   `json:"modelRequests,omitempty"`
}

func nativeMemorySourceHandler(saved *nativeMemorySourceReceipt, parent, archive string, persist func() error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		seed := saved.Seed
		if r.URL.Path != "/internal/substrate-source/"+saved.AttemptID || r.Header.Get("Authorization") != "Bearer "+parent ||
			r.Header.Get("X-Kabiro-Runtime-Actor-UID") != seed.ActorUID || r.Header.Get("X-Kabiro-Runtime-Generation") != "1" ||
			r.Header.Get("X-Kabiro-Source-Protocol") != "2" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.Method == http.MethodPost {
			var commit struct {
				ID    string `json:"checkpointID"`
				Epoch uint64 `json:"writerEpoch"`
			}
			d := json.NewDecoder(io.LimitReader(r.Body, 4097))
			d.DisallowUnknownFields()
			if r.URL.RawQuery != "" || d.Decode(&commit) != nil || d.Decode(new(any)) != io.EOF ||
				commit.ID != seed.Checkpoint.ID || commit.Epoch != seed.WriterEpoch {
				w.WriteHeader(http.StatusConflict)
				return
			}
			if !saved.Imported {
				saved.Imported = true
				if err := persist(); err != nil {
					saved.Imported = false
					http.Error(w, "owned Source receipt could not persist", http.StatusServiceUnavailable)
					return
				}
			}
			json.NewEncoder(w).Encode(map[string]any{
				"version": 2, "actorUID": seed.ActorUID, "checkpointID": commit.ID,
				"writerEpoch": commit.Epoch, "changeWriterEpoch": seed.ChangeWriterEpoch, "readOnly": seed.ReadOnly,
			})
			return
		}
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if r.URL.RawQuery == "" {
			if saved.Imported {
				json.NewEncoder(w).Encode(map[string]any{
					"version": 2, "retained": true, "actorUID": seed.ActorUID, "writerEpoch": seed.WriterEpoch,
					"changeWriterEpoch": seed.ChangeWriterEpoch, "readOnly": seed.ReadOnly, "checkpoint": nil,
				})
			} else {
				json.NewEncoder(w).Encode(seed)
			}
			return
		}
		idx, err := strconv.Atoi(r.URL.Query().Get("chunk"))
		if saved.Imported || err != nil || idx < 0 || idx >= len(seed.Checkpoint.Bundle.Chunks) ||
			r.URL.Query().Get("checkpoint") != seed.Checkpoint.ID ||
			r.Header.Get("X-Kabiro-Source-Writer-Epoch") != strconv.FormatUint(seed.WriterEpoch, 10) {
			w.WriteHeader(http.StatusConflict)
			return
		}
		file, err := os.Open(archive)
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		defer file.Close()
		start := int64(idx) * workspacefiles.SourceChunkBytes
		io.CopyN(w, io.NewSectionReader(file, start, seed.Checkpoint.Bundle.Bytes-start),
			min(int64(workspacefiles.SourceChunkBytes), seed.Checkpoint.Bundle.Bytes-start))
	}
}

func TestNativeMemorySourceLeaseFirstImportOnlyContract(t *testing.T) {
	seed := sourceRestoreV2TestLease(t)
	digest := sha256.Sum256([]byte("seeddata"))
	seed.Checkpoint.Bundle.SHA256 = hex.EncodeToString(digest[:])
	seed.Checkpoint.Bundle.Chunks = []string{seed.Checkpoint.Bundle.SHA256}
	saved := nativeMemorySourceReceipt{Version: 1, AttemptID: "owned-attempt", Seed: seed}
	file, err := os.CreateTemp(t.TempDir(), "initial-seed-")
	must(t, err)
	_, err = file.WriteString("seeddata")
	must(t, err)
	file.Close()
	var persisted []byte
	var commits int
	handler := nativeMemorySourceHandler(&saved, "owned-parent", file.Name(), func() error {
		commits++
		persisted, err = json.Marshal(saved)
		return err
	})
	serve := func(method, query, body string, headerOverrides ...[2]string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "https://fixture.invalid/internal/substrate-source/owned-attempt"+query, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer owned-parent")
		r.Header.Set("X-Kabiro-Runtime-Actor-UID", seed.ActorUID)
		r.Header.Set("X-Kabiro-Runtime-Generation", "1")
		r.Header.Set("X-Kabiro-Source-Protocol", "2")
		r.Header.Set("X-Kabiro-Source-Writer-Epoch", "2")
		for _, h := range headerOverrides {
			r.Header.Set(h[0], h[1])
		}
		w := httptest.NewRecorder()
		handler(w, r)
		return w
	}
	if w := serve(http.MethodGet, "", ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), seed.Checkpoint.ID) || saved.Imported {
		t.Fatal("first lease did not offer only its immutable seed")
	}
	chunk := "?chunk=0&checkpoint=" + seed.Checkpoint.ID
	if w := serve(http.MethodGet, chunk, ""); w.Code != http.StatusOK || w.Body.String() != "seeddata" {
		t.Fatal("first import could not download its real seed bytes")
	}
	body := `{"checkpointID":"` + seed.Checkpoint.ID + `","writerEpoch":2}`
	for _, invalid := range []string{`{"checkpointID":"foreign","writerEpoch":2}`, `{"checkpointID":"` + seed.Checkpoint.ID + `","writerEpoch":3}`, strings.TrimSuffix(body, "}") + `,"obsolete":true}`} {
		if w := serve(http.MethodPost, "", invalid); w.Code != http.StatusConflict || saved.Imported {
			t.Fatal("unbound first import acquired retained ownership")
		}
	}
	for range 2 {
		w := serve(http.MethodPost, "", body)
		var ack map[string]any
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &ack) != nil || len(ack) != 6 || ack["actorUID"] != seed.ActorUID || ack["writerEpoch"] != float64(2) || !saved.Imported || commits != 1 {
			t.Fatal("lost-ACK retry changed the first import or its owner")
		}
	}
	var restored nativeMemorySourceReceipt
	if err := json.Unmarshal(persisted, &restored); err != nil || !restored.Imported {
		t.Fatal("first import receipt could not be retained:", err)
	}
	handler = nativeMemorySourceHandler(&restored, "owned-parent", file.Name(), func() error {
		t.Error("retained lease replayed the initial commit")
		return errors.New("retained commits are not needed")
	})
	must(t, os.Remove(file.Name()))
	for range 2 {
		w := serve(http.MethodGet, "", "")
		var lease map[string]any
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &lease) != nil || len(lease) != 7 ||
			lease["version"] != float64(2) || lease["retained"] != true || lease["checkpoint"] != nil ||
			lease["actorUID"] != seed.ActorUID || lease["writerEpoch"] != float64(2) || lease["changeWriterEpoch"] != float64(1) || lease["readOnly"] != false {
			t.Fatalf("retained lease changed its exact shape, Actor or epoch: %s", w.Body.String())
		}
		if serve(http.MethodGet, chunk, "").Code != http.StatusConflict {
			t.Fatal("retained owner reopened the first seed archive")
		}
	}
	for _, header := range []string{"Authorization", "X-Kabiro-Runtime-Actor-UID", "X-Kabiro-Runtime-Generation", "X-Kabiro-Source-Protocol"} {
		if serve(http.MethodGet, "", "", [2]string{header, "foreign"}).Code != http.StatusForbidden {
			t.Fatal("retained lease accepted foreign identity:", header)
		}
	}
	pending := nativeMemorySourceReceipt{Version: 1, AttemptID: saved.AttemptID, Seed: seed}
	handler = nativeMemorySourceHandler(&pending, "owned-parent", file.Name(), func() error { return errors.New("owned receipt persistence failure") })
	if serve(http.MethodPost, "", body).Code != http.StatusServiceUnavailable || pending.Imported {
		t.Fatal("unpersisted first commit was presented as retained ownership")
	}
}

type nativeFixturePeer struct {
	conn *websocket.Conn
	send sync.Mutex
}

type nativeFixtureHub struct {
	mu      sync.Mutex
	peers   map[string]*nativeFixturePeer
	pending map[string]chan Message
}

func newNativeFixtureHub() *nativeFixtureHub {
	return &nativeFixtureHub{peers: map[string]*nativeFixturePeer{}, pending: map[string]chan Message{}}
}

func nativeFixtureRoute(msg Message) string {
	if msg.OperationID != "" {
		return msg.OperationID
	}
	return msg.StreamID
}

func (h *nativeFixtureHub) call(ctx context.Context, role string, msg Message, stopOnError bool) ([]Message, error) {
	key := nativeFixtureRoute(msg)
	ch := make(chan Message, 128)
	h.mu.Lock()
	target := h.peers[role]
	if target == nil || h.pending[key] != nil {
		h.mu.Unlock()
		return nil, errors.New("native qualification peer/operation unavailable")
	}
	h.pending[key] = ch
	h.mu.Unlock()
	defer func() { h.mu.Lock(); delete(h.pending, key); h.mu.Unlock() }()
	target.send.Lock()
	err := target.conn.WriteJSON(msg)
	target.send.Unlock()
	if err != nil {
		return nil, err
	}
	var msgs []Message
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case resp := <-ch:
			msgs = append(msgs, resp)
			if stopOnError && resp.Error != "" {
				return nil, errors.New(resp.Error)
			}
			if resp.Type == "operation-response" || resp.Type == "stream-end" || resp.Type == "stream-error" {
				return msgs, nil
			}
		}
	}
}

func (h *nativeFixtureHub) serveLifetime(t *testing.T, mux http.Handler, lifetime time.Duration) {
	t.Helper()
	sigCtx, cancel := signal.NotifyContext(t.Context(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	ctx, stop := context.WithTimeout(sigCtx, lifetime)
	defer stop()
	secure := &http.Server{Addr: ":18443", Handler: mux, ReadHeaderTimeout: time.Second, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12}}
	observe := &http.Server{Addr: ":18444", Handler: mux, ReadHeaderTimeout: time.Second}
	go func() {
		if err := secure.ListenAndServeTLS("/fixture-cert.pem", "/fixture-key.pem"); err != nil && !errors.Is(err, http.ErrServerClosed) {
			t.Error(err)
			stop()
		}
	}()
	go func() {
		if err := observe.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			t.Error(err)
			stop()
		}
	}()
	<-ctx.Done()
	secure.Close()
	observe.Close()
	h.mu.Lock()
	for _, p := range h.peers {
		p.conn.Close()
	}
	h.mu.Unlock()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		t.Fatal("owned native fixture lifetime expired")
	}
}

func TestNativeMemoryKabiroFixture(t *testing.T) {
	if os.Getenv("KABIRO_NATIVE_MEMORY_FIXTURE") != "1" {
		t.Skip("explicit native Source/MEMORY qualification only")
	}
	if os.Getpid() != 1 || os.Geteuid() != 1000 {
		t.Fatal("fixture requires its own non-root native container")
	}
	var input struct {
		AttemptID, WorkspaceID, Parent, Child, Observe, SeedID, CheckID, ModelToken string
		Entries, Variables                                                          map[string]string
		Coding                                                                      bool
	}
	if json.Unmarshal([]byte(os.Getenv("KABIRO_NATIVE_MEMORY_INPUT")), &input) != nil ||
		!sourceRestoreUUID.MatchString(input.SeedID) || !sourceRestoreUUID.MatchString(input.CheckID) ||
		input.AttemptID == "" || !sourceRestoreUUID.MatchString(input.WorkspaceID) || input.Parent == "" || input.Observe == "" {
		t.Fatal("invalid fixed native qualification identity")
	}
	os.Unsetenv("KABIRO_NATIVE_MEMORY_INPUT")
	if len(input.Variables) > 8 {
		t.Fatal("owned native fixture environment exceeds its bound")
	}
	for name, val := range input.Variables {
		if !nativeProjectVariable(name) || len(val) > 32768 || strings.ContainsRune(val, 0) {
			t.Fatal("owned native fixture environment is invalid")
		}
	}
	identity, err := os.ReadFile("/run/ate/identity/uid")
	must(t, err)
	actorUID := strings.TrimSpace(string(identity))
	const archive, receipt = "/fixture-state/source.tar", "/fixture-state/receipt.json"
	var saved nativeMemorySourceReceipt
	persist := func() error {
		data, err := json.Marshal(saved)
		if err != nil {
			return err
		}
		if err := os.WriteFile(receipt+".tmp", data, 0600); err != nil {
			return err
		}
		return os.Rename(receipt+".tmp", receipt)
	}
	if data, err := os.ReadFile(receipt); errors.Is(err, os.ErrNotExist) {
		source, err := workspacefiles.Open("/fixture/seed")
		must(t, err)
		file, err := os.OpenFile(archive, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		must(t, err)
		bundle, err := source.ExportBundle(file)
		source.Close()
		if err == nil {
			err = file.Sync()
		}
		file.Close()
		must(t, err)
		saved.Version, saved.AttemptID = 1, input.AttemptID
		saved.Seed = sourceRestoreResponse{
			Version: 2, ActorUID: actorUID, WriterEpoch: 2, ChangeWriterEpoch: 1, CheckpointSeedID: &input.SeedID,
			Checkpoint: &sourceRestoreCheckpoint{ID: input.SeedID, WorkspaceID: input.WorkspaceID, SeedID: &input.SeedID, WriterEpoch: 1, Generation: 1, Bundle: bundle},
		}
		must(t, persist())
	} else {
		d := json.NewDecoder(strings.NewReader(string(data)))
		d.DisallowUnknownFields()
		if err != nil || len(data) > 1<<20 || d.Decode(&saved) != nil || d.Decode(new(any)) != io.EOF ||
			saved.Version != 1 || saved.AttemptID != input.AttemptID || validateSourceRestoreLease(saved.Seed, input.WorkspaceID, actorUID, 1) != nil ||
			saved.Seed.WriterEpoch != 2 || saved.Seed.ChangeWriterEpoch != 1 || saved.Seed.ReadOnly ||
			saved.Seed.Checkpoint.ID != input.SeedID || saved.Seed.CheckpointSeedID == nil || *saved.Seed.CheckpointSeedID != input.SeedID || saved.Seed.Checkpoint.Generation != 1 {
			t.Fatal("retained native fixture Source identity changed; historical receipts are not reusable")
		}
	}
	hub := newNativeFixtureHub()
	var sourceEpoch uint64
	var sourceReadyAt, childReadyAt int64
	modelRequests, childReady := saved.ModelRequests, false
	processes, entryGrants := map[string]Message{}, map[string]int64{}
	sourceCall := func(ctx context.Context, op string, body any) ([]byte, error) {
		b, _ := json.Marshal(body)
		msgs, err := hub.call(ctx, "parent", Message{
			Type: "http-request", StreamID: fmt.Sprintf("source-%d", time.Now().UnixNano()),
			Channel: "source", Method: "POST", Path: "/v1/workspaces/" + input.WorkspaceID + "/" + op,
			Headers: map[string]string{"x-kabiro-writer-epoch": "1"}, Data: base64.StdEncoding.EncodeToString(b),
		}, true)
		if err != nil {
			return nil, err
		}
		var out []byte
		for _, m := range msgs {
			if m.Type == "http-response" && m.Status != 200 {
				return nil, fmt.Errorf("native Source %s HTTP %d", op, m.Status)
			}
			if m.Type == "stream-data" {
				part, err := base64.StdEncoding.DecodeString(m.Data)
				if err != nil {
					return nil, err
				}
				out = append(out, part...)
			}
		}
		return out, nil
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/proof/agent/", func(w http.ResponseWriter, r *http.Request) {
		if !input.Coding || r.Header.Get("Authorization") != "Bearer "+input.Observe {
			w.WriteHeader(403)
			return
		}
		path := strings.TrimPrefix(r.URL.Path, "/proof/agent")
		if !strings.HasPrefix(path, "/api/") {
			w.WriteHeader(404)
			return
		}
		if r.URL.RawQuery != "" {
			path += "?" + r.URL.RawQuery
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxMessageBytes+1))
		if err != nil || len(body) > maxMessageBytes {
			w.WriteHeader(400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		msgs, err := hub.call(ctx, "child", Message{
			Type: "http-request", StreamID: fmt.Sprintf("agent-%d", time.Now().UnixNano()), Channel: "agent",
			Method: r.Method, Path: path, Headers: map[string]string{"content-type": r.Header.Get("Content-Type")}, Data: base64.StdEncoding.EncodeToString(body),
		}, true)
		if err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		for _, m := range msgs {
			if m.Type == "http-response" {
				for k, v := range m.Headers {
					w.Header().Set(k, v)
				}
				w.WriteHeader(m.Status)
			}
			if m.Type == "stream-data" {
				if part, err := base64.StdEncoding.DecodeString(m.Data); err == nil {
					w.Write(part)
				} else {
					return
				}
			}
		}
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		if !input.Coding || input.ModelToken == "" || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+input.ModelToken {
			w.WriteHeader(403)
			return
		}
		var req struct{ Model string }
		if json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&req) != nil {
			w.WriteHeader(400)
			return
		}
		hub.mu.Lock()
		modelRequests++
		callNum := modelRequests
		saved.ModelRequests = modelRequests
		pErr := persist()
		hub.mu.Unlock()
		if pErr != nil {
			w.WriteHeader(503)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		deltas := []map[string]any{{"content": "Owned native Actor Coding done"}, {}}
		if callNum == 1 {
			args, _ := json.Marshal(map[string]string{
				"command":     "test ! -w /run/kabiro-skills && test ! -w /run/kabiro-skills/admitted && test ! -w /run/kabiro-skills/admitted/kabiro-" + input.SeedID + "/SKILL.md && printf 'native Actor Coding executed once\\n' >> actor-change.txt",
				"description": "Owned actual native Actor tool execution",
			})
			deltas = []map[string]any{{"tool_calls": []any{map[string]any{"index": 0, "id": "call_owned_native_actor", "type": "function", "function": map[string]string{"name": "shell", "arguments": string(args)}}}}}
		}
		for _, delta := range deltas {
			var finish any
			if callNum == 1 {
				finish = "tool_calls"
			} else if len(delta) == 0 {
				finish = "stop"
			}
			d, _ := json.Marshal(map[string]any{"id": "chatcmpl_owned_actor", "object": "chat.completion.chunk", "created": 1, "model": req.Model, "choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}}})
			fmt.Fprintf(w, "data: %s\n\n", d)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	})
	up := websocket.Upgrader{Subprotocols: []string{ConnectorProtocol}}
	mux.HandleFunc("/internal/runtime-connect", func(w http.ResponseWriter, r *http.Request) {
		role := r.Header.Get("X-Kabiro-Connector-Role")
		exp := map[string]string{"parent": input.Parent, "child": input.Child}[role]
		if exp == "" || r.Header.Get("Authorization") != "Bearer "+exp || r.Header.Get("X-Kabiro-Runtime-Attempt") != input.AttemptID ||
			r.Header.Get("X-Kabiro-Runtime-Generation") != "1" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID {
			w.WriteHeader(403)
			return
		}
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		cur := &nativeFixturePeer{conn: conn}
		reset := func() {
			if role == "parent" {
				sourceEpoch = 0
			} else {
				childReady = false
			}
		}
		hub.mu.Lock()
		hub.peers[role] = cur
		reset()
		hub.mu.Unlock()
		defer func() {
			hub.mu.Lock()
			if hub.peers[role] == cur {
				delete(hub.peers, role)
				reset()
			}
			hub.mu.Unlock()
		}()
		for {
			var msg Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			hub.mu.Lock()
			if msg.Type == "hello" {
				bound := msg.Role == role && msg.AttemptID == input.AttemptID && msg.Generation == 1
				if role == "parent" {
					sourceEpoch = 0
					if bound && saved.Imported && msg.SourceEpoch != nil && *msg.SourceEpoch == saved.Seed.WriterEpoch {
						for _, ch := range msg.Channels {
							if ch.Name == "source" && ch.Kind == "source" {
								sourceEpoch = *msg.SourceEpoch
							}
						}
					}
					if sourceEpoch != 0 && sourceReadyAt == 0 {
						sourceReadyAt = time.Now().UnixNano()
					}
				} else {
					childReady = bound
					if bound {
						childReadyAt = time.Now().UnixNano()
					}
				}
			}
			if role == "child" && msg.Type == "process-state" {
				processes[msg.Process] = msg
			}
			resp := hub.pending[nativeFixtureRoute(msg)]
			hub.mu.Unlock()
			if resp != nil {
				select {
				case resp <- msg:
				default:
					t.Error("native qualification response bound exceeded")
				}
			}
		}
	})
	sourceLease := nativeMemorySourceHandler(&saved, input.Parent, archive, persist)
	mux.HandleFunc("/internal/substrate-source/"+input.AttemptID, func(w http.ResponseWriter, r *http.Request) {
		hub.mu.Lock()
		defer hub.mu.Unlock()
		sourceLease(w, r)
	})
	mux.HandleFunc("/internal/runtime-environment/"+input.AttemptID, func(w http.ResponseWriter, r *http.Request) {
		name := r.Header.Get("X-Kabiro-Runtime-Container")
		if input.Entries[name] == "" || r.Header.Get("Authorization") != "Bearer "+input.Entries[name] || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID {
			w.WriteHeader(403)
			return
		}
		hub.mu.Lock()
		ready := saved.Imported && sourceEpoch == saved.Seed.WriterEpoch
		if ready {
			entryGrants[name] = time.Now().UnixNano()
		}
		hub.mu.Unlock()
		if !ready {
			w.WriteHeader(409)
			return
		}
		vars := []environmentVariable{{Name: "POSTGRES_PASSWORD", Value: "owned-native-database", Runtime: true}, {Name: "PROOF_RUNTIME_NONCE", Value: "runtime-only-entry", Runtime: true}}
		for k, v := range input.Variables {
			replaced := false
			for i := range vars {
				if vars[i].Name == k {
					vars[i].Value, replaced = v, true
				}
			}
			if !replaced {
				vars = append(vars, environmentVariable{Name: k, Value: v, Runtime: true})
			}
		}
		json.NewEncoder(w).Encode(runtimeEnvironment{Version: 0, Bundle: environmentBundle{Variables: vars}})
	})
	mux.HandleFunc("/proof/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+input.Observe {
			w.WriteHeader(401)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
		defer cancel()
		switch r.URL.Path {
		case "/proof/state":
			hub.mu.Lock()
			defer hub.mu.Unlock()
			imports := 0
			if saved.Imported {
				imports = 1
			}
			json.NewEncoder(w).Encode(map[string]any{
				"sourceEpoch": sourceEpoch, "childReady": childReady, "actorUID": actorUID, "writerEpoch": saved.Seed.WriterEpoch,
				"retained": saved.Imported, "seedID": input.SeedID, "seedImports": imports, "modelRequests": modelRequests,
				"sourceReadyAt": sourceReadyAt, "childReadyAt": childReadyAt, "entryGrants": entryGrants, "processes": processes,
			})
		case "/proof/tree":
			data, err := sourceCall(ctx, "list", map[string]any{"path": ""})
			if err != nil {
				http.Error(w, err.Error(), http.StatusServiceUnavailable)
				return
			}
			hub.mu.Lock()
			curEpoch, curChild := sourceEpoch, childReady
			hub.mu.Unlock()
			json.NewEncoder(w).Encode(map[string]any{"listing": json.RawMessage(data), "sourceEpoch": curEpoch, "childReady": curChild})
		case "/proof/check":
			action := "command-read"
			var data []byte
			if r.Method == http.MethodPost {
				action = "command-start"
				d := sha256.Sum256([]byte("native-starter-check-v1:npm run check"))
				data, _ = json.Marshal(CommandRequest{ID: input.CheckID, Digest: hex.EncodeToString(d[:]), Command: "npm run check"})
				f, err := os.OpenFile("/fixture-state/check-intent.json", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
				if err != nil {
					http.Error(w, "owned check already dispatched; observe its original identity", http.StatusConflict)
					return
				}
				_, wErr := f.Write(data)
				if wErr == nil {
					wErr = f.Sync()
				}
				if cErr := f.Close(); wErr != nil || cErr != nil {
					http.Error(w, "owned check intent is unconfirmed", http.StatusServiceUnavailable)
					return
				}
			} else if r.Method == http.MethodGet {
				data, _ = json.Marshal(CommandRead{ID: input.CheckID})
			} else {
				w.WriteHeader(405)
				return
			}
			res, err := hub.call(ctx, "child", Message{Type: "operation-request", OperationID: fmt.Sprintf("starter-check-%d", time.Now().UnixNano()), Action: action, AttemptID: input.AttemptID, Generation: 1, Data: string(data)}, true)
			if err != nil || len(res) != 1 || res[0].Data == "" {
				http.Error(w, "owned check operation unconfirmed", http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(res[0].Data))
		case "/proof/skills":
			if !input.Coding || r.Method != "POST" {
				w.WriteHeader(403)
				return
			}
			body := []byte("---\nname: owned-native-guidance\ndescription: Owned native immutable guidance\n---\nRetain the human draft and execute only the admitted task.\n")
			d := sha256.Sum256(body)
			files := []struct {
				Path       string `json:"path"`
				Body       string `json:"body"`
				Digest     string `json:"digest"`
				Executable bool   `json:"executable"`
			}{{"kabiro-" + input.SeedID + "/SKILL.md", base64.StdEncoding.EncodeToString(body), hex.EncodeToString(d[:]), false}}
			canon, _ := json.Marshal(files)
			md := sha256.Sum256(canon)
			manifest, _ := json.Marshal(map[string]any{"files": files, "digest": hex.EncodeToString(md[:])})
			if _, err := hub.call(ctx, "parent", Message{Type: "operation-request", OperationID: "skills-" + input.SeedID, Action: "skills-install", Data: string(manifest)}, true); err != nil {
				http.Error(w, err.Error(), http.StatusServiceUnavailable)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"confirmed": true, "skillID": "kabiro-" + input.SeedID})
		case "/proof/retained-source":
			if r.Method != http.MethodGet {
				w.WriteHeader(405)
				return
			}
			hub.mu.Lock()
			orig := hub.peers["parent"]
			cur := saved.Imported && orig != nil && sourceEpoch == saved.Seed.WriterEpoch
			hub.mu.Unlock()
			if !cur {
				http.Error(w, "original Source owner is not connected/current", http.StatusServiceUnavailable)
				return
			}
			if _, err := sourceCall(ctx, "stat", map[string]any{"path": ""}); err != nil {
				http.Error(w, err.Error(), http.StatusServiceUnavailable)
				return
			}
			hub.mu.Lock()
			cur = hub.peers["parent"] == orig && sourceEpoch == saved.Seed.WriterEpoch
			hub.mu.Unlock()
			if !cur {
				http.Error(w, "Source connection changed during observation", http.StatusServiceUnavailable)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"sourceCurrent": true, "actorUID": actorUID, "writerEpoch": saved.Seed.WriterEpoch, "changeWriterEpoch": saved.Seed.ChangeWriterEpoch, "seedImports": 1})
		default:
			w.WriteHeader(404)
		}
	})
	hub.serveLifetime(t, mux, 12*time.Minute)
}

func TestNativeDirectKabiroFixture(t *testing.T) {
	if os.Getenv("KABIRO_NATIVE_DIRECT_FIXTURE") != "1" {
		t.Skip("explicit native direct-entry fixture only")
	}
	if os.Getpid() != 1 || os.Geteuid() != 1000 {
		t.Fatal("fixture requires its own non-root native container")
	}
	var input struct {
		AttemptID, WorkspaceID, Parent, Child, Observe string
		Entries                                        map[string]string
	}
	if json.Unmarshal([]byte(os.Getenv("KABIRO_NATIVE_DIRECT_INPUT")), &input) != nil || input.Parent == "" || input.Child == "" || input.Observe == "" {
		t.Fatal("invalid fixed fixture identity")
	}
	os.Unsetenv("KABIRO_NATIVE_DIRECT_INPUT")
	hub := newNativeFixtureHub()
	parentReady, childReady := false, false
	entries := map[string]int64{}
	var parentReadyAt int64
	var pendingReads int
	up := websocket.Upgrader{Subprotocols: []string{ConnectorProtocol}}
	mux := http.NewServeMux()
	mux.HandleFunc("/internal/runtime-connect", func(w http.ResponseWriter, r *http.Request) {
		role := r.Header.Get("X-Kabiro-Connector-Role")
		exp := map[string]string{"parent": input.Parent, "child": input.Child}[role]
		if exp == "" || r.Header.Get("Authorization") != "Bearer "+exp || r.Header.Get("X-Kabiro-Runtime-Attempt") != input.AttemptID ||
			r.Header.Get("X-Kabiro-Runtime-Generation") != "1" || !nativeProjectActorUID.MatchString(r.Header.Get("X-Kabiro-Runtime-Actor-UID")) {
			w.WriteHeader(403)
			return
		}
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		cur := &nativeFixturePeer{conn: conn}
		hub.mu.Lock()
		hub.peers[role] = cur
		hub.mu.Unlock()
		defer func() {
			hub.mu.Lock()
			if hub.peers[role] == cur {
				delete(hub.peers, role)
			}
			hub.mu.Unlock()
		}()
		for {
			var msg Message
			if conn.ReadJSON(&msg) != nil {
				return
			}
			hub.mu.Lock()
			if msg.Type == "hello" && msg.Role == role {
				if role == "parent" {
					for _, c := range msg.Channels {
						if c.Name == "source" {
							parentReady, parentReadyAt = true, time.Now().UnixNano()
						}
					}
				} else {
					childReady = true
				}
			}
			resp := hub.pending[nativeFixtureRoute(msg)]
			hub.mu.Unlock()
			if resp != nil {
				select {
				case resp <- msg:
				default:
					t.Error("fixture response bound exceeded")
				}
			}
		}
	})
	mux.HandleFunc("/internal/runtime-environment/"+input.AttemptID, func(w http.ResponseWriter, r *http.Request) {
		name := r.Header.Get("X-Kabiro-Runtime-Container")
		exp := input.Entries[name]
		if r.Method != "GET" || exp == "" || r.Header.Get("Authorization") != "Bearer "+exp ||
			r.Header.Get("X-Kabiro-Runtime-Generation") != "1" || !nativeProjectActorUID.MatchString(r.Header.Get("X-Kabiro-Runtime-Actor-UID")) {
			w.WriteHeader(403)
			return
		}
		hub.mu.Lock()
		ready := parentReady
		if !ready {
			pendingReads++
		} else {
			entries[name] = time.Now().UnixNano()
		}
		hub.mu.Unlock()
		if !ready {
			w.WriteHeader(409)
			return
		}
		json.NewEncoder(w).Encode(runtimeEnvironment{Version: 0, Bundle: environmentBundle{
			Variables: []environmentVariable{{Name: "POSTGRES_PASSWORD", Value: "owned-native-database", Runtime: true}, {Name: "PROOF_RUNTIME_NONCE", Value: "runtime-only-entry", Runtime: true}},
		}})
	})
	mux.HandleFunc("/proof/state", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+input.Observe {
			w.WriteHeader(401)
			return
		}
		hub.mu.Lock()
		defer hub.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"parentReady": parentReady, "childReady": childReady, "parentReadyAt": parentReadyAt, "entryGrants": entries, "pendingReads": pendingReads})
	})
	mux.HandleFunc("/proof/checkpoint", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+input.Observe {
			w.WriteHeader(401)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		id := "05bacf2a-3223-47e3-bb75-273f049cfd8f"
		var results []Message
		for _, req := range []struct {
			role string
			msg  Message
		}{
			{"child", Message{Type: "operation-request", OperationID: id, Action: "source-drain"}},
			{"parent", Message{Type: "operation-request", OperationID: id, Action: "source-drain", Data: id}},
			{"parent", Message{Type: "http-request", StreamID: id, Channel: "source", Method: "POST", Path: "/v1/workspaces/" + input.WorkspaceID + "/checkpoint", Headers: map[string]string{"x-kabiro-writer-epoch": "1"}, Data: base64.StdEncoding.EncodeToString([]byte(`{"checkpointId":"` + id + `","writerEpoch":1}`))}},
		} {
			msgs, err := hub.call(ctx, req.role, req.msg, false)
			if err != nil {
				http.Error(w, err.Error(), http.StatusServiceUnavailable)
				return
			}
			results = append(results, msgs...)
			for _, m := range msgs {
				if m.Error != "" {
					json.NewEncoder(w).Encode(map[string]any{"confirmed": false, "messages": results})
					return
				}
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"confirmed": true, "messages": results})
	})
	hub.serveLifetime(t, mux, 6*time.Minute)
}
