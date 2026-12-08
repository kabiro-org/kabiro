package connector

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"

	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func sourceSeedRestoreJSON() map[string]any {
	return map[string]any{
		"version": 2, "actorUID": "526dbdeb-6396-42c2-a0ab-6a69f5173b36",
		"checkpointActorUID": nil, "checkpointSeedID": "1ee029eb-4277-42d7-ad99-731398659749",
		"writerEpoch": 2, "changeWriterEpoch": 1,
		"checkpoint": map[string]any{
			"id": "375460ae-0b12-4efb-98b0-5ce0ca928a8d", "workspaceID": "11345112-f121-4739-b2f3-6c6cf60bd2bf",
			"actorUID": nil, "seedID": "1ee029eb-4277-42d7-ad99-731398659749", "writerEpoch": 1, "generation": 1,
			"bundle": map[string]any{"version": 1, "bytes": 8, "sha256": strings.Repeat("a", 64), "chunks": []string{strings.Repeat("a", 64)}},
		},
	}
}

func decodeSourceRestoreTest(t *testing.T, wire map[string]any) sourceRestoreResponse {
	t.Helper()
	data, err := json.Marshal(wire)
	must(t, err)
	var reply sourceRestoreResponse
	must(t, json.Unmarshal(data, &reply))
	return reply
}

func sourceRestoreV2TestLease(t *testing.T) sourceRestoreResponse {
	t.Helper()
	wire := sourceSeedRestoreJSON()
	wire["version"] = 2
	return decodeSourceRestoreTest(t, wire)
}

func sourceRestoreCommitTestRequest(t *testing.T, endpoint string, reply sourceRestoreResponse) *http.Request {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	must(t, err)
	req.Header.Set("Authorization", "Bearer owned-parent")
	req.Header.Set("X-Kabiro-Runtime-Actor-UID", reply.ActorUID)
	req.Header.Set("X-Kabiro-Runtime-Generation", "2")
	req.Header.Set("X-Kabiro-Source-Protocol", "2")
	return req
}

func sourceRestoreCommitTestACK(reply sourceRestoreResponse) map[string]any {
	return map[string]any{
		"version": 2, "actorUID": reply.ActorUID, "checkpointID": reply.Checkpoint.ID,
		"writerEpoch": reply.WriterEpoch, "changeWriterEpoch": reply.ChangeWriterEpoch, "readOnly": reply.ReadOnly,
	}
}

func TestSubstrateSourceRestoreV2LeaseRequirements(t *testing.T) {
	for name, mutate := range map[string]func(map[string]any){
		"missing-version":    func(w map[string]any) { delete(w, "version") },
		"null-version":       func(w map[string]any) { w["version"] = nil },
		"old-version":        func(w map[string]any) { w["version"] = 1 },
		"future-version":     func(w map[string]any) { w["version"] = 3 },
		"missing-checkpoint": func(w map[string]any) { delete(w, "checkpoint"); w["checkpointSeedID"] = nil },
		"null-checkpoint":    func(w map[string]any) { w["checkpoint"], w["checkpointSeedID"] = nil, nil },
		"skipped-epoch":      func(w map[string]any) { w["writerEpoch"] = 3 },
	} {
		t.Run(name, func(t *testing.T) {
			wire := sourceSeedRestoreJSON()
			wire["version"] = 2
			mutate(wire)
			reply := decodeSourceRestoreTest(t, wire)
			check(t, validateSourceRestoreLease(reply, "11345112-f121-4739-b2f3-6c6cf60bd2bf", reply.ActorUID, 1) != nil, "accepted invalid v2 lease")
		})
	}
}

func TestSubstrateSourceRestoreV2SeedSuccessorsAndProvenance(t *testing.T) {
	reply := sourceRestoreV2TestLease(t)
	for _, gen := range []uint64{1, 2, 100} {
		must(t, validateSourceRestoreLease(reply, reply.Checkpoint.WorkspaceID, reply.ActorUID, gen))
	}
	for name, mutate := range map[string]func(*sourceRestoreResponse){
		"recipient":        func(r *sourceRestoreResponse) { r.ActorUID = r.Checkpoint.ID },
		"actor-producer":   func(r *sourceRestoreResponse) { r.CheckpointActorUID = r.ActorUID },
		"actor-and-seed":   func(r *sourceRestoreResponse) { r.Checkpoint.ActorUID = r.ActorUID },
		"missing-seed":     func(r *sourceRestoreResponse) { r.Checkpoint.SeedID = nil },
		"missing-binding":  func(r *sourceRestoreResponse) { r.CheckpointSeedID = nil },
		"different-seed":   func(r *sourceRestoreResponse) { id := r.Checkpoint.ID; r.CheckpointSeedID = &id },
		"malformed-seed":   func(r *sourceRestoreResponse) { id := "invalid"; r.Checkpoint.SeedID, r.CheckpointSeedID = &id, &id },
		"wrong-workspace":  func(r *sourceRestoreResponse) { r.Checkpoint.WorkspaceID = r.ActorUID },
		"unconfirmed":      func(r *sourceRestoreResponse) { r.Checkpoint = nil },
		"overflowed-epoch": func(r *sourceRestoreResponse) { r.WriterEpoch, r.Checkpoint.WriterEpoch = 0, ^uint64(0) },
	} {
		t.Run(name, func(t *testing.T) {
			r := sourceRestoreV2TestLease(t)
			mutate(&r)
			check(t, validateSourceRestoreLease(r, "11345112-f121-4739-b2f3-6c6cf60bd2bf", "526dbdeb-6396-42c2-a0ab-6a69f5173b36", 2) != nil, "accepted foreign/incomplete provenance")
		})
	}
}

func TestSubstrateSourceRestoreBindsCurrentActorAndCheckpointProvenance(t *testing.T) {
	const wsID, actorUID, predUID = "11345112-f121-4739-b2f3-6c6cf60bd2bf", "526dbdeb-6396-42c2-a0ab-6a69f5173b36", "9e6d84df-2a59-41e8-b5bc-1711af5bcc3e"
	orig := sourceRestoreResponse{
		Version: 2, ActorUID: actorUID, CheckpointActorUID: predUID, WriterEpoch: 5, ChangeWriterEpoch: 42,
		Checkpoint: &sourceRestoreCheckpoint{
			ID: "375460ae-0b12-4efb-98b0-5ce0ca928a8d", WorkspaceID: wsID, ActorUID: predUID, WriterEpoch: 4, Generation: 2,
			Bundle: workspacefiles.Bundle{Version: 1, Bytes: 8, SHA256: strings.Repeat("a", 64), Chunks: []string{strings.Repeat("a", 64)}},
		},
	}
	must(t, validateSourceRestoreLease(orig, wsID, actorUID, 3))
	raw, err := json.Marshal(orig)
	must(t, err)
	for _, mutate := range []func(*sourceRestoreResponse){
		func(r *sourceRestoreResponse) { r.ActorUID = predUID },
		func(r *sourceRestoreResponse) { r.CheckpointActorUID = actorUID },
		func(r *sourceRestoreResponse) { r.Checkpoint.ActorUID = actorUID },
		func(r *sourceRestoreResponse) { r.Checkpoint.WorkspaceID = actorUID },
		func(r *sourceRestoreResponse) { r.Checkpoint.WriterEpoch = r.WriterEpoch },
		func(r *sourceRestoreResponse) { r.Checkpoint.WriterEpoch = r.WriterEpoch - 2 },
		func(r *sourceRestoreResponse) { r.Checkpoint.Generation = 0 },
		func(r *sourceRestoreResponse) { r.Checkpoint.Bundle.Bytes = 0 },
		func(r *sourceRestoreResponse) { r.Checkpoint.Bundle.Chunks = nil },
	} {
		var changed sourceRestoreResponse
		must(t, json.Unmarshal(raw, &changed))
		mutate(&changed)
		checkf(t, validateSourceRestoreLease(changed, wsID, actorUID, 3) != nil, "foreign lease accepted: %+v", changed)
	}
	changed := orig
	cp := *orig.Checkpoint
	changed.Checkpoint = &cp
	changed.Checkpoint.Bundle.SHA256 = strings.Repeat("b", 64)
	check(t, !sameSourceRestoreLease(changed, orig), "missed changed SHA256")
}

