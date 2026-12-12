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
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

type testControl struct {
	ate.UnimplementedControlServer
	suspendMode           ate.DurabilityMode
	deleteOptions         *ate.DeleteOptions
	deleteTemplateOptions *ate.DeleteOptions
	deleteTagOptions      *ate.DeleteOptions
	templates             chan *ate.ActorTemplate
	onGetActor            func(context.Context, *ate.GetActorRequest)
}

func TestLifecycleContextUsesNativeBudgetsAndStillHonorsCancellation(t *testing.T) {
	for _, method := range []string{"GetActor", "CreateActor", "DeleteActor", "ResumeActor", "SuspendActor", "RevertActor", "CreateTag", "GetTag", "ListTags", "DeleteTag"} {
		t.Run(method, func(t *testing.T) {
			parent, stop := context.WithCancel(context.Background())
			ctx, cancel := commandContext(parent, method)
			defer cancel()
			deadline, limited := ctx.Deadline()
			if !limited {
				t.Fatal("missing bounded deadline")
			}
			remaining := time.Until(deadline)
			lifecycle := method == "ResumeActor" || method == "SuspendActor" || method == "CreateTag" || method == "RevertActor"
			want := defaultRPCTimeout
			if lifecycle {
				want = lifecycleRPCTimeout
			}
			if remaining <= want-5*time.Second || remaining > want {
				t.Fatalf("unexpected deadline budget for %s: remaining=%v want=%v", method, remaining, want)
			}
			stop()
			select {
			case <-ctx.Done():
			default:
				t.Fatal("caller cancellation was lost")
			}
		})
	}
	shorterParent, stopShorter := context.WithDeadline(context.Background(), time.Now().Add(time.Minute))
	defer stopShorter()
	shorterCtx, cancelShorter := commandContext(shorterParent, "SuspendActor")
	defer cancelShorter()
	a, _ := shorterParent.Deadline()
	b, ok := shorterCtx.Deadline()
	if !ok || !a.Equal(b) {
		t.Fatal("shorter explicit caller deadline was changed")
	}

	longerParent, stopLonger := context.WithDeadline(context.Background(), time.Now().Add(time.Hour))
	defer stopLonger()
	longerCtx, cancelLonger := commandContext(longerParent, "SuspendActor")
	defer cancelLonger()
	c, ok := longerCtx.Deadline()
	if !ok || time.Until(c) > lifecycleRPCTimeout {
		t.Fatalf("longer caller deadline was not bounded by lifecycle timeout: remaining=%v", time.Until(c))
	}
}

