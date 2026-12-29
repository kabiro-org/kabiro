package main

import (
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
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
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
	blockResume   chan struct{}
	resumeEntered chan struct{}
}

func (s *testControl) GetActor(ctx context.Context, r *ate.GetActorRequest) (*ate.Actor, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if got := md.Get("authorization"); len(got) != 1 || got[0] != "Bearer rotated-api-audience-token" {
		return nil, status.Error(codes.Unauthenticated, "unaccepted projected audience/token")
	}
	return &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.Actor.Name, Atespace: r.Actor.Atespace, Uid: "original-uid", Version: 7}}, nil
}
func (s *testControl) ListActors(_ context.Context, r *ate.ListActorsRequest) (*ate.ListActorsResponse, error) {
	return &ate.ListActorsResponse{Actors: []*ate.Actor{{Metadata: &ate.ResourceMetadata{Name: "original", Atespace: r.Atespace, Uid: "original-uid"}}}, NextPageToken: r.GetOptions().GetPageToken()}, nil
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

func unixHTTPClient(sock string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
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

	c.Method = "ListActors"
	c.Request = json.RawMessage(`{"atespace":"owned","options":{"pageSize":1000,"pageToken":"next"}}`)
	listed, err := callWithCache(ctx, c, cache)
	if err != nil {
		t.Fatalf("ListActors failed: %v", err)
	}
	page := listed.(*ate.ListActorsResponse)
	if len(page.Actors) != 1 || page.Actors[0].Metadata.Atespace != "owned" || page.NextPageToken != "next" {
		t.Fatalf("ListActors scope/pagination lost: %v", page)
	}
	c.Method = "GetActor"
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)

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

func TestServeUnixMultiplexingRotationAndCancel(t *testing.T) {
	ctrl := &testControl{blockResume: make(chan struct{}), resumeEntered: make(chan struct{}, 1)}
	base, ca := startTestControlServer(t, ctrl)
	base.Method = "GetActor"
	base.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)

	sock := filepath.Join(os.TempDir(), "ksc-test-"+time.Now().Format("150405.000000")+".sock")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	ready := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		done <- serveUnix(ctx, sock, readyWriter(func() { ready <- struct{}{} }))
	}()
	<-ready

	client := unixHTTPClient(sock)
	post := func(reqCtx context.Context, body []byte) (serveResponse, error) {
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, "http://localhost/rpc", bytes.NewReader(body))
		if err != nil {
			return serveResponse{}, err
		}
		res, err := client.Do(req)
		if err != nil {
			return serveResponse{}, err
		}
		defer res.Body.Close()
		var out serveResponse
		err = json.NewDecoder(res.Body).Decode(&out)
		return out, err
	}

	raw, _ := json.Marshal(base)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			resp, err := post(ctx, raw)
			if err != nil || resp.Error != nil || !bytes.Contains(resp.Result, []byte(`"original-uid"`)) {
				t.Errorf("unexpected response: %+v err=%v", resp, err)
			}
		})
	}
	wg.Wait()

	if resp, err := post(ctx, []byte("{not-json")); err != nil || resp.Error == nil || resp.Error.Code != codes.InvalidArgument.String() {
		t.Fatalf("expected InvalidArgument: %+v %v", resp, err)
	}

	if err := os.WriteFile(base.TokenFile, []byte("wrong-token"), 0600); err != nil {
		t.Fatal(err)
	}
	if resp, err := post(ctx, raw); err != nil || resp.Error == nil || resp.Error.Code != codes.Unauthenticated.String() {
		t.Fatalf("expected Unauthenticated: %+v %v", resp, err)
	}
	if err := os.WriteFile(base.TokenFile, []byte("rotated-api-audience-token"), 0600); err != nil {
		t.Fatal(err)
	}

	_, wrongCA := testCertificate(t, "wrong.invalid")
	if err := os.WriteFile(base.CAFile, append(append([]byte(nil), ca...), wrongCA...), 0600); err != nil {
		t.Fatal(err)
	}
	if resp, err := post(ctx, raw); err != nil || resp.Error != nil {
		t.Fatalf("expected success after CA rotation: %+v %v", resp, err)
	}

	// Per-request HTTP cancel propagates to gRPC context.
	resumeCmd := base
	resumeCmd.Method = "ResumeActor"
	resumeRaw, _ := json.Marshal(resumeCmd)
	reqCtx, cancelReq := context.WithCancel(ctx)
	cancelDone := make(chan error, 1)
	go func() {
		_, err := post(reqCtx, resumeRaw)
		cancelDone <- err
	}()
	<-ctrl.resumeEntered
	cancelReq()
	if err := <-cancelDone; err == nil {
		t.Fatal("expected cancelled HTTP request to fail")
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("serveUnix exited with error: %v", err)
	}
}

type readyWriter func()

func (f readyWriter) Write(p []byte) (int, error) {
	f()
	return len(p), nil
}

func TestConnCacheReusesAndRotatesOnCAHashChange(t *testing.T) {
	base, ca := startTestControlServer(t, nil)
	cache := &connCache{}
	defer cache.close()
	c1, err := cache.acquire(base.Endpoint, base.CAFile)
	if err != nil {
		t.Fatal(err)
	}
	c2, err := cache.acquire(base.Endpoint, base.CAFile)
	if err != nil || c1 != c2 {
		t.Fatalf("expected cached connection reuse, got %p vs %p (%v)", c1, c2, err)
	}
	_, extra := testCertificate(t, "extra.invalid")
	if err := os.WriteFile(base.CAFile, append(append([]byte(nil), ca...), extra...), 0600); err != nil {
		t.Fatal(err)
	}
	c3, err := cache.acquire(base.Endpoint, base.CAFile)
	if err != nil || c3 == c1 {
		t.Fatalf("expected rotated connection, got same=%v err=%v", c3 == c1, err)
	}
	if c1.GetState() != connectivity.Shutdown {
		t.Fatalf("expected replaced connection to be shut down, got %v", c1.GetState())
	}
}