func TestSubstrateSourceRestoreAcceptsTruthfulPreActorSeed(t *testing.T) {
	reply := decodeSourceRestoreTest(t, sourceSeedRestoreJSON())
	must(t, validateSourceRestoreLease(reply, reply.Checkpoint.WorkspaceID, reply.ActorUID, 1))
	changed := sourceSeedRestoreJSON()
	changed["checkpointSeedID"] = "9e6d84df-2a59-41e8-b5bc-1711af5bcc3e"
	check(t, !sameSourceRestoreLease(decodeSourceRestoreTest(t, changed), reply), "ignored changed seed provenance")
	check(t, validateSourceRestoreLease(reply, reply.Checkpoint.WorkspaceID, reply.ActorUID, 0) != nil, "accepted zero generation")
	wire := sourceSeedRestoreJSON()
	wire["retained"] = false
	must(t, validateSourceRestoreLease(decodeSourceRestoreTest(t, wire), reply.Checkpoint.WorkspaceID, reply.ActorUID, 1))
}

func TestSubstrateSourceRestoreRejectsAmbiguousMissingAndDifferentSeedProvenance(t *testing.T) {
	const actorUID = "526dbdeb-6396-42c2-a0ab-6a69f5173b36"
	for name, mutate := range map[string]func(map[string]any, map[string]any){
		"missing-seed":           func(_, c map[string]any) { delete(c, "seedID") },
		"null-seed":              func(_, c map[string]any) { c["seedID"] = nil },
		"empty-seed":             func(_, c map[string]any) { c["seedID"] = "" },
		"invalid-seed":           func(_, c map[string]any) { c["seedID"] = strings.Repeat("x", 36) },
		"missing-lease-seed":     func(w, _ map[string]any) { delete(w, "checkpointSeedID") },
		"null-lease-seed":        func(w, _ map[string]any) { w["checkpointSeedID"] = nil },
		"empty-lease-seed":       func(w, _ map[string]any) { w["checkpointSeedID"] = "" },
		"different-lease-seed":   func(w, _ map[string]any) { w["checkpointSeedID"] = actorUID },
		"checkpoint-has-actor":   func(_, c map[string]any) { c["actorUID"] = actorUID },
		"lease-has-actor":        func(w, _ map[string]any) { w["checkpointActorUID"] = actorUID },
		"both-have-actor":        func(w, c map[string]any) { c["actorUID"], w["checkpointActorUID"] = actorUID, actorUID },
		"no-native-actor":        func(w, _ map[string]any) { w["actorUID"] = nil },
		"malformed-native":       func(w, _ map[string]any) { w["actorUID"] = strings.Repeat("x", 36) },
		"malformed-checkpoint":   func(_, c map[string]any) { c["id"] = strings.Repeat("x", 36) },
		"wrong-workspace":        func(_, c map[string]any) { c["workspaceID"] = actorUID },
		"stale-writer":           func(w, c map[string]any) { c["writerEpoch"] = w["writerEpoch"] },
		"missing-writer":         func(w, _ map[string]any) { w["writerEpoch"] = 0 },
		"missing-change-writer":  func(w, _ map[string]any) { w["changeWriterEpoch"] = 0 },
		"missing-generation":     func(_, c map[string]any) { c["generation"] = 0 },
		"invalid-matching-seeds": func(w, c map[string]any) { w["checkpointSeedID"], c["seedID"] = strings.Repeat("a", 36), strings.Repeat("a", 36) },
		"no-provenance":          func(w, c map[string]any) { delete(c, "seedID"); w["checkpointSeedID"] = nil },
		"retained-seed":          func(w, _ map[string]any) { w["retained"] = true },
	} {
		t.Run(name, func(t *testing.T) {
			wire := sourceSeedRestoreJSON()
			mutate(wire, wire["checkpoint"].(map[string]any))
			check(t, validateSourceRestoreLease(decodeSourceRestoreTest(t, wire), "11345112-f121-4739-b2f3-6c6cf60bd2bf", actorUID, 1) != nil, "unbound seed accepted")
		})
	}
}

func TestSubstrateSourceRestoreActorCheckpointExcludesAllSeedProvenance(t *testing.T) {
	const predUID = "9e6d84df-2a59-41e8-b5bc-1711af5bcc3e"
	for _, v := range []string{"actor-only", "checkpoint-seed", "lease-seed", "both-seeds", "empty-checkpoint-seed", "empty-lease-seed"} {
		t.Run(v, func(t *testing.T) {
			wire := sourceSeedRestoreJSON()
			cp := wire["checkpoint"].(map[string]any)
			cp["actorUID"], wire["checkpointActorUID"] = predUID, predUID
			switch v {
			case "actor-only":
				delete(cp, "seedID")
				wire["checkpointSeedID"] = nil
			case "checkpoint-seed":
				wire["checkpointSeedID"] = nil
			case "lease-seed":
				delete(cp, "seedID")
			case "empty-checkpoint-seed":
				cp["seedID"], wire["checkpointSeedID"] = "", nil
			case "empty-lease-seed":
				delete(cp, "seedID")
				wire["checkpointSeedID"] = ""
			}
			reply := decodeSourceRestoreTest(t, wire)
			err := validateSourceRestoreLease(reply, reply.Checkpoint.WorkspaceID, reply.ActorUID, 3)
			check(t, (err == nil) == (v == "actor-only"), "exclusive Actor provenance mismatch", err)
		})
	}
}

