package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	ate "go.ate.dev/substrate/api/ateapi/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/connectivity"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type testControl struct {
	ate.UnimplementedControlServer
	suspendMode      ate.DurabilityMode
	deleteOptions    *ate.DeleteOptions
	deleteTagOptions *ate.DeleteOptions
	createdTag       *ate.Tag
	createdActor     *ate.Actor
	blockResume      chan struct{}
	resumeEntered    chan struct{}
}

func (s *testControl) GetActor(ctx context.Context, r *ate.GetActorRequest) (*ate.Actor, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if got := md.Get("authorization"); len(got) != 1 || got[0] != "Bearer rotated-api-audience-token" {
		return nil, status.Error(codes.Unauthenticated, "unaccepted projected audience/token")
	}
	return &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.Actor.Name, Atespace: r.Actor.Atespace, Uid: "original-uid", Version: 7}}, nil
}
func (s *testControl) SuspendActor(_ context.Context, r *ate.SuspendActorRequest) (*ate.SuspendActorResponse, error) {
	s.suspendMode = r.GetOptions().GetMode()
	return &ate.SuspendActorResponse{}, nil
}
func (s *testControl) DeleteActor(_ context.Context, r *ate.DeleteActorRequest) (*ate.Actor, error) {
	s.deleteOptions = r.Options
	return &ate.Actor{}, nil
}
func (s *testControl) CreateActor(_ context.Context, r *ate.CreateActorRequest) (*ate.Actor, error) {
	s.createdActor = r.GetActor()
	return r.GetActor(), nil
}
func (s *testControl) CreateTag(_ context.Context, r *ate.CreateTagRequest) (*ate.Tag, error) {
	s.createdTag = r.GetTag()
	return &ate.Tag{
		Metadata:    &ate.ResourceMetadata{Atespace: r.GetTag().GetMetadata().GetAtespace(), Name: r.GetTag().GetMetadata().GetName(), Uid: "tag-uid-1", Version: 1},
		Scope:       r.GetTag().GetScope(),
		SourceActor: r.GetTag().GetSourceActor(),
		Status: &ate.TagStatus{
			ActorTemplateUid: "tpl-uid-1",
			Snapshot: &ate.Snapshot{
				Uuid:       "snap-1",
				Generation: 1,
				Owner:      ate.SnapshotOwner_SNAPSHOT_OWNER_TAG,
				Fidelity:   ate.SnapshotFidelity_SNAPSHOT_FIDELITY_MEMORY,
				DurableSnapshot: &ate.SnapshotStorage{
					State:  ate.SnapshotStorageState_SNAPSHOT_STORAGE_STATE_COMPLETED,
					Object: &ate.ObjectSnapshot{SnapshotUri: "s3://bucket/tags/tag-uid-1/snap-1"},
				},
			},
		},
	}, nil
}
func (s *testControl) GetTag(_ context.Context, r *ate.GetTagRequest) (*ate.Tag, error) {
	return &ate.Tag{
		Metadata: &ate.ResourceMetadata{Atespace: r.GetTag().GetAtespace(), Name: r.GetTag().GetName(), Uid: "tag-uid-1", Version: 1},
		Scope:    ate.TagScope_TAG_SCOPE_ATESPACE,
		Status: &ate.TagStatus{
			ActorTemplateUid: "tpl-uid-1",
			Snapshot: &ate.Snapshot{
				Uuid:       "snap-1",
				Generation: 1,
				Owner:      ate.SnapshotOwner_SNAPSHOT_OWNER_TAG,
				Fidelity:   ate.SnapshotFidelity_SNAPSHOT_FIDELITY_MEMORY,
				DurableSnapshot: &ate.SnapshotStorage{
					State:  ate.SnapshotStorageState_SNAPSHOT_STORAGE_STATE_COMPLETED,
					Object: &ate.ObjectSnapshot{SnapshotUri: "s3://bucket/tags/tag-uid-1/snap-1"},
				},
			},
		},
	}, nil
}
func (s *testControl) DeleteTag(_ context.Context, r *ate.DeleteTagRequest) (*ate.Tag, error) {
	s.deleteTagOptions = r.GetOptions()
	return &ate.Tag{}, nil
}
func (s *testControl) ResumeActor(ctx context.Context, r *ate.ResumeActorRequest) (*ate.ResumeActorResponse, error) {
	if s.resumeEntered != nil {
		select {
		case s.resumeEntered <- struct{}{}:
		default:
		}
	}
	if s.blockResume != nil {
		select {
		case <-s.blockResume:
		case <-ctx.Done():
			return nil, status.FromContextError(ctx.Err()).Err()
		}
	}
	return &ate.ResumeActorResponse{Actor: &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.GetActor().GetName(), Atespace: r.GetActor().GetAtespace()}}}, nil
}