func (s *testControl) GetActor(ctx context.Context, r *ate.GetActorRequest) (*ate.Actor, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if got := md.Get("authorization"); len(got) != 1 || got[0] != "Bearer rotated-api-audience-token" {
		return nil, status.Error(codes.Unauthenticated, "unaccepted projected audience/token")
	}
	if s.onGetActor != nil {
		s.onGetActor(ctx, r)
	}
	return &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.Actor.Name, Atespace: r.Actor.Atespace, Uid: "original-uid", Version: 7}}, nil
}
func (s *testControl) SuspendActor(_ context.Context, r *ate.SuspendActorRequest) (*ate.SuspendActorResponse, error) {
	s.suspendMode = r.GetOptions().GetMode()
	return &ate.SuspendActorResponse{}, nil
}
func (s *testControl) CreateActor(_ context.Context, r *ate.CreateActorRequest) (*ate.Actor, error) {
	return r.GetActor(), nil
}
func (s *testControl) ResumeActor(_ context.Context, r *ate.ResumeActorRequest) (*ate.ResumeActorResponse, error) {
	return &ate.ResumeActorResponse{Actor: &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.GetActor().GetName(), Atespace: r.GetActor().GetAtespace()}}}, nil
}
func (s *testControl) CreateActorEgressPolicy(_ context.Context, r *ate.CreateActorEgressPolicyRequest) (*ate.EgressPolicy, error) {
	return r.GetEgressPolicy(), nil
}
func (s *testControl) DeleteActor(_ context.Context, r *ate.DeleteActorRequest) (*ate.Actor, error) {
	s.deleteOptions = r.Options
	return &ate.Actor{}, nil
}
func (s *testControl) CreateAtespace(_ context.Context, r *ate.CreateAtespaceRequest) (*ate.Atespace, error) {
	return r.Atespace, nil
}
func (s *testControl) CreateAtespaceAccessPolicy(_ context.Context, r *ate.CreateAtespaceAccessPolicyRequest) (*ate.AccessPolicy, error) {
	return r.AccessPolicy, nil
}
func (s *testControl) CreateActorTemplate(_ context.Context, r *ate.CreateActorTemplateRequest) (*ate.ActorTemplate, error) {
	if s.templates != nil {
		s.templates <- r.ActorTemplate
	}
	return r.ActorTemplate, nil
}
func (s *testControl) DeleteActorTemplate(_ context.Context, r *ate.DeleteActorTemplateRequest) (*ate.ActorTemplate, error) {
	s.deleteTemplateOptions = r.Options
	return &ate.ActorTemplate{}, nil
}
func (s *testControl) RevertActor(_ context.Context, r *ate.RevertActorRequest) (*ate.RevertActorResponse, error) {
	return &ate.RevertActorResponse{Actor: &ate.Actor{Metadata: &ate.ResourceMetadata{Name: r.GetActor().GetName(), Atespace: r.GetActor().GetAtespace()}}}, nil
}
func (s *testControl) CreateTag(_ context.Context, r *ate.CreateTagRequest) (*ate.Tag, error) {
	return r.GetTag(), nil
}
func (s *testControl) GetTag(_ context.Context, r *ate.GetTagRequest) (*ate.Tag, error) {
	return &ate.Tag{Metadata: &ate.ResourceMetadata{Name: r.GetTag().GetName(), Atespace: r.GetTag().GetAtespace(), Uid: "tag-uid", Version: 3}}, nil
}
func (s *testControl) ListTags(_ context.Context, r *ate.ListTagsRequest) (*ate.ListTagsResponse, error) {
	return &ate.ListTagsResponse{Tags: []*ate.Tag{{Metadata: &ate.ResourceMetadata{Name: "base-0123456789abcdef", Atespace: r.GetAtespace()}}}}, nil
}
func (s *testControl) DeleteTag(_ context.Context, r *ate.DeleteTagRequest) (*ate.Tag, error) {
	s.deleteTagOptions = r.Options
	return &ate.Tag{Metadata: &ate.ResourceMetadata{Name: r.GetTag().GetName(), Atespace: r.GetTag().GetAtespace()}}, nil
}