func TestSubstrateSourceRestoreRejectsStraySeedAndMalformedActorProvenance(t *testing.T) {
	for _, field := range []string{"checkpointActorUID", "checkpointSeedID"} {
		t.Run("no-checkpoint-"+field, func(t *testing.T) {
			wire := sourceSeedRestoreJSON()
			wire["checkpoint"], wire[field] = nil, "1ee029eb-4277-42d7-ad99-731398659749"
			reply := decodeSourceRestoreTest(t, wire)
			check(t, validateSourceRestoreLease(reply, "", reply.ActorUID, 1) != nil, "stray provenance accepted")
		})
	}
	wire := sourceSeedRestoreJSON()
	cp := wire["checkpoint"].(map[string]any)
	delete(cp, "seedID")
	wire["checkpointSeedID"] = nil
	cp["actorUID"] = strings.Repeat("x", 36)
	wire["checkpointActorUID"] = cp["actorUID"]
	reply := decodeSourceRestoreTest(t, wire)
	check(t, validateSourceRestoreLease(reply, reply.Checkpoint.WorkspaceID, reply.ActorUID, 1) != nil, "malformed Actor provenance accepted")
}

func TestSubstrateSourceRestoreRetriesOnlyExactCheckpointReads(t *testing.T) {
	for _, failure := range []string{"gateway", "truncated-body"} {
		t.Run(failure, func(t *testing.T) {
			var calls atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.RawQuery != "chunk=7&checkpoint=owned" || r.Header.Get("Authorization") != "Bearer owned-parent" || r.Header.Get("X-Kabiro-Source-Writer-Epoch") != "5" || r.Header.Get("X-Kabiro-Source-Protocol") != "2" {
					t.Error("read identity changed")
					w.WriteHeader(http.StatusForbidden)
					return
				}
				if calls.Add(1) == 1 {
					if failure == "gateway" {
						w.WriteHeader(http.StatusBadGateway)
					} else {
						w.Header().Set("Content-Length", "100")
						io.WriteString(w, "incomplete")
					}
					return
				}
				io.WriteString(w, "exact checkpoint chunk")
			}))
			defer srv.Close()
			req, err := http.NewRequest(http.MethodGet, srv.URL+"?chunk=7&checkpoint=owned", nil)
			must(t, err)
			req.Header.Set("Authorization", "Bearer owned-parent")
			req.Header.Set("X-Kabiro-Source-Writer-Epoch", "5")
			req.Header.Set("X-Kabiro-Source-Protocol", "2")
			body, err := readSubstrateSourceRestore(t.Context(), srv.Client(), req)
			checkf(t, err == nil && string(body) == "exact checkpoint chunk" && calls.Load() == 2, "body=%q calls=%d err=%v", body, calls.Load(), err)
		})
	}
}

func TestSubstrateSourceRestoreDoesNotRetryAuthorityOrBounds(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusOK} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var calls atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				w.WriteHeader(status)
				if status == http.StatusOK {
					io.WriteString(w, strings.Repeat("x", workspacefiles.SourceChunkBytes+1))
				}
			}))
			defer srv.Close()
			req, err := http.NewRequest(http.MethodGet, srv.URL, nil)
			must(t, err)
			_, err = readSubstrateSourceRestore(t.Context(), srv.Client(), req)
			checkf(t, err != nil && calls.Load() == 1, "calls=%d err=%v", calls.Load(), err)
		})
	}
}

func TestSubstrateSourceRestoreCancellationStopsTransientReads(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
		cancel()
	}))
	defer srv.Close()
	req, err := http.NewRequest(http.MethodGet, srv.URL, nil)
	must(t, err)
	_, err = readSubstrateSourceRestore(ctx, srv.Client(), req)
	checkf(t, errors.Is(err, context.Canceled) && calls.Load() == 1, "calls=%d err=%v", calls.Load(), err)
}

func TestSubstrateSourceRestoreNeverRetriesInvalidServingIdentity(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("wrong-host request reached handler") }))
	defer srv.Close()
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	client := srv.Client()
	tr := client.Transport.(*http.Transport).Clone()
	tr.TLSClientConfig = &tls.Config{RootCAs: tr.TLSClientConfig.RootCAs, ServerName: "wrong.invalid", MinVersion: tls.VersionTLS12}
	client.Transport = tr
	defer tr.CloseIdleConnections()
	req, err := http.NewRequest(http.MethodGet, srv.URL, nil)
	must(t, err)
	_, err = readSubstrateSourceRestore(t.Context(), client, req)
	checkf(t, err != nil && err.Error() == "Source restore serving identity is invalid", "read err=%v", err)
	reply := sourceRestoreV2TestLease(t)
	err = commitSubstrateSourceRestore(t.Context(), client, sourceRestoreCommitTestRequest(t, srv.URL, reply), &reply)
	checkf(t, err != nil && err.Error() == "Source restore commit serving identity is invalid", "commit err=%v", err)
}

func TestSubstrateSourceRestoreCommitDoesNotRetryTLSBodyOrTransportRefusal(t *testing.T) {
	reply := sourceRestoreV2TestLease(t)
	for _, bodyFailure := range []bool{false, true} {
		var calls atomic.Int32
		client := &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			calls.Add(1)
			if bodyFailure {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(iotest.ErrReader(tls.RecordHeaderError{Msg: "invalid TLS record"}))}, nil
			}
			return nil, errors.New("transport refused this request")
		})}
		err := commitSubstrateSourceRestore(t.Context(), client, sourceRestoreCommitTestRequest(t, "https://kabiro.invalid/internal/substrate-source/owned", reply), &reply)
		checkf(t, err != nil && calls.Load() == 1, "body=%v calls=%d err=%v", bodyFailure, calls.Load(), err)
	}
	client := &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) { t.Error("insecure commit reached transport"); return nil, errors.New("HTTP refused") })}
	check(t, commitSubstrateSourceRestore(t.Context(), client, sourceRestoreCommitTestRequest(t, "http://kabiro.invalid", reply), &reply) != nil, "insecure commit accepted")
}

func TestSubstrateSourceRestoreCommitRejectsAuthorityAndMalformedACK(t *testing.T) {
	reply := sourceRestoreV2TestLease(t)
	data, _ := json.Marshal(sourceRestoreCommitTestACK(reply))
	ack := string(data)
	for _, resp := range []struct {
		status int
		body   string
	}{
		{401, ""}, {403, ""}, {404, ""}, {409, ""}, {410, ""}, {500, ""}, {302, ""},
		{200, "{"}, {200, "null"}, {200, strings.Repeat("x", 4097)}, {200, ack + " {}"},
		{200, strings.Replace(ack, `"version":2,`, "", 1)}, {200, strings.Replace(ack, `"version":2`, `"version":1`, 1)},
		{200, strings.Replace(ack, reply.ActorUID, reply.Checkpoint.ID, 1)}, {200, strings.Replace(ack, reply.Checkpoint.ID, reply.ActorUID, 1)},
		{200, strings.Replace(ack, `"writerEpoch":2`, `"writerEpoch":3`, 1)}, {200, strings.Replace(ack, `"writerEpoch":2`, `"writerEpoch":null`, 1)},
		{200, strings.Replace(ack, `"changeWriterEpoch":1,`, "", 1)}, {200, strings.Replace(ack, `"changeWriterEpoch":1`, `"changeWriterEpoch":null`, 1)},
		{200, strings.Replace(ack, `"changeWriterEpoch":1`, `"changeWriterEpoch":0`, 1)}, {200, strings.Replace(ack, `"changeWriterEpoch":1`, `"changeWriterEpoch":-1`, 1)},
		{200, strings.Replace(ack, `"changeWriterEpoch":1`, `"changeWriterEpoch":1.5`, 1)}, {200, strings.Replace(ack, `"readOnly":false,`, "", 1)},
		{200, strings.Replace(ack, `"readOnly":false`, `"readOnly":null`, 1)}, {200, strings.Replace(ack, `"readOnly":false`, `"readOnly":"false"`, 1)},
		{200, strings.Replace(ack, "}", `,"grant":true}`, 1)}, {200, strings.Replace(ack, "}", `,"preservedTreeSHA256":"`+strings.Repeat("a", 64)+`"}`, 1)},
		{200, strings.Replace(ack, "}", `,"preservedTreeSHA256":""}`, 1)}, {200, strings.Replace(ack, "}", `,"preservedTreeSHA256":null}`, 1)},
	} {
		t.Run(http.StatusText(resp.status)+resp.body[:min(len(resp.body), 8)], func(t *testing.T) {
			var calls atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				w.WriteHeader(resp.status)
				io.WriteString(w, resp.body)
			}))
			defer srv.Close()
			err := commitSubstrateSourceRestore(t.Context(), srv.Client(), sourceRestoreCommitTestRequest(t, srv.URL, reply), &reply)
			checkf(t, err != nil && calls.Load() == 1, "calls=%d err=%v", calls.Load(), err)
		})
	}
}

