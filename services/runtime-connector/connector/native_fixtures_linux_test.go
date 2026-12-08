package connector

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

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
	hub.serveLifetime(t, mux, 6*time.Minute)
}