func TestKabiroNativeTemplateSnapshotPolicy(t *testing.T) {
	pair, ca := testCertificate(t, "api.ate-system.svc")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair},
	})))
	control := &testControl{templates: make(chan *ate.ActorTemplate, 1)}
	ate.RegisterControlServer(server, control)
	go func() { _ = server.Serve(listener) }()
	defer server.Stop()
	directory := t.TempDir()
	c := command{
		Endpoint: listener.Addr().String(), ServerName: "api.ate-system.svc",
		CAFile: filepath.Join(directory, "ca"), TokenFile: filepath.Join(directory, "token"),
		Method: "CreateActorTemplate",
	}
	for path, content := range map[string][]byte{
		c.CAFile: ca, c.TokenFile: []byte("rotated-api-audience-token"),
	} {
		if err := os.WriteFile(path, content, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, test := range []struct {
		name   string
		change func(*ate.ActorTemplate)
		accept bool
	}{
		{"MEMORY preference", func(*ate.ActorTemplate) {}, true},
		{"ROOTFS cold fallback", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.PreferredFidelity = ate.SnapshotFidelity_SNAPSHOT_FIDELITY_ROOTFS
		}, true},
		{"owned Browser template", func(template *ate.ActorTemplate) {
			template.Metadata.Name = "browser-0123456789abcdef0123456789abcdef"
			template.SnapshotConfig.PreferredFidelity = ate.SnapshotFidelity_SNAPSHOT_FIDELITY_ROOTFS
		}, true},
		{"project tpl template", func(template *ate.ActorTemplate) {
			template.Metadata.Atespace = "proj-01234567-89ab-4cde-8f01-23456789abcd"
			template.Metadata.Name = "tpl-0123456789abcdef"
		}, true},
		{"project base template", func(template *ate.ActorTemplate) {
			template.Metadata.Atespace = "proj-0123456789abcdef0123456789abcdef"
			template.Metadata.Name = "base-0123456789abcdef0123456789abcdef"
		}, true},
		{"VOLUMES loses rootfs", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.PreferredFidelity = ate.SnapshotFidelity_SNAPSHOT_FIDELITY_VOLUMES
		}, false},
		{"unspecified fidelity", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.PreferredFidelity = ate.SnapshotFidelity_SNAPSHOT_FIDELITY_UNSPECIFIED
		}, false},
		{"unknown fidelity", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.PreferredFidelity = ate.SnapshotFidelity(99)
		}, false},
		{"missing snapshot configuration", func(template *ate.ActorTemplate) {
			template.SnapshotConfig = nil
		}, false},
		{"golden snapshots enabled", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.GoldenSnapshotConfig.Mode = ate.GoldenSnapshotMode_GOLDEN_SNAPSHOT_MODE_ENABLED
		}, true},
		{"golden snapshots default", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.GoldenSnapshotConfig = nil
		}, false},
		{"golden mode unspecified", func(template *ate.ActorTemplate) {
			template.SnapshotConfig.GoldenSnapshotConfig.Mode = ate.GoldenSnapshotMode_GOLDEN_SNAPSHOT_MODE_UNSPECIFIED
		}, false},
		{"invalid atespace", func(template *ate.ActorTemplate) {
			template.Metadata.Atespace = "INVALID_ATESPACE"
		}, false},
		{"foreign template", func(template *ate.ActorTemplate) {
			template.Metadata.Name = "unowned"
		}, false},
		{"missing identity", func(template *ate.ActorTemplate) {
			template.Metadata = nil
		}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			template := &ate.ActorTemplate{}
			if err := protojson.Unmarshal([]byte(`{
				"metadata":{"name":"runtime","atespace":"fa-0123456789abcdef0123456789abcdef"},
				"snapshotConfig":{"preferredFidelity":"SNAPSHOT_FIDELITY_MEMORY",
					"goldenSnapshotConfig":{"mode":"GOLDEN_SNAPSHOT_MODE_DISABLED"}},
				"containers":[{"name":"work","image":"registry.test/work@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					"command":["node","server.mjs"],"volumeMounts":[{"name":"source","mountPath":"/workspace"}]}],
				"volumes":[{"name":"source","durableDir":{}}]
			}`), template); err != nil {
				t.Fatal(err)
			}
			test.change(template)
			request, err := protojson.Marshal(&ate.CreateActorTemplateRequest{ActorTemplate: template})
			if err != nil {
				t.Fatal(err)
			}
			c.Request = request
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			result, err := call(ctx, c)
			if !test.accept {
				if err == nil || len(control.templates) != 0 {
					t.Fatalf("unsafe template reached native API: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			select {
			case observed := <-control.templates:
				if !proto.Equal(observed, template) || !proto.Equal(result, template) {
					t.Fatal("bridge changed native template or its snapshot preference")
				}
			default:
				t.Fatal("admitted template did not reach native API")
			}
		})
	}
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