func TestSubstrateSourceRestoreCommitCancellation(t *testing.T) {
	reply := sourceRestoreV2TestLease(t)
	for _, when := range []string{"before-request", "in-flight", "backoff"} {
		t.Run(when, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var calls atomic.Int32
			release := make(chan struct{})
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				if when == "in-flight" {
					cancel()
					<-release
				} else {
					w.WriteHeader(http.StatusServiceUnavailable)
					time.AfterFunc(25*time.Millisecond, cancel)
				}
			}))
			defer srv.Close()
			defer close(release)
			want := int32(1)
			if when == "before-request" {
				cancel()
				want = 0
			}
			err := commitSubstrateSourceRestore(ctx, srv.Client(), sourceRestoreCommitTestRequest(t, srv.URL, reply), &reply)
			checkf(t, (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) && calls.Load() == want, "calls=%d err=%v", calls.Load(), err)
		})
	}
}

func TestSubstrateSourceRestoreV2PublicationRequiresCommitACK(t *testing.T) {
	if os.Geteuid() != 0 && os.Geteuid() != 1000 {
		t.Skip("Source materialization requires development UID 1000 or owned root Linux fixture")
	}
	project := filepath.Join(t.TempDir(), "producer")
	for _, args := range [][]string{{"init", project}, {"-C", project, "config", "kabiro.repositoryIdentity", "owned-project"}} {
		out, err := exec.CommandContext(t.Context(), "git", args...).CombinedOutput()
		checkf(t, err == nil, "Git fixture: %v %s", err, out)
	}
	must(t, os.WriteFile(filepath.Join(project, "saved"), []byte("canonical source"), 0600))
	templateContent := []byte("{\"containers\":[]}\n")
	must(t, os.Mkdir(filepath.Join(project, ".kabiro"), 0700))
	must(t, os.WriteFile(filepath.Join(project, ".kabiro/actor-template.json"), templateContent, 0600))
	templateDigest := sha256.Sum256(templateContent)
	chownTree1000(t, project)
	source, err := workspacefiles.Open(project)
	must(t, err)
	defer source.Close()
	archive, err := os.CreateTemp(t.TempDir(), "bundle-")
	must(t, err)
	defer archive.Close()
	bundle, err := source.ExportBundle(archive)
	must(t, err)
	data, err := os.ReadFile(archive.Name())
	must(t, err)
	for _, tc := range []struct {
		outcome         string
		leases, commits int32
		success         bool
	}{
		{"lost-ack", 2, 2, true}, {"truncated-ack", 2, 2, true},
		{"502", 2, 2, true}, {"503", 2, 2, true}, {"504", 2, 2, true},
		{"revoked", 2, 2, false}, {"rejected", 2, 1, false}, {"wrong-ack", 2, 1, false},
		{"uncertain", 2, 5, false}, {"canceled", 2, 1, false}, {"lease-changed", 2, 0, false},
		{"bad-chunk", 1, 0, false}, {"bad-checksum", 1, 0, false}, {"wrong-project", 1, 0, false}, {"bad-archive", 1, 0, false},
		{"role-drift-readonly", 2, 1, true}, {"role-drift-writable", 2, 1, true}, {"lost-ack-role-drift", 2, 2, true},
		{"missing-readonly", 2, 1, false}, {"null-readonly", 2, 1, false}, {"invalid-role-epoch", 2, 1, false},
		{"role-drift-reget", 2, 1, true}, {"invalid-final-role-epoch", 2, 0, false},
		{"native-template-match", 2, 1, true}, {"native-template-mismatch", 1, 0, false},
		{"native-template-missing", 1, 0, false}, {"same-actor-template-edited", 2, 1, true},
		{"ack-before-marker-failure", 2, 1, false},
	} {
		t.Run(tc.outcome, func(t *testing.T) {
			outcome := tc.outcome
			reply := sourceRestoreV2TestLease(t)
			reply.Checkpoint.Bundle = bundle
			download := data
			if outcome == "bad-checksum" {
				reply.Checkpoint.Bundle.SHA256 = strings.Repeat("0", 64)
			} else if outcome == "bad-archive" {
				download = []byte("not a Source archive")
				h := sha256.Sum256(download)
				d := hex.EncodeToString(h[:])
				reply.Checkpoint.Bundle = workspacefiles.Bundle{Version: 1, Bytes: int64(len(download)), SHA256: d, Chunks: []string{d}}
			}
			var b bootstrap
			b.ParentToken, b.Source.ProjectID, b.Source.WorkspaceID = "owned-parent", "owned-project", reply.Checkpoint.WorkspaceID
			if outcome == "wrong-project" {
				b.Source.ProjectID = "foreign-project"
			}
			b.Assignment.RuntimeAttemptID, b.Assignment.Generation = "owned-attempt", 2
			if strings.HasPrefix(outcome, "native-template-") || outcome == "same-actor-template-edited" {
				b.Assignment.ActorTemplatePath = ".kabiro/actor-template.json"
				b.ProjectTemplate = &nativeProjectTemplate{Path: b.Assignment.ActorTemplatePath, SHA256: hex.EncodeToString(templateDigest[:])}
				if outcome == "native-template-missing" {
					b.Assignment.ActorTemplatePath, b.ProjectTemplate.Path = ".kabiro/missing.json", ".kabiro/missing.json"
				}
				if outcome == "native-template-mismatch" || outcome == "same-actor-template-edited" {
					b.ProjectTemplate.SHA256 = strings.Repeat("f", 64)
				}
				if outcome == "same-actor-template-edited" {
					reply.Checkpoint.ActorUID, reply.CheckpointActorUID, reply.Checkpoint.SeedID, reply.CheckpointSeedID = reply.ActorUID, reply.ActorUID, nil, nil
				}
			}
			if outcome == "role-drift-writable" {
				reply.ReadOnly = true
			}
			root := t.TempDir()
			b.Assignment.WorkspaceFolder, b.Assignment.ConnectorStateDir = filepath.Join(root, "project"), filepath.Join(root, "connector")
			must(t, os.Mkdir(b.Assignment.WorkspaceFolder, 0700))
			must(t, os.WriteFile(filepath.Join(b.Assignment.WorkspaceFolder, "old"), []byte("retain me"), 0600))
			must(t, os.Mkdir(b.Assignment.ConnectorStateDir, 0700))
			marker := filepath.Join(b.Assignment.ConnectorStateDir, "source-restored.json")
			must(t, os.WriteFile(marker, []byte("previous cold start"), 0600))
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var leases, chunks, commits atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/internal/substrate-source/"+b.Assignment.RuntimeAttemptID || r.Header.Get("Authorization") != "Bearer owned-parent" || r.Header.Get("X-Kabiro-Source-Protocol") != "2" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != reply.ActorUID || r.Header.Get("X-Kabiro-Runtime-Generation") != "2" {
					t.Error("restore lost v2 authority")
					w.WriteHeader(http.StatusForbidden)
					return
				}
				if _, err := os.Stat(marker); !os.IsNotExist(err) {
					t.Error("execution marker exists before commit ACK")
				}
				if r.Method == http.MethodGet && r.URL.RawQuery == "" {
					if leases.Add(1) > 2 {
						t.Error("replayed lease acquisition")
					}
					cur := reply
					if leases.Load() == 2 {
						switch outcome {
						case "lease-changed":
							saved := *reply.Checkpoint
							cur.Checkpoint = &saved
							cur.Checkpoint.Bundle.SHA256 = strings.Repeat("0", 64)
						case "role-drift-reget":
							cur.ChangeWriterEpoch++
							cur.ReadOnly = true
						case "invalid-final-role-epoch":
							cur.ChangeWriterEpoch = 0
						}
					}
					json.NewEncoder(w).Encode(cur)
					return
				}
				if r.Method == http.MethodGet {
					if chunks.Add(1) > 1 || r.URL.Query().Get("checkpoint") != reply.Checkpoint.ID || r.URL.Query().Get("chunk") != "0" || r.Header.Get("X-Kabiro-Source-Writer-Epoch") != "2" {
						t.Error("download identity changed or replayed")
					}
					if outcome == "bad-chunk" {
						w.Write(bytes.Repeat([]byte("x"), len(download)))
					} else {
						w.Write(download)
					}
					return
				}
				if r.Method != http.MethodPost || r.URL.RawQuery != "" {
					w.WriteHeader(http.StatusForbidden)
					return
				}
				if body, err := io.ReadAll(r.Body); err != nil || string(body) != `{"checkpointID":"`+reply.Checkpoint.ID+`","writerEpoch":2}` || r.Header.Get("Content-Type") != "application/json" {
					t.Error("commit body mismatch")
				}
				if canonical, err := os.ReadFile(filepath.Join(b.Assignment.WorkspaceFolder, "saved")); err != nil || string(canonical) != "canonical source" {
					t.Error("commit preceded canonical publication")
				}
				impData, err := os.ReadFile(filepath.Join(b.Assignment.ConnectorStateDir, "source-imported.json"))
				var imported map[string]any
				if err != nil || json.Unmarshal(impData, &imported) != nil || imported["version"] != float64(1) || imported["actorUID"] != reply.ActorUID || imported["workspaceID"] != b.Source.WorkspaceID || imported["projectID"] != b.Source.ProjectID || imported["attemptID"] != b.Assignment.RuntimeAttemptID || imported["generation"] != float64(2) || imported["writerEpoch"] != float64(reply.WriterEpoch) || imported["checkpointID"] != reply.Checkpoint.ID {
					t.Error("commit preceded durable publication identity")
				}
				count := commits.Add(1)
				ack := sourceRestoreCommitTestACK(reply)
				switch outcome {
				case "ack-before-marker-failure":
					_ = os.Mkdir(marker, 0700)
					json.NewEncoder(w).Encode(ack)
				case "native-template-match", "same-actor-template-edited":
					json.NewEncoder(w).Encode(ack)
				case "rejected":
					w.WriteHeader(http.StatusForbidden)
				case "revoked":
					w.WriteHeader(map[bool]int{true: 502, false: 409}[count == 1])
				case "uncertain":
					w.WriteHeader(http.StatusServiceUnavailable)
				case "canceled":
					cancel()
					w.WriteHeader(http.StatusServiceUnavailable)
				case "wrong-ack":
					ack["actorUID"] = reply.Checkpoint.ID
					json.NewEncoder(w).Encode(ack)
				case "role-drift-readonly", "role-drift-writable", "lost-ack-role-drift", "role-drift-reget":
					ack["changeWriterEpoch"] = reply.ChangeWriterEpoch + uint64(count)
					if outcome == "role-drift-reget" {
						ack["changeWriterEpoch"] = reply.ChangeWriterEpoch + 2
					}
					ack["readOnly"] = outcome == "role-drift-readonly" || (outcome == "lost-ack-role-drift" && count == 1)
					if outcome == "lost-ack-role-drift" && count == 1 {
						w.Header().Set("Content-Length", "4096")
					}
					json.NewEncoder(w).Encode(ack)
				case "missing-readonly":
					delete(ack, "readOnly")
					json.NewEncoder(w).Encode(ack)
				case "null-readonly":
					ack["readOnly"] = nil
					json.NewEncoder(w).Encode(ack)
				case "invalid-role-epoch":
					ack["changeWriterEpoch"] = 0
					json.NewEncoder(w).Encode(ack)
				default:
					if count == 1 {
						switch outcome {
						case "502", "503", "504":
							w.WriteHeader(map[string]int{"502": 502, "503": 503, "504": 504}[outcome])
						case "truncated-ack":
							w.Header().Set("Content-Length", "200")
							io.WriteString(w, `{"version":2`)
						default:
							if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
								conn.Close()
							}
						}
					} else {
						json.NewEncoder(w).Encode(sourceRestoreCommitTestACK(reply))
					}
				}
			}))
			defer srv.Close()
			endpoint, _ := url.Parse(srv.URL + "/internal/substrate-source/" + b.Assignment.RuntimeAttemptID)
			err := restoreSubstrateSource(ctx, b, reply.ActorUID, srv.Client(), endpoint)
			checkf(t, (err == nil) == tc.success && leases.Load() == tc.leases && chunks.Load() == 1 && commits.Load() == tc.commits, "err=%v leases=%d chunks=%d commits=%d", err, leases.Load(), chunks.Load(), commits.Load())
			wantStages := map[bool]int{true: 0, false: 1}[tc.success]
			stages, sErr := filepath.Glob(filepath.Join(root, ".kabiro-source-restore-*"))
			checkf(t, sErr == nil && len(stages) == wantStages, "stages=%d want=%d err=%v", len(stages), wantStages, sErr)
			if tc.success {
				restored, err := readNativeRestored(b, reply.ActorUID)
				epoch, readOnly := reply.ChangeWriterEpoch, reply.ReadOnly
				switch outcome {
				case "role-drift-readonly", "role-drift-writable", "lost-ack-role-drift":
					epoch += uint64(tc.commits)
					readOnly = outcome == "role-drift-readonly"
				case "role-drift-reget":
					epoch += 2
					readOnly = false
				}
				checkf(t, err == nil && restored.WriterEpoch == 2 && restored.ChangeWriterEpoch == epoch && restored.ReadOnly == readOnly, "marker mismatch: %+v %v", restored, err)
			} else if outcome != "ack-before-marker-failure" {
				_, mErr := os.Stat(marker)
				check(t, os.IsNotExist(mErr), "rejected commit published marker")
			}
			if outcome == "ack-before-marker-failure" {
				_, rErr := readNativeRestored(b, reply.ActorUID)
				check(t, rErr != nil, "failed final marker admitted Work")
				must(t, os.Remove(marker))
				must(t, os.WriteFile(filepath.Join(b.Assignment.WorkspaceFolder, "saved"), []byte("dirty after initial import"), 0600))
				unchanged := retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)
				wire := map[string]any{"version": 2, "retained": true, "actorUID": reply.ActorUID, "writerEpoch": reply.WriterEpoch, "changeWriterEpoch": 99, "readOnly": true, "checkpoint": nil}
				var calls atomic.Int32
				retained := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					if r.Method != http.MethodGet || r.URL.RawQuery != "" {
						t.Error("replayed import/commit")
						w.WriteHeader(http.StatusForbidden)
						return
					}
					json.NewEncoder(w).Encode(wire)
				}))
				defer retained.Close()
				target, _ := url.Parse(retained.URL + "/internal/substrate-source/" + b.Assignment.RuntimeAttemptID)
				err := restoreSubstrateSource(t.Context(), b, reply.ActorUID, retained.Client(), target)
				check(t, err == nil && calls.Load() == 1, "retained recovery failed", err)
				unchanged()
				cur, err := readNativeRestored(b, reply.ActorUID)
				check(t, err == nil && cur.ChangeWriterEpoch == 99 && cur.ReadOnly, "retained role refresh failed", err)
			}
			if tc.commits == 0 {
				old, err := os.ReadFile(filepath.Join(b.Assignment.WorkspaceFolder, "old"))
				check(t, err == nil && string(old) == "retain me", "invalid import replaced canonical Source")
			}
		})
	}
}