func testCertificate(t *testing.T, name string) (tls.Certificate, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	k, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	pair, err := tls.X509KeyPair(ca, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: k}))
	if err != nil {
		t.Fatal(err)
	}
	return pair, ca
}

func startTestControlServer(t *testing.T, ctrl *testControl) (command, []byte) {
	t.Helper()
	if ctrl == nil {
		ctrl = &testControl{}
	}
	pair, ca := testCertificate(t, "api.ate-system.svc")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair},
	})))
	ate.RegisterControlServer(server, ctrl)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	dir := t.TempDir()
	c := command{
		Endpoint:  listener.Addr().String(),
		CAFile:    filepath.Join(dir, "ca"),
		TokenFile: filepath.Join(dir, "token"),
	}
	for path, content := range map[string][]byte{
		c.CAFile: ca, c.TokenFile: []byte("rotated-api-audience-token"),
	} {
		if err := os.WriteFile(path, content, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return c, ca
}

func TestCommandContextBudgetsAndCancellation(t *testing.T) {
	for _, tc := range []struct {
		name      string
		timeoutMs int
		want      time.Duration
	}{
		{"default timeout", 0, defaultRPCTimeout},
		{"explicit timeout", 30_000, 30 * time.Second},
		{"lifecycle timeout", int(lifecycleRPCTimeout.Milliseconds()), lifecycleRPCTimeout},
		{"clamped min", 50, minRPCTimeout},
		{"clamped max", int((20 * time.Minute).Milliseconds()), lifecycleRPCTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent, stop := context.WithCancel(context.Background())
			ctx, cancel := commandContext(parent, tc.timeoutMs)
			defer cancel()
			deadline, ok := ctx.Deadline()
			if !ok {
				t.Fatal("missing bounded deadline")
			}
			if rem := time.Until(deadline); rem <= tc.want-5*time.Second || rem > tc.want {
				t.Fatalf("unexpected deadline for %s: %v want %v", tc.name, rem, tc.want)
			}
			stop()
			select {
			case <-ctx.Done():
			default:
				t.Fatal("caller cancellation lost")
			}
		})
	}
}

func TestTrustDispatchAndMethodAllowlist(t *testing.T) {
	control := &testControl{}
	c, ca := startTestControlServer(t, control)
	cache := &connCache{}
	defer cache.close()
	c.Method = "GetActor"
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)

	write := func(p string, b []byte) {
		t.Helper()
		if err := os.WriteFile(p, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	write(c.TokenFile, []byte("wrong-audience-token"))
	if _, err := callWithCache(ctx, c, cache); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("expected Unauthenticated: %v", err)
	}
	write(c.TokenFile, []byte("rotated-api-audience-token"))
	res, err := callWithCache(ctx, c, cache)
	if err != nil || res.(*ate.Actor).Metadata.Version != 7 {
		t.Fatalf("expected GetActor v7, got %v / %v", res, err)
	}

	_, wrongCA := testCertificate(t, "another.invalid")
	write(c.CAFile, wrongCA)
	short, stop := context.WithTimeout(context.Background(), 200*time.Millisecond)
	if _, err := callWithCache(short, c, cache); err == nil {
		t.Fatal("untrusted CA accepted")
	}
	stop()
	write(c.CAFile, ca)
	if _, err := callWithCache(ctx, c, cache); err != nil {
		t.Fatalf("CA restore failed: %v", err)
	}

	c.Method = "SuspendActor"
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"},"options":{"mode":"DURABILITY_MODE_SYNCHRONOUS"}}`)
	if _, err := callWithCache(ctx, c, cache); err != nil || control.suspendMode != ate.DurabilityMode_DURABILITY_MODE_SYNCHRONOUS {
		t.Fatalf("SuspendActor failed: %v", err)
	}
	c.Method = "DeleteActor"
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"},"options":{"uid":"u1","version":"7"}}`)
	if _, err := callWithCache(ctx, c, cache); err != nil || control.deleteOptions.Uid != "u1" || control.deleteOptions.Version != 7 {
		t.Fatalf("DeleteActor failed: %v", err)
	}
	c.Method = "CreateTag"
	c.Request = json.RawMessage(`{"tag":{"metadata":{"atespace":"owned","name":"warm-tpl-1"},"scope":"TAG_SCOPE_ATESPACE","sourceActor":{"atespace":"owned","name":"original"}}}`)
	tagRes, err := callWithCache(ctx, c, cache)
	if err != nil || control.createdTag.GetScope() != ate.TagScope_TAG_SCOPE_ATESPACE || control.createdTag.GetSourceActor().GetName() != "original" || tagRes.(*ate.Tag).GetStatus().GetActorTemplateUid() != "tpl-uid-1" {
		t.Fatalf("CreateTag failed: %v / %v", tagRes, err)
	}
	c.Method = "GetTag"
	c.Request = json.RawMessage(`{"tag":{"atespace":"owned","name":"warm-tpl-1"}}`)
	if res, err := callWithCache(ctx, c, cache); err != nil || res.(*ate.Tag).GetStatus().GetSnapshot().GetDurableSnapshot().GetState() != ate.SnapshotStorageState_SNAPSHOT_STORAGE_STATE_COMPLETED {
		t.Fatalf("GetTag failed: %v / %v", res, err)
	}
	c.Method = "CreateActor"
	c.Request = json.RawMessage(`{"actor":{"metadata":{"atespace":"owned","name":"forked"},"actorTemplate":{"atespace":"owned","name":"tpl-1"},"sourceTag":{"atespace":"owned","name":"warm-tpl-1"}}}`)
	if _, err := callWithCache(ctx, c, cache); err != nil || control.createdActor.GetSourceTag().GetAtespace() != "owned" || control.createdActor.GetSourceTag().GetName() != "warm-tpl-1" {
		t.Fatalf("CreateActor with sourceTag failed: %v", err)
	}
	c.Method = "DeleteTag"
	c.Request = json.RawMessage(`{"tag":{"atespace":"owned","name":"warm-tpl-1"},"options":{"uid":"tag-uid-1","version":"1"}}`)
	if _, err := callWithCache(ctx, c, cache); err != nil || control.deleteTagOptions.GetUid() != "tag-uid-1" || control.deleteTagOptions.GetVersion() != 1 {
		t.Fatalf("DeleteTag failed: %v", err)
	}
	for _, bad := range []struct{ method, req string }{
		{"CreateGlobalAccessPolicy", `{}`},
		{"RevertActor", `{}`},
		{"GetActor", `{"unknownField":true}`},
	} {
		c.Method, c.Request = bad.method, json.RawMessage(bad.req)
		if _, err := callWithCache(ctx, c, cache); status.Code(err) != codes.InvalidArgument {
			t.Fatalf("expected InvalidArgument for %s, got %v", bad.method, err)
		}
	}
}