func TestPublicGRPCTrustTokenRotationAndSafety(t *testing.T) {
	pair, ca := testCertificate(t, "api.ate-system.svc")
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}})))
	control := &testControl{}
	ate.RegisterControlServer(s, control)
	go func() { _ = s.Serve(l) }()
	defer s.Stop()
	dir := t.TempDir()
	c := command{Endpoint: l.Addr().String(), ServerName: "api.ate-system.svc", CAFile: filepath.Join(dir, "ca"), TokenFile: filepath.Join(dir, "token"), Method: "GetActor", Request: json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)}
	write := func(p string, b []byte) {
		t.Helper()
		if err := os.WriteFile(p, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(c.CAFile, ca)
	write(c.TokenFile, []byte("wrong-audience-token"))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := call(ctx, c); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("audience negative control: %v", err)
	}
	write(c.TokenFile, []byte("rotated-api-audience-token"))
	result, err := call(ctx, c)
	if err != nil {
		t.Fatal(err)
	}
	if result.(*ate.Actor).Metadata.Version != 7 {
		t.Fatal("generated protobuf response lost version")
	}
	_, wrongCA := testCertificate(t, "another.invalid")
	write(c.CAFile, wrongCA)
	short, stop := context.WithTimeout(context.Background(), 200*time.Millisecond)
	if _, err := call(short, c); err == nil {
		t.Fatal("untrusted CA accepted")
	}
	stop()
	write(c.CAFile, ca)
	if _, err := call(ctx, c); err != nil {
		t.Fatalf("CA file rotation: %v", err)
	}
	c.ServerName = "wrong.invalid"
	if _, err := call(ctx, c); err == nil {
		t.Fatal("unverified serving name accepted")
	}
	c.ServerName = "api.ate-system.svc"
	c.Method = "SuspendActor"
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)
	if _, err := call(ctx, c); err == nil {
		t.Fatal("asynchronous default accepted")
	}
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"},"options":{"mode":"DURABILITY_MODE_ASYNCHRONOUS"}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatal(err)
	}
	if control.suspendMode != ate.DurabilityMode_DURABILITY_MODE_ASYNCHRONOUS {
		t.Fatal("wrong async wire durability")
	}
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"},"options":{"mode":"DURABILITY_MODE_SYNCHRONOUS"}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatal(err)
	}
	if control.suspendMode != ate.DurabilityMode_DURABILITY_MODE_SYNCHRONOUS {
		t.Fatal("wrong wire durability")
	}
	c.Method = "DeleteActor"
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`)
	if _, err := call(ctx, c); err == nil {
		t.Fatal("name-only delete accepted")
	}
	c.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"original"},"options":{"uid":"original-uid","version":"7"}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatal(err)
	}
	if control.deleteOptions.Uid != "original-uid" || control.deleteOptions.Version != 7 {
		t.Fatal("delete preconditions lost")
	}
	c.Method = "DeleteActorTemplate"
	for _, request := range []string{
		`{"actorTemplate":{"atespace":"fa-0123456789abcdef0123456789abcdef","name":"browser-0123456789abcdef0123456789abcdef"}}`,
		`{"actorTemplate":{"atespace":"fa-0123456789abcdef0123456789abcdef","name":"runtime"},"options":{"uid":"original-template","version":"7"}}`,
		`{"actorTemplate":{"atespace":"INVALID_ATESPACE","name":"browser-0123456789abcdef0123456789abcdef"},"options":{"uid":"original-template","version":"7"}}`,
	} {
		c.Request = json.RawMessage(request)
		if _, err := call(ctx, c); err == nil || control.deleteTemplateOptions != nil {
			t.Fatal("unbound Browser template delete reached native API")
		}
	}
	c.Request = json.RawMessage(`{"actorTemplate":{"atespace":"fa-0123456789abcdef0123456789abcdef","name":"browser-0123456789abcdef0123456789abcdef"},"options":{"uid":"original-template","version":"7"}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatal(err)
	}
	if control.deleteTemplateOptions.Uid != "original-template" || control.deleteTemplateOptions.Version != 7 {
		t.Fatal("Browser template deletion lost UID/version preconditions")
	}
	c.Method = "CreateAtespace"
	if _, err := call(ctx, c); err == nil {
		t.Fatal("unbound provisioning accepted")
	}
	c.Request = json.RawMessage(`{"atespace":{"metadata":{"name":"fa-0123456789abcdef0123456789abcdef"}}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatalf("normal native atespace creation: %v", err)
	}
	c.Method = "CreateAtespaceAccessPolicy"
	c.Request = json.RawMessage(`{"atespace":{"name":"fa-0123456789abcdef0123456789abcdef"},"accessPolicy":{"metadata":{"name":"default"},"bindings":[{"role":"editor","members":["user:system:serviceaccount:kabiro:control"]}]}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatalf("normal native editor grant: %v", err)
	}
	c.Request = json.RawMessage(`{"atespace":{"name":"fa-0123456789abcdef0123456789abcdef"},"accessPolicy":{"metadata":{"name":"default"},"bindings":[{"role":"owner","members":["user:system:serviceaccount:kabiro:control"]}]}}`)
	if _, err := call(ctx, c); err == nil {
		t.Fatal("native provisioning escalated to owner")
	}
	c.Method = "CreateActorTemplate"
	c.Request = json.RawMessage(`{"actorTemplate":{"metadata":{"name":"runtime","atespace":"fa-0123456789abcdef0123456789abcdef"},"snapshotConfig":{"preferredFidelity":"SNAPSHOT_FIDELITY_ROOTFS","goldenSnapshotConfig":{"mode":"GOLDEN_SNAPSHOT_MODE_DISABLED"}}}}`)
	if _, err := call(ctx, c); err != nil {
		t.Fatalf("normal native template: %v", err)
	}
	c.Method = "CreateGlobalAccessPolicy"
	if _, err := call(ctx, c); err == nil {
		t.Fatal("global policy administration exposed")
	}
}