func retainedSourceFixture(t *testing.T) (bootstrap, string, map[string]any, map[string]any) {
	t.Helper()
	const actorUID = "526dbdeb-6396-42c2-a0ab-6a69f5173b36"
	var b bootstrap
	b.ParentToken, b.Source.ProjectID, b.Source.WorkspaceID = "owned-parent", "owned-project", "11345112-f121-4739-b2f3-6c6cf60bd2bf"
	b.Assignment.RuntimeAttemptID, b.Assignment.Generation = "owned-attempt", 2
	root := t.TempDir()
	b.Assignment.WorkspaceFolder, b.Assignment.ConnectorStateDir = filepath.Join(root, "project"), filepath.Join(root, "control")
	must(t, os.Mkdir(b.Assignment.WorkspaceFolder, 0700))
	must(t, os.Mkdir(b.Assignment.ConnectorStateDir, 0700))
	project := b.Assignment.WorkspaceFolder
	git := func(args ...string) {
		t.Helper()
		out, err := exec.CommandContext(t.Context(), "git", append([]string{"-C", project}, args...)...).CombinedOutput()
		checkf(t, err == nil, "retained checkout: %v %s", err, out)
	}
	git("init")
	git("config", "kabiro.repositoryIdentity", b.Source.ProjectID)
	commitFile(t, project, "tracked", "initial source\n")
	git("add", "tracked")
	git("-c", "user.name=Owned Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "initial")
	commitFile(t, project, "tracked", "staged edits\n")
	git("add", "tracked")
	commitFile(t, project, "tracked", "unsaved-to-index edits\n")
	commitFile(t, project, "untracked", "retained untracked data\n")
	must(t, os.Link(filepath.Join(project, "untracked"), filepath.Join(project, "hardlink")))
	must(t, os.Symlink("tracked", filepath.Join(project, "symlink")))
	b.Assignment.ActorTemplatePath = ".kabiro/actor-template.json"
	b.ProjectTemplate = &nativeProjectTemplate{Path: b.Assignment.ActorTemplatePath, SHA256: strings.Repeat("f", 64)}
	proof := map[string]any{"version": 1, "workspaceID": b.Source.WorkspaceID, "projectID": b.Source.ProjectID, "attemptID": b.Assignment.RuntimeAttemptID, "generation": b.Assignment.Generation, "actorUID": actorUID, "writerEpoch": 2, "checkpointID": "375460ae-0b12-4efb-98b0-5ce0ca928a8d"}
	wire := map[string]any{"version": 2, "retained": true, "actorUID": actorUID, "writerEpoch": 2, "changeWriterEpoch": 43, "readOnly": false, "checkpoint": nil}
	return b, actorUID, proof, wire
}

func writeRetainedSourceProof(t *testing.T, b bootstrap, proof map[string]any) {
	t.Helper()
	data, err := json.Marshal(proof)
	must(t, err)
	must(t, os.WriteFile(filepath.Join(b.Assignment.ConnectorStateDir, "source-imported.json"), data, 0600))
}

func retainedSourceUnchanged(t *testing.T, project string) func() {
	t.Helper()
	type entry struct {
		info os.FileInfo
		data []byte
	}
	capture := func() map[string]entry {
		t.Helper()
		res := map[string]entry{}
		must(t, filepath.Walk(project, func(p string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			var data []byte
			if info.Mode().IsRegular() {
				data, err = os.ReadFile(p)
			} else if info.Mode()&os.ModeSymlink != 0 {
				var target string
				target, err = os.Readlink(p)
				data = []byte(target)
			}
			res[p] = entry{info, data}
			return err
		}))
		return res
	}
	before := capture()
	return func() {
		t.Helper()
		after := capture()
		check(t, len(after) == len(before), "retained checkout entries changed")
		for p, prev := range before {
			cur, ok := after[p]
			checkf(t, ok && os.SameFile(prev.info, cur.info) && prev.info.Mode() == cur.info.Mode() && prev.info.ModTime().Equal(cur.info.ModTime()) && bytes.Equal(prev.data, cur.data), "retained checkout changed: %s", p)
		}
	}
}

func retainedSourceRestore(t *testing.T, b bootstrap, actorUID string, wire map[string]any) error {
	t.Helper()
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.Path != "/internal/substrate-source/"+b.Assignment.RuntimeAttemptID || r.Header.Get("Authorization") != "Bearer owned-parent" || r.Header.Get("X-Kabiro-Runtime-Actor-UID") != actorUID || r.Header.Get("X-Kabiro-Runtime-Generation") != "2" || r.Header.Get("X-Kabiro-Source-Protocol") != "2" {
			t.Error("retained Source requested download/commit or lost authority")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		json.NewEncoder(w).Encode(wire)
	}))
	defer srv.Close()
	endpoint, _ := url.Parse(srv.URL + "/internal/substrate-source/" + b.Assignment.RuntimeAttemptID)
	err := restoreSubstrateSource(t.Context(), b, actorUID, srv.Client(), endpoint)
	stages, sErr := filepath.Glob(filepath.Join(filepath.Dir(b.Assignment.WorkspaceFolder), ".kabiro-source-restore-*"))
	check(t, calls.Load() <= 1 && sErr == nil && len(stages) == 0, "retained Source replayed or staged import")
	return err
}