func TestServeModeMultiplexingRotationAndCancel(t *testing.T) {
	base, ca := startTestControlServer(t, nil)
	base.Method = "GetActor"
	base.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, inR, outW)
		_ = outW.Close()
	}()

	send := func(req command) {
		t.Helper()
		b, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := inW.Write(append(b, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	reader := bufio.NewScanner(outR)
	recv := func() serveResponse {
		t.Helper()
		if !reader.Scan() {
			t.Fatalf("unexpected EOF: %v", reader.Err())
		}
		var resp serveResponse
		if err := json.Unmarshal(reader.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	r1, r2 := base, base
	r1.ID, r2.ID = "req-1", "req-2"
	send(r1)
	send(r2)
	seen := map[string]bool{}
	for range 2 {
		resp := recv()
		if resp.Error != nil || !bytes.Contains(resp.Result, []byte(`"original-uid"`)) {
			t.Fatalf("unexpected response: %+v", resp)
		}
		seen[resp.ID] = true
	}
	if !seen["req-1"] || !seen["req-2"] {
		t.Fatalf("missing multiplexed responses: %+v", seen)
	}

	if _, err := inW.Write([]byte("{not-json\n")); err != nil {
		t.Fatal(err)
	}
	if resp := recv(); resp.Error == nil || resp.Error.Code != codes.InvalidArgument.String() {
		t.Fatalf("expected InvalidArgument: %+v", resp)
	}

	if err := os.WriteFile(base.TokenFile, []byte("wrong-token"), 0600); err != nil {
		t.Fatal(err)
	}
	r3 := base
	r3.ID = "req-3"
	send(r3)
	if resp := recv(); resp.Error == nil || resp.Error.Code != codes.Unauthenticated.String() {
		t.Fatalf("expected Unauthenticated: %+v", resp)
	}
	if err := os.WriteFile(base.TokenFile, []byte("rotated-api-audience-token"), 0600); err != nil {
		t.Fatal(err)
	}

	_, wrongCA := testCertificate(t, "wrong.invalid")
	rotatedCA := append(append([]byte(nil), ca...), wrongCA...)
	if err := os.WriteFile(base.CAFile, rotatedCA, 0600); err != nil {
		t.Fatal(err)
	}
	r4 := base
	r4.ID = "req-4"
	send(r4)
	if resp := recv(); resp.ID != "req-4" || resp.Error != nil {
		t.Fatalf("expected success after CA rotation: %+v", resp)
	}

	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("serve exited with error: %v", err)
	}
}

func TestServeModePerRequestCancel(t *testing.T) {
	ctrl := &testControl{
		blockResume:   make(chan struct{}),
		resumeEntered: make(chan struct{}, 1),
	}
	base, _ := startTestControlServer(t, ctrl)
	base.Method = "ResumeActor"
	base.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, inR, outW)
		_ = outW.Close()
	}()

	writeLine := func(v any) {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := inW.Write(append(b, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	req := base
	req.ID = "req-cancel"
	writeLine(req)

	select {
	case <-ctrl.resumeEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("ResumeActor never started")
	}

	writeLine(command{ID: "req-cancel", Cancel: true})

	reader := bufio.NewScanner(outR)
	if !reader.Scan() {
		t.Fatalf("expected canceled response, got EOF: %v", reader.Err())
	}
	var resp serveResponse
	if err := json.Unmarshal(reader.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.ID != "req-cancel" || resp.Error == nil || resp.Error.Code != codes.Canceled.String() {
		t.Fatalf("expected Canceled response, got %+v", resp)
	}

	close(ctrl.blockResume)
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("serve exited with error: %v", err)
	}
}

func TestServeModeExitsPromptlyOnContextCancel(t *testing.T) {
	inR, inW := io.Pipe()
	defer func() { _ = inW.Close() }()
	var out bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- serve(ctx, inR, &out) }()
	time.Sleep(25 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve error on cancel: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("serve hung after cancel")
	}
}

func TestConnCacheReusesRotatesAndCloses(t *testing.T) {
	c1, ca1 := startTestControlServer(t, nil)
	c2, _ := startTestControlServer(t, nil)
	cache := &connCache{}
	defer cache.close()

	conn1A, err := cache.acquire(c1.Endpoint, c1.CAFile)
	if err != nil {
		t.Fatalf("acquire c1 first: %v", err)
	}
	conn1B, err := cache.acquire(c1.Endpoint, c1.CAFile)
	if err != nil {
		t.Fatalf("acquire c1 second: %v", err)
	}
	if conn1B != conn1A {
		t.Fatal("expected cached connection reuse before CA rotation")
	}

	conn2, err := cache.acquire(c2.Endpoint, c2.CAFile)
	if err != nil {
		t.Fatalf("acquire c2: %v", err)
	}
	if conn2 == conn1A {
		t.Fatal("distinct endpoints unexpectedly shared a gRPC connection")
	}

	_, extraCA := testCertificate(t, "extra.invalid")
	rotatedCA := append(append([]byte(nil), ca1...), extraCA...)
	if err := os.WriteFile(c1.CAFile, rotatedCA, 0600); err != nil {
		t.Fatal(err)
	}
	conn1Rotated, err := cache.acquire(c1.Endpoint, c1.CAFile)
	if err != nil {
		t.Fatalf("acquire c1 after rotation: %v", err)
	}
	if conn1Rotated == conn1A {
		t.Fatal("expected new connection after CA rotation")
	}
	if conn1A.GetState() != connectivity.Shutdown {
		t.Fatalf("expected replaced connection Shutdown on CA rotation, got %v", conn1A.GetState())
	}

	if err := os.WriteFile(c1.CAFile, ca1, 0600); err != nil {
		t.Fatal(err)
	}
	conn1Restored, err := cache.acquire(c1.Endpoint, c1.CAFile)
	if err != nil {
		t.Fatalf("acquire c1 restored: %v", err)
	}
	if conn1Rotated.GetState() != connectivity.Shutdown {
		t.Fatalf("expected rotated connection Shutdown immediately, got %v", conn1Rotated.GetState())
	}

	tok1, err := readToken(c1.TokenFile)
	if err != nil || tok1 != "rotated-api-audience-token" {
		t.Fatalf("first readToken: %q %v", tok1, err)
	}
	if err := os.WriteFile(c1.TokenFile, []byte("updated-token-value\n"), 0600); err != nil {
		t.Fatal(err)
	}
	tok2, err := readToken(c1.TokenFile)
	if err != nil || tok2 != "updated-token-value" {
		t.Fatalf("updated readToken: %q %v", tok2, err)
	}
	if err := os.WriteFile(c1.TokenFile, []byte("   \n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readToken(c1.TokenFile); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("expected InvalidArgument for empty token, got %v", err)
	}

	cache.close()
	for name, conn := range map[string]*grpc.ClientConn{"c1-restored": conn1Restored, "c2": conn2} {
		if conn.GetState() != connectivity.Shutdown {
			t.Fatalf("expected %s Shutdown after cache.close, got %v", name, conn.GetState())
		}
	}
}