func TestServeModeMultiplexingAndRotation(t *testing.T) {
	pair, ca := testCertificate(t, "api.ate-system.svc")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	slowStarted := make(chan struct{}, 1)
	releaseSlow := make(chan struct{})
	ctrl := &testControl{
		onGetActor: func(ctx context.Context, r *ate.GetActorRequest) {
			if r.GetActor().GetName() == "slow" {
				select {
				case slowStarted <- struct{}{}:
				default:
				}
				select {
				case <-releaseSlow:
				case <-ctx.Done():
				}
			}
		},
	}
	server := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair},
	})))
	ate.RegisterControlServer(server, ctrl)
	go func() { _ = server.Serve(listener) }()
	defer server.Stop()

	dir := t.TempDir()
	caFile := filepath.Join(dir, "ca")
	tokenFile := filepath.Join(dir, "token")
	if err := os.WriteFile(caFile, ca, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tokenFile, []byte("rotated-api-audience-token"), 0600); err != nil {
		t.Fatal(err)
	}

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
			t.Fatalf("unexpected EOF reading serve response: %v", reader.Err())
		}
		var resp serveResponse
		if err := json.Unmarshal(reader.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	base := command{
		Endpoint:   listener.Addr().String(),
		ServerName: "api.ate-system.svc",
		CAFile:     caFile,
		TokenFile:  tokenFile,
		Method:     "GetActor",
		Request:    json.RawMessage(`{"actor":{"atespace":"owned","name":"original"}}`),
	}

	// Send two concurrent requests to verify multiplexing over the pooled channel.
	r1 := base
	r1.ID = "req-1"
	r2 := base
	r2.ID = "req-2"
	send(r1)
	send(r2)
	seen := map[string]bool{}
	for range 2 {
		resp := recv()
		if resp.Error != nil {
			t.Fatalf("unexpected RPC error for %s: %+v", resp.ID, resp.Error)
		}
		if !bytes.Contains(resp.Result, []byte(`"original-uid"`)) {
			t.Fatalf("missing actor uid in %s", string(resp.Result))
		}
		seen[resp.ID] = true
	}
	if !seen["req-1"] || !seen["req-2"] {
		t.Fatalf("missing multiplexed responses: %+v", seen)
	}

	// Invalid JSON must report InvalidArgument, never Unknown.
	if _, err := inW.Write([]byte("{not-json\n")); err != nil {
		t.Fatal(err)
	}
	if resp := recv(); resp.Error == nil || resp.Error.Code != codes.InvalidArgument.String() {
		t.Fatalf("expected InvalidArgument for malformed JSON, got %+v", resp)
	}

	// Rotate token to an invalid value and verify the pooled bridge picks it up immediately.
	if err := os.WriteFile(tokenFile, []byte("wrong-token"), 0600); err != nil {
		t.Fatal(err)
	}
	r3 := base
	r3.ID = "req-3"
	send(r3)
	if resp := recv(); resp.Error == nil || resp.Error.Code != codes.Unauthenticated.String() {
		t.Fatalf("expected Unauthenticated after token rotation, got %+v", resp)
	}

	// Restore token and start an in-flight RPC on the current pooled channel.
	if err := os.WriteFile(tokenFile, []byte("rotated-api-audience-token"), 0600); err != nil {
		t.Fatal(err)
	}
	slowReq := base
	slowReq.ID = "req-slow"
	slowReq.Request = json.RawMessage(`{"actor":{"atespace":"owned","name":"slow"}}`)
	send(slowReq)
	select {
	case <-slowStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight RPC did not reach server")
	}

	// Rotate CA to an untrusted cert while req-slow is still in flight; send an RPC and assert it fails.
	_, wrongCA := testCertificate(t, "wrong.invalid")
	if err := os.WriteFile(caFile, wrongCA, 0600); err != nil {
		t.Fatal(err)
	}
	rWrongCA := base
	rWrongCA.ID = "req-wrong-ca"
	send(rWrongCA)
	if resp := recv(); resp.ID != "req-wrong-ca" || resp.Error == nil {
		t.Fatalf("expected RPC failure after rotating to untrusted CA, got %+v", resp)
	}

	// Rotate CA to a new valid bundle (different hash) and confirm re-dial succeeds
	// without dropping the in-flight req-slow RPC on the retired connection.
	rotatedCA := append(append([]byte(nil), ca...), wrongCA...)
	if err := os.WriteFile(caFile, rotatedCA, 0600); err != nil {
		t.Fatal(err)
	}
	rRotated := base
	rRotated.ID = "req-rotated"
	send(rRotated)
	if resp := recv(); resp.ID != "req-rotated" || resp.Error != nil {
		t.Fatalf("expected success after rotating to new valid CA, got %+v", resp)
	}

	// Release req-slow and verify it completes cleanly on the retired connection.
	close(releaseSlow)
	if resp := recv(); resp.ID != "req-slow" || resp.Error != nil {
		t.Fatalf("in-flight RPC was dropped by CA rotation: %+v", resp)
	}

	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("serve exited with error: %v", err)
	}
}