func TestSubstrateSourceRetainedColdRestorePreservesCheckoutAndRefreshesRole(t *testing.T) {
	for _, readOnly := range []bool{false, true} {
		t.Run(map[bool]string{false: "writable", true: "read-only"}[readOnly], func(t *testing.T) {
			b, actorUID, proof, wire := retainedSourceFixture(t)
			writeRetainedSourceProof(t, b, proof)
			proofPath := filepath.Join(b.Assignment.ConnectorStateDir, "source-imported.json")
			proofInfo, err := os.Stat(proofPath)
			must(t, err)
			defer retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)()
			for i, role := range []uint64{43, 44} {
				curRO := readOnly != (i == 1)
				wire["changeWriterEpoch"], wire["readOnly"] = role, curRO
				must(t, retainedSourceRestore(t, b, actorUID, wire))
				marker, err := readNativeRestored(b, actorUID)
				checkf(t, err == nil && marker.WriterEpoch == 2 && marker.ChangeWriterEpoch == role && marker.ReadOnly == curRO, "role refresh failed: %+v %v", marker, err)
			}
			cur, err := os.Stat(proofPath)
			check(t, err == nil && os.SameFile(proofInfo, cur), "rewrote import identity")
		})
	}
}

func TestSubstrateSourceRetainedColdRestoreUsesDurableFirstPublication(t *testing.T) {
	b, actorUID, _, wire := retainedSourceFixture(t)
	defer retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)()
	reply := decodeSourceRestoreTest(t, sourceSeedRestoreJSON())
	must(t, persistSourceImport(b, reply))
	path := filepath.Join(b.Assignment.ConnectorStateDir, "source-imported.json")
	before, err := os.ReadFile(path)
	must(t, err)
	info, err := os.Stat(path)
	check(t, err == nil && info.Mode() == 0600, "wrong proof mode")
	must(t, retainedSourceRestore(t, b, actorUID, wire))
	reply.ActorUID = reply.Checkpoint.ID
	check(t, persistSourceImport(b, reply) != nil, "another publication replaced import identity")
	after, err := os.ReadFile(path)
	check(t, err == nil && bytes.Equal(before, after), "original import identity changed")
}

