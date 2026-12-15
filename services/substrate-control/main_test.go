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
	suspendMode   ate.DurabilityMode
	deleteOptions *ate.DeleteOptions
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
	return r.GetActor(), nil
}
func (s *testControl) ResumeActor(_ context.Context, r *ate.ResumeActorRequest) (*ate.ResumeActorResponse, error) {
	return &ate.ResumeActorResponse{Actor: &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.GetActor().GetName(), Atespace: r.GetActor().GetAtespace()}}}, nil
}
func (s *testControl) CreateTag(_ context.Context, r *ate.CreateTagRequest) (*ate.Tag, error) {
	return r.GetTag(), nil
}
func (s *testControl) GetTag(_ context.Context, r *ate.GetTagRequest) (*ate.Tag, error) {
	return &ate.Tag{Metadata: &ate.ResourceMetadata{Name: r.GetTag().GetName(), Atespace: r.GetTag().GetAtespace(), Uid: "tag-uid", Version: 3}}, nil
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
		Endpoint:   listener.Addr().String(),
		ServerName: "api.ate-system.svc",
		CAFile:     filepath.Join(dir, "ca"),
		TokenFile:  filepath.Join(dir, "token"),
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
		method string
		want   time.Duration
	}{
		{"GetActor", defaultRPCTimeout},
		{"CreateActor", defaultRPCTimeout},
		{"ResumeActor", lifecycleRPCTimeout},
		{"SuspendActor", lifecycleRPCTimeout},
		{"CreateTag", lifecycleRPCTimeout},
	} {
		t.Run(tc.method, func(t *testing.T) {
			parent, stop := context.WithCancel(context.Background())
			ctx, cancel := commandContext(parent, tc.method)
			defer cancel()
			deadline, ok := ctx.Deadline()
			if !ok {
				t.Fatal("missing bounded deadline")
			}
			if rem := time.Until(deadline); rem <= tc.want-5*time.Second || rem > tc.want {
				t.Fatalf("unexpected deadline for %s: %v want %v", tc.method, rem, tc.want)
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

	c.ServerName = "wrong.invalid"
	if _, err := callWithCache(ctx, c, cache); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("unverified serving name accepted: %v", err)
	}
	c.ServerName = "api.ate-system.svc"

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

func TestConnCacheRotationDefersCloseUntilReleased(t *testing.T) {
	c, ca := startTestControlServer(t, nil)
	cache := &connCache{}
	defer cache.close()

	conn1, release1, err := cache.acquire(c.Endpoint, c.ServerName, c.CAFile)
	if err != nil {
		t.Fatalf("acquire conn1: %v", err)
	}
	conn1Dup, release1Dup, err := cache.acquire(c.Endpoint, c.ServerName, c.CAFile)
	if err != nil {
		t.Fatalf("acquire conn1Dup: %v", err)
	}
	if conn1Dup != conn1 {
		t.Fatal("expected cached connection reuse before CA rotation")
	}

	_, extraCA := testCertificate(t, "extra.invalid")
	rotatedCA := append(append([]byte(nil), ca...), extraCA...)
	if err := os.WriteFile(c.CAFile, rotatedCA, 0600); err != nil {
		t.Fatal(err)
	}

	conn2, release2, err := cache.acquire(c.Endpoint, c.ServerName, c.CAFile)
	if err != nil {
		t.Fatalf("acquire conn2 after rotation: %v", err)
	}
	if conn2 == conn1 {
		t.Fatal("expected new connection after CA rotation")
	}
	if conn1.GetState() == connectivity.Shutdown {
		t.Fatal("rotated connection closed while in-flight RPCs still held refs")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer rotated-api-audience-token")
	req := c
	req.Method = "GetActor"
	req.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)
	if _, err := dispatchRPC(ctx, ate.NewControlClient(conn1), req); err != nil {
		t.Fatalf("in-flight RPC over rotated connection failed: %v", err)
	}

	release1()
	release1() // idempotent release must not double-decrement
	if conn1.GetState() == connectivity.Shutdown {
		t.Fatal("rotated connection closed before final ref was released")
	}

	release1Dup()
	if conn1.GetState() != connectivity.Shutdown {
		t.Fatalf("expected rotated connection Shutdown after final release, got %v", conn1.GetState())
	}
	if conn2.GetState() == connectivity.Shutdown {
		t.Fatal("active rotated connection was unexpectedly closed")
	}

	release2()
	cache.close()
	if conn2.GetState() != connectivity.Shutdown {
		t.Fatalf("expected active connection Shutdown after cache.close, got %v", conn2.GetState())
	}
}

func TestConnCacheCoexistsMultipleKeysAndCachesTokens(t *testing.T) {
	c1, _ := startTestControlServer(t, nil)
	c2, _ := startTestControlServer(t, nil)

	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	reads := 0
	cache := &connCache{
		now: func() time.Time { return now },
		readFile: func(path string) ([]byte, error) {
			reads++
			return os.ReadFile(path)
		},
	}
	defer cache.close()

	conn1A, rel1A, err := cache.acquire(c1.Endpoint, c1.ServerName, c1.CAFile)
	if err != nil {
		t.Fatalf("acquire c1 first: %v", err)
	}
	rel1A()

	conn2A, rel2A, err := cache.acquire(c2.Endpoint, c2.ServerName, c2.CAFile)
	if err != nil {
		t.Fatalf("acquire c2 first: %v", err)
	}
	rel2A()

	if conn1A == conn2A {
		t.Fatal("distinct endpoints unexpectedly shared a gRPC connection")
	}
	if conn1A.GetState() == connectivity.Shutdown {
		t.Fatal("acquiring second key retired the first connection")
	}

	// Alternating back and forth must reuse both cached connections without re-reading CAs.
	readsBeforeAlt := reads
	conn1B, rel1B, err := cache.acquire(c1.Endpoint, c1.ServerName, c1.CAFile)
	if err != nil {
		t.Fatalf("acquire c1 second: %v", err)
	}
	rel1B()
	conn2B, rel2B, err := cache.acquire(c2.Endpoint, c2.ServerName, c2.CAFile)
	if err != nil {
		t.Fatalf("acquire c2 second: %v", err)
	}
	rel2B()
	if conn1B != conn1A || conn2B != conn2A {
		t.Fatal("alternating endpoints did not reuse cached connections")
	}
	if reads != readsBeforeAlt {
		t.Fatalf("expected 0 CA re-reads on cache hit, got %d", reads-readsBeforeAlt)
	}

	// Token caching: repeated reads hit cache; file update invalidates immediately; TTL forces refresh.
	tokenReadsBefore := reads
	tok1, err := cache.readToken(c1.TokenFile)
	if err != nil || tok1 != "rotated-api-audience-token" {
		t.Fatalf("first readToken: %q %v", tok1, err)
	}
	tok2, err := cache.readToken(c1.TokenFile)
	if err != nil || tok2 != tok1 {
		t.Fatalf("second readToken: %q %v", tok2, err)
	}
	if reads-tokenReadsBefore != 1 {
		t.Fatalf("expected 1 disk read for repeated unchanged token, got %d", reads-tokenReadsBefore)
	}

	// Updating the token file immediately invalidates the cache.
	if err := os.WriteFile(c1.TokenFile, []byte("updated-token-value"), 0600); err != nil {
		t.Fatal(err)
	}
	tok3, err := cache.readToken(c1.TokenFile)
	if err != nil || tok3 != "updated-token-value" {
		t.Fatalf("updated readToken: %q %v", tok3, err)
	}
	if reads-tokenReadsBefore != 2 {
		t.Fatalf("expected disk read after token update, got %d total", reads-tokenReadsBefore)
	}

	// Advancing past fileCacheTTL triggers a fresh read from disk.
	now = now.Add(fileCacheTTL + time.Second)
	tok4, err := cache.readToken(c1.TokenFile)
	if err != nil || tok4 != "updated-token-value" {
		t.Fatalf("post-TTL readToken: %q %v", tok4, err)
	}
	if reads-tokenReadsBefore != 3 {
		t.Fatalf("expected disk read after TTL expiry, got %d total", reads-tokenReadsBefore)
	}

	cache.close()
	if conn1A.GetState() != connectivity.Shutdown || conn2A.GetState() != connectivity.Shutdown {
		t.Fatalf("cache.close did not shut down both connections: %v / %v", conn1A.GetState(), conn2A.GetState())
	}
}