func TestServeModeExitsPromptlyOnContextCancel(t *testing.T) {
	inR, inW := io.Pipe()
	defer inW.Close()
	var out bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, inR, &out)
	}()
	// Give scanner goroutine a moment to block in Read() on inR.
	time.Sleep(25 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve returned error on clean cancel: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("serve hung in scanner.Scan() after context cancellation")
	}
}

func TestActorValidationAndConnPoolEviction(t *testing.T) {
	pair, ca := testCertificate(t, "api.ate-system.svc")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair},
	})))
	ate.RegisterControlServer(server, &testControl{})
	go func() { _ = server.Serve(listener) }()
	defer server.Stop()

	dir := t.TempDir()
	caFile := filepath.Join(dir, "ca")
	tokenFile := filepath.Join(dir, "token")
	if err := os.WriteFile(caFile, ca, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tokenFile, []byte("rotated-api-audience-token"), 0600); err != nil {
		t.Fatal(err)
	}

	base := command{
		Endpoint:   listener.Addr().String(),
		ServerName: "api.ate-system.svc",
		CAFile:     caFile,
		TokenFile:  tokenFile,
	}
	invalidCases := []struct {
		name    string
		method  string
		request string
	}{
		{"CreateActor invalid atespace", "CreateActor", `{"actor":{"metadata":{"atespace":"BAD_NS","name":"actor-1"}}}`},
		{"CreateActor invalid name", "CreateActor", `{"actor":{"metadata":{"atespace":"owned","name":"BAD_ACTOR"}}}`},
		{"CreateActor invalid sourceTag atespace", "CreateActor", `{"actor":{"metadata":{"atespace":"proj-0123456789abcdef","name":"actor-1"},"sourceTag":{"atespace":"BAD_NS","name":"base-0123456789abcdef"}}}`},
		{"CreateActor invalid sourceTag name", "CreateActor", `{"actor":{"metadata":{"atespace":"proj-0123456789abcdef","name":"actor-1"},"sourceTag":{"atespace":"proj-0123456789abcdef","name":"BAD_TAG"}}}`},
		{"CreateActor missing sourceTag name", "CreateActor", `{"actor":{"metadata":{"atespace":"proj-0123456789abcdef","name":"actor-1"},"sourceTag":{"atespace":"proj-0123456789abcdef"}}}`},
		{"DeleteActor invalid atespace", "DeleteActor", `{"actor":{"atespace":"BAD_NS","name":"actor-1"},"options":{"uid":"u1","version":"1"}}`},
		{"SuspendActor invalid name", "SuspendActor", `{"actor":{"atespace":"owned","name":"BAD_ACTOR"},"options":{"mode":"DURABILITY_MODE_SYNCHRONOUS"}}`},
		{"ResumeActor invalid atespace", "ResumeActor", `{"actor":{"atespace":"BAD_NS","name":"actor-1"}}`},
		{"RevertActor invalid atespace", "RevertActor", `{"actor":{"atespace":"BAD_NS","name":"original"}}`},
		{"RevertActor invalid name", "RevertActor", `{"actor":{"atespace":"owned","name":"BAD_ACTOR"}}`},
		{"CreateTag missing scope", "CreateTag", `{"tag":{"metadata":{"atespace":"proj-0123456789abcdef","name":"base-0123456789abcdef"},"sourceActor":{"atespace":"proj-0123456789abcdef","name":"seed-1"}}}`},
		{"CreateTag mismatched sourceActor atespace", "CreateTag", `{"tag":{"metadata":{"atespace":"proj-0123456789abcdef","name":"base-0123456789abcdef"},"scope":"TAG_SCOPE_ATESPACE","sourceActor":{"atespace":"other","name":"seed-1"}}}`},
		{"CreateTag invalid name", "CreateTag", `{"tag":{"metadata":{"atespace":"proj-0123456789abcdef","name":"BAD_TAG"},"scope":"TAG_SCOPE_ATESPACE","sourceActor":{"atespace":"proj-0123456789abcdef","name":"seed-1"}}}`},
		{"GetTag invalid atespace", "GetTag", `{"tag":{"atespace":"BAD_NS","name":"base-0123456789abcdef"}}`},
		{"GetTag missing name", "GetTag", `{"tag":{"atespace":"proj-0123456789abcdef"}}`},
		{"ListTags empty atespace", "ListTags", `{}`},
		{"ListTags invalid atespace", "ListTags", `{"atespace":"BAD_NS"}`},
		{"DeleteTag missing preconditions", "DeleteTag", `{"tag":{"atespace":"proj-0123456789abcdef","name":"base-0123456789abcdef"}}`},
		{"DeleteTag invalid tag name", "DeleteTag", `{"tag":{"atespace":"proj-0123456789abcdef","name":"BAD_TAG"},"options":{"uid":"tag-uid","version":"3"}}`},
		{"unsupported UpdateActor", "UpdateActor", `{"actor":{"metadata":{"atespace":"owned","name":"original"}}}`},
		{"CreateActorEgressPolicy mismatched atespace", "CreateActorEgressPolicy", `{"actor":{"atespace":"owned","name":"actor-1"},"egressPolicy":{"metadata":{"atespace":"other","name":"default"}}}`},
		{"CreateActorEgressPolicy non-default name", "CreateActorEgressPolicy", `{"actor":{"atespace":"owned","name":"actor-1"},"egressPolicy":{"metadata":{"atespace":"owned","name":"custom"}}}`},
		{"malformed protojson", "GetActor", `{"unknownField":true}`},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			c := base
			c.Method = tc.method
			c.Request = json.RawMessage(tc.request)
			_, err := call(t.Context(), c)
			if err == nil || status.Code(err) != codes.InvalidArgument {
				t.Fatalf("expected InvalidArgument for %s, got %v (code=%s)", tc.name, err, status.Code(err))
			}
		})
	}

	// Valid requests for the validated actor, template, and tag methods succeed.
	validCases := []struct {
		method  string
		request string
	}{
		{"CreateActor", `{"actor":{"metadata":{"atespace":"owned","name":"actor-1"}}}`},
		{"CreateActor", `{"actor":{"metadata":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"actor-1"},"sourceTag":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"base-0123456789abcdef"}}}`},
		{"ResumeActor", `{"actor":{"atespace":"owned","name":"actor-1"}}`},
		{"RevertActor", `{"actor":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"actor-1"}}`},
		{"CreateActorEgressPolicy", `{"actor":{"atespace":"owned","name":"actor-1"},"egressPolicy":{"metadata":{"atespace":"owned","name":"default"}}}`},
		{"DeleteActorTemplate", `{"actorTemplate":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"tpl-0123456789abcdef"},"options":{"uid":"tpl-uid","version":"2"}}`},
		{"DeleteActorTemplate", `{"actorTemplate":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"base-0123456789abcdef"},"options":{"uid":"base-uid","version":"2"}}`},
		{"CreateTag", `{"tag":{"metadata":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"base-0123456789abcdef"},"scope":"TAG_SCOPE_ATESPACE","sourceActor":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"seed-1"}}}`},
		{"CreateTag", `{"tag":{"metadata":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"tpl-0123456789abcdef"},"scope":"TAG_SCOPE_PUBLISHED","sourceActor":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"seed-1"}}}`},
		{"GetTag", `{"tag":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"base-0123456789abcdef"}}`},
		{"ListTags", `{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd"}`},
		{"DeleteTag", `{"tag":{"atespace":"proj-01234567-89ab-4cde-8f01-23456789abcd","name":"base-0123456789abcdef"},"options":{"uid":"tag-uid","version":"3"}}`},
	}
	for _, tc := range validCases {
		c := base
		c.Method = tc.method
		c.Request = json.RawMessage(tc.request)
		if _, err := call(t.Context(), c); err != nil {
			t.Fatalf("valid %s rejected: %v", tc.method, err)
		}
	}

	// Verify connPool bounds its size and evicts idle entries cleanly.
	pool := &connPool{conns: make(map[string]*pooledConn), maxSize: 2}
	defer pool.closeAll()
	e1, err := pool.acquire("127.0.0.1:1", "api.ate-system.svc", "ca-1", ca)
	if err != nil {
		t.Fatal(err)
	}
	pool.release(e1)
	e2, err := pool.acquire("127.0.0.1:2", "api.ate-system.svc", "ca-2", ca)
	if err != nil {
		t.Fatal(err)
	}
	// Keep e2 active while acquiring e3; e1 (idle) must be evicted, e2 retained.
	e3, err := pool.acquire("127.0.0.1:3", "api.ate-system.svc", "ca-3", ca)
	if err != nil {
		t.Fatal(err)
	}
	pool.mu.Lock()
	poolLen := len(pool.conns)
	e1Evicted := e1.evicted
	e2Evicted := e2.evicted
	pool.mu.Unlock()
	if poolLen != 2 || !e1Evicted || e2Evicted {
		t.Fatalf("unexpected eviction state: len=%d e1Evicted=%v e2Evicted=%v", poolLen, e1Evicted, e2Evicted)
	}
	pool.release(e2)
	pool.release(e3)
}