func TestSubstrateSourceRetainedColdRestoreRefusesInitialSeedReplay(t *testing.T) {
	b, actorUID, proof, _ := retainedSourceFixture(t)
	writeRetainedSourceProof(t, b, proof)
	defer retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)()
	check(t, retainedSourceRestore(t, b, actorUID, sourceSeedRestoreJSON()) != nil, "reimported old seed")
}

func TestSubstrateSourceRetainedColdRestoreRejectsForeignOrUnconfirmedCheckout(t *testing.T) {
	for name, mutate := range map[string]func(*testing.T, *bootstrap, map[string]any){
		"missing-proof":      func(t *testing.T, b *bootstrap, _ map[string]any) { must(t, os.Remove(filepath.Join(b.Assignment.ConnectorStateDir, "source-imported.json"))) },
		"foreign-workspace":  func(_ *testing.T, _ *bootstrap, p map[string]any) { p["workspaceID"] = p["actorUID"] },
		"foreign-project":    func(_ *testing.T, _ *bootstrap, p map[string]any) { p["projectID"] = "foreign-project" },
		"foreign-actor":      func(_ *testing.T, _ *bootstrap, p map[string]any) { p["actorUID"] = p["workspaceID"] },
		"foreign-attempt":    func(_ *testing.T, _ *bootstrap, p map[string]any) { p["attemptID"] = "foreign-attempt" },
		"foreign-generation": func(_ *testing.T, _ *bootstrap, p map[string]any) { p["generation"] = 3 },
		"foreign-owner":      func(_ *testing.T, _ *bootstrap, p map[string]any) { p["writerEpoch"] = 3 },
		"missing-checkpoint": func(_ *testing.T, _ *bootstrap, p map[string]any) { delete(p, "checkpointID") },
		"unknown-version":    func(_ *testing.T, _ *bootstrap, p map[string]any) { p["version"] = 2 },
		"public-state":       func(t *testing.T, b *bootstrap, _ map[string]any) { must(t, os.Chmod(b.Assignment.ConnectorStateDir, 0755)) },
		"missing-checkout": func(t *testing.T, b *bootstrap, _ map[string]any) {
			orig := b.Assignment.WorkspaceFolder
			b.Assignment.WorkspaceFolder += "-missing"
			t.Cleanup(func() {
				if _, err := os.Stat(orig); err != nil {
					t.Error("original checkout removed:", err)
				}
			})
		},
	} {
		t.Run(name, func(t *testing.T) {
			b, actorUID, proof, wire := retainedSourceFixture(t)
			defer retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)()
			writeRetainedSourceProof(t, b, proof)
			mutate(t, &b, proof)
			if name != "missing-proof" {
				writeRetainedSourceProof(t, b, proof)
			}
			role, _ := json.Marshal(sourceRestored{AttemptID: b.Assignment.RuntimeAttemptID, Generation: b.Assignment.Generation, ActorUID: actorUID, WriterEpoch: 2, ChangeWriterEpoch: 1})
			must(t, os.WriteFile(filepath.Join(b.Assignment.ConnectorStateDir, "source-restored.json"), role, 0600))
			err := retainedSourceRestore(t, b, actorUID, wire)
			_, rErr := readNativeRestored(b, actorUID)
			check(t, err != nil && rErr != nil, "adopted foreign checkout or left usable marker")
		})
	}
}

func TestSubstrateSourceRetainedColdRestoreRejectsUnsafeProof(t *testing.T) {
	for _, v := range []string{"malformed", "oversized", "trailing", "public", "symlink", "hardlink", "directory", "foreign-owner"} {
		t.Run(v, func(t *testing.T) {
			b, actorUID, proof, wire := retainedSourceFixture(t)
			writeRetainedSourceProof(t, b, proof)
			defer retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)()
			path := filepath.Join(b.Assignment.ConnectorStateDir, "source-imported.json")
			switch v {
			case "malformed":
				must(t, os.WriteFile(path, []byte("{"), 0600))
			case "oversized":
				must(t, os.WriteFile(path, []byte(strings.Repeat(" ", 4096)+"{}"), 0600))
			case "trailing":
				f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
				must(t, err)
				_, err = f.WriteString("{}")
				f.Close()
				must(t, err)
			case "public":
				must(t, os.Chmod(path, 0644))
			case "symlink", "hardlink":
				target := filepath.Join(t.TempDir(), "foreign-proof")
				must(t, os.Rename(path, target))
				if v == "symlink" {
					must(t, os.Symlink(target, path))
				} else {
					must(t, os.Link(target, path))
					t.Cleanup(func() { os.Remove(target) })
				}
			case "directory":
				must(t, os.Remove(path))
				must(t, os.Mkdir(path, 0600))
			case "foreign-owner":
				if os.Geteuid() != 0 {
					t.Skip("changing proof owner requires root")
				}
				must(t, os.Chown(path, 1000, 1000))
			}
			check(t, retainedSourceRestore(t, b, actorUID, wire) != nil, "unsafe proof admitted retained Source")
		})
	}
}

func TestSubstrateSourceRetainedColdRestoreRejectsAmbiguousLease(t *testing.T) {
	for name, mutate := range map[string]func(map[string]any){
		"absent-discriminant": func(w map[string]any) { delete(w, "retained") },
		"false-discriminant":  func(w map[string]any) { w["retained"] = false },
		"null-discriminant":   func(w map[string]any) { w["retained"] = nil },
		"wrong-version":       func(w map[string]any) { w["version"] = 1 },
		"foreign-actor":       func(w map[string]any) { w["actorUID"] = "11345112-f121-4739-b2f3-6c6cf60bd2bf" },
		"missing-owner":       func(w map[string]any) { delete(w, "writerEpoch") },
		"missing-role":        func(w map[string]any) { delete(w, "changeWriterEpoch") },
		"missing-readonly":    func(w map[string]any) { delete(w, "readOnly") },
		"null-readonly":       func(w map[string]any) { w["readOnly"] = nil },
		"missing-checkpoint":  func(w map[string]any) { delete(w, "checkpoint") },
		"checkpoint":          func(w map[string]any) { w["checkpoint"] = sourceSeedRestoreJSON()["checkpoint"] },
		"actor-provenance":    func(w map[string]any) { w["checkpointActorUID"] = w["actorUID"] },
		"seed-provenance":     func(w map[string]any) { w["checkpointSeedID"] = w["actorUID"] },
	} {
		t.Run(name, func(t *testing.T) {
			b, actorUID, proof, wire := retainedSourceFixture(t)
			writeRetainedSourceProof(t, b, proof)
			defer retainedSourceUnchanged(t, b.Assignment.WorkspaceFolder)()
			mutate(wire)
			check(t, retainedSourceRestore(t, b, actorUID, wire) != nil, "ambiguous retained lease admitted")
		})
	}
}

func TestNativeSourceProxyAllowsCompleteCheckpointPastOrdinaryHeaderDeadline(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "source.sock")
	ln, err := net.Listen("unix", socket)
	must(t, err)
	svc := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/workspaces/owned/checkpoint" || r.Header.Get("X-Kabiro-Writer-Epoch") != "7" || r.Header.Get("Authorization") != "Bearer owned-source-capability" {
			http.Error(w, "wrong Source authority", http.StatusForbidden)
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(10*time.Second + 100*time.Millisecond):
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"complete":true}`)
	})}
	go svc.Serve(ln)
	defer svc.Close()
	proxy, tr := nativeSourceProxy(socket, workspacefiles.Access{Token: "owned-source-capability", ServiceID: "source-owned", Epoch: 3})
	defer tr.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/workspaces/owned/checkpoint", nil)
	req.Header.Set("X-Kabiro-Writer-Epoch", "7")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)
	checkf(t, rec.Code == http.StatusOK && rec.Body.String() == `{"complete":true}`, "checkpoint cut off: %d %s", rec.Code, rec.Body.String())
}

func TestNativeSourceProxyStillHonorsCallerCancellation(t *testing.T) {
	for _, admitted := range []bool{false, true} {
		t.Run(map[bool]string{false: "before-source-admission", true: "after-source-admission"}[admitted], func(t *testing.T) {
			socket := filepath.Join(t.TempDir(), "source.sock")
			ln, err := net.Listen("unix", socket)
			must(t, err)
			entered, cancelled := make(chan struct{}), make(chan struct{})
			svc := &http.Server{Handler: http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				close(entered)
				<-r.Context().Done()
				close(cancelled)
			})}
			go svc.Serve(ln)
			defer svc.Close()
			proxy, tr := nativeSourceProxy(socket, workspacefiles.Access{Token: "owned-source-capability"})
			defer tr.CloseIdleConnections()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if !admitted {
				cancel()
			}
			rec, done := httptest.NewRecorder(), make(chan struct{})
			go func() {
				proxy.ServeHTTP(rec, httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/workspaces/owned/checkpoint", nil))
				close(done)
			}()
			if admitted {
				awaitSig(t, entered, time.Second, "Source request not admitted")
				cancel()
			}
			awaitSig(t, done, time.Second, "cancellation did not end proxy request")
			checkf(t, rec.Code == http.StatusServiceUnavailable, "status=%d", rec.Code)
			if admitted {
				awaitSig(t, cancelled, time.Second, "abandoned Source request not cancelled")
			} else {
				select {
				case <-entered:
					t.Fatal("already cancelled request reached Source")
				default:
				}
			}
		})
	}
}

func TestNativeSourceOwnerServesOnlyItsReadyService(t *testing.T) {
	var calls int
	req := httptest.NewRequest(http.MethodPost, "/v1/workspaces/owned/stat", nil)
	svc := &nativeSourceService{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r != req {
			t.Error("replaced authenticated request")
		}
		w.Header().Set("X-Owned-Source", "unchanged")
		w.WriteHeader(http.StatusAccepted)
	})}
	for _, sc := range []struct {
		name    string
		service *nativeSourceService
		ready   bool
		status  int
	}{{"missing-service", nil, true, 503}, {"not-ready", svc, false, 503}, {"ready", svc, true, 202}} {
		t.Run(sc.name, func(t *testing.T) {
			owner := &nativeSourceOwner{service: sc.service}
			owner.ready.Store(sc.ready)
			owner.epoch.Store(7)
			rec := httptest.NewRecorder()
			owner.ServeHTTP(rec, req)
			checkf(t, rec.Code == sc.status && owner.epoch.Load() == 7, "status=%d epoch=%d", rec.Code, owner.epoch.Load())
			check(t, sc.status != 202 || rec.Header().Get("X-Owned-Source") == "unchanged", "lost service response")
			check(t, sc.status != 503 || rec.Body.String() == "Native Source is unavailable\n", "unexpected unavailable body")
		})
	}
	check(t, calls == 1, "dispatched without ready service")
}

func TestNativeSourceOwnerCloseRevokesReadinessAndStopsOnlyOnce(t *testing.T) {
	var stops int
	svc := &nativeSourceService{Handler: http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("closed owner dispatched request") })}
	owner := &nativeSourceOwner{service: svc}
	owner.ready.Store(true)
	owner.epoch.Store(7)
	owner.stop = func() {
		stops++
		if owner.ready.Load() {
			t.Error("still ready on stop")
		}
	}
	owner.close()
	owner.close()
	rec := httptest.NewRecorder()
	owner.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	check(t, stops == 1 && owner.stop == nil && !owner.ready.Load() && owner.epoch.Load() == 7 && owner.service == svc && rec.Code == 503, "close mismatch")
}
