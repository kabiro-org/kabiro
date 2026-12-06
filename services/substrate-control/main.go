// substrate-control is a one-RPC process boundary, not a lifecycle controller.
// It uses the official v1.0.1 generated public client. Nothing is retried.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	ate "go.ate.dev/substrate/api/ateapi/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

var grpcKeepalive = grpc.WithKeepaliveParams(keepalive.ClientParameters{
	Time:                5 * time.Minute,
	Timeout:             20 * time.Second,
	PermitWithoutStream: false,
})

type command struct {
	ID         string          `json:"id,omitempty"`
	Endpoint   string          `json:"endpoint"`
	ServerName string          `json:"serverName"`
	CAFile     string          `json:"caFile"`
	TokenFile  string          `json:"tokenFile"`
	Method     string          `json:"method"`
	Request    json.RawMessage `json:"request"`
}

type serveResponse struct {
	ID     string          `json:"id"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type pooledConn struct {
	caHash [32]byte
	conn   *grpc.ClientConn
}

type connPool struct {
	mu    sync.Mutex
	conns map[string]*pooledConn
}

func newConnPool() *connPool {
	return &connPool{conns: make(map[string]*pooledConn)}
}

func (p *connPool) get(endpoint, serverName, caFile string, ca []byte) (*grpc.ClientConn, error) {
	hash := sha256.Sum256(ca)
	key := endpoint + "\x00" + serverName + "\x00" + caFile
	p.mu.Lock()
	defer p.mu.Unlock()
	if existing, ok := p.conns[key]; ok {
		if existing.caHash == hash {
			return existing.conn, nil
		}
		// CA rotated on disk: close the old channel cleanly and dial with the new trust root.
		_ = existing.conn.Close()
		delete(p.conns, key)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("invalid serving CA")
	}
	conn, err := grpc.NewClient(endpoint, grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: serverName,
	})), grpc.WithDisableRetry(), grpcKeepalive)
	if err != nil {
		return nil, err
	}
	p.conns[key] = &pooledConn{caHash: hash, conn: conn}
	return conn, nil
}

func (p *connPool) closeAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, entry := range p.conns {
		_ = entry.conn.Close()
		delete(p.conns, k)
	}
}

var kabiroAtespace = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
var kabiroEditor = regexp.MustCompile(`^user:system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$`)
var kabiroTemplate = regexp.MustCompile(`^(?:runtime|runtime-[a-f0-9]{32}|browser-[a-f0-9]{32})$`)
var kabiroDeletableTemplate = regexp.MustCompile(`^(?:runtime-[a-f0-9]{32}|browser-[a-f0-9]{32})$`)

func commandContext(parent context.Context, method string) (context.Context, context.CancelFunc) {
	// Substrate bounds checkpoint/upload and wakeup work. A separate three-minute
	// client deadline can cancel finalization after the checkpoint has committed.
	if method == "SuspendActor" || method == "ResumeActor" {
		return context.WithCancel(parent)
	}
	return context.WithTimeout(parent, 180*time.Second)
}

func call(ctx context.Context, c command) (proto.Message, error) {
	return callWithPool(ctx, c, nil)
}

func callWithPool(ctx context.Context, c command, pool *connPool) (proto.Message, error) {
	if c.Endpoint == "" || c.ServerName != "api.ate-system.svc" || c.CAFile == "" || c.TokenFile == "" {
		return nil, errors.New("explicit endpoint, serving name api.ate-system.svc and projected CA/token files required")
	}
	// Each invocation reopens the projected files (including Kubernetes symlink
	// rotation). Neither bootstrap credentials nor an insecure TLS mode exist.
	ca, err := os.ReadFile(c.CAFile)
	if err != nil {
		return nil, fmt.Errorf("read serving CA: %w", err)
	}
	token, err := os.ReadFile(c.TokenFile)
	if err != nil {
		return nil, fmt.Errorf("read projected token: %w", err)
	}
	if strings.TrimSpace(string(token)) == "" {
		return nil, errors.New("empty projected token")
	}
	var conn *grpc.ClientConn
	if pool != nil {
		conn, err = pool.get(c.Endpoint, c.ServerName, c.CAFile, ca)
		if err != nil {
			return nil, err
		}
	} else {
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(ca) {
			return nil, errors.New("invalid serving CA")
		}
		conn, err = grpc.NewClient(c.Endpoint, grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{
			MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: c.ServerName,
		})), grpc.WithDisableRetry(), grpcKeepalive)
		if err != nil {
			return nil, err
		}
		defer func() { _ = conn.Close() }()
	}
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+strings.TrimSpace(string(token)))
	client := ate.NewControlClient(conn)
	decode := func(m proto.Message) error { return protojson.Unmarshal(c.Request, m) }
	switch c.Method {
	case "CreateAtespace":
		r := &ate.CreateAtespaceRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		if !kabiroAtespace.MatchString(r.GetAtespace().GetMetadata().GetName()) {
			return nil, errors.New("deterministic Kabiro atespace name required")
		}
		return client.CreateAtespace(ctx, r)
	case "GetAtespaceAccessPolicy":
		r := &ate.GetAtespaceAccessPolicyRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.GetAtespaceAccessPolicy(ctx, r)
	case "CreateAtespaceAccessPolicy":
		r := &ate.CreateAtespaceAccessPolicyRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		p := r.GetAccessPolicy()
		if !kabiroAtespace.MatchString(r.GetAtespace().GetName()) || p.GetMetadata().GetName() != "default" || p.GetMetadata().GetAtespace() != "" || len(p.GetBindings()) != 1 || p.GetBindings()[0].GetRole() != "editor" || len(p.GetBindings()[0].GetMembers()) != 1 || !kabiroEditor.MatchString(p.GetBindings()[0].GetMembers()[0]) {
			return nil, errors.New("one deterministic Kabiro atespace editor grant required")
		}
		return client.CreateAtespaceAccessPolicy(ctx, r)
	case "CreateActorTemplate":
		r := &ate.CreateActorTemplateRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		t := r.GetActorTemplate()
		fidelity := t.GetSnapshotConfig().GetPreferredFidelity()
		goldenMode := t.GetSnapshotConfig().GetGoldenSnapshotConfig().GetMode()
		if !kabiroAtespace.MatchString(t.GetMetadata().GetAtespace()) || !kabiroTemplate.MatchString(t.GetMetadata().GetName()) || (fidelity != ate.SnapshotFidelity_SNAPSHOT_FIDELITY_MEMORY && fidelity != ate.SnapshotFidelity_SNAPSHOT_FIDELITY_ROOTFS) || (goldenMode != ate.GoldenSnapshotMode_GOLDEN_SNAPSHOT_MODE_DISABLED && goldenMode != ate.GoldenSnapshotMode_GOLDEN_SNAPSHOT_MODE_ENABLED) {
			return nil, errors.New("Kabiro MEMORY or ROOTFS runtime template with explicit golden snapshot mode required")
		}
		return client.CreateActorTemplate(ctx, r)
	case "GetAtespace":
		r := &ate.GetAtespaceRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.GetAtespace(ctx, r)
	case "GetActorTemplate":
		r := &ate.GetActorTemplateRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.GetActorTemplate(ctx, r)
	case "DeleteActorTemplate":
		r := &ate.DeleteActorTemplateRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		if !kabiroAtespace.MatchString(r.GetActorTemplate().GetAtespace()) || !kabiroDeletableTemplate.MatchString(r.GetActorTemplate().GetName()) || r.GetOptions().GetUid() == "" || r.GetOptions().GetVersion() < 1 {
			return nil, errors.New("owned runtime or Browser template with delete UID and version preconditions required")
		}
		return client.DeleteActorTemplate(ctx, r)
	case "GetActor":
		r := &ate.GetActorRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.GetActor(ctx, r)
	case "GetActorEgressPolicy":
		r := &ate.GetActorEgressPolicyRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.GetActorEgressPolicy(ctx, r)
	case "CreateActorEgressPolicy":
		r := &ate.CreateActorEgressPolicyRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.CreateActorEgressPolicy(ctx, r)
	case "CreateActor":
		r := &ate.CreateActorRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.CreateActor(ctx, r)
	case "ResumeActor":
		r := &ate.ResumeActorRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.ResumeActor(ctx, r)
	case "RevertActor":
		r := &ate.RevertActorRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		return client.RevertActor(ctx, r)
	case "SuspendActor":
		r := &ate.SuspendActorRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		mode := r.GetOptions().GetMode()
		if mode != ate.DurabilityMode_DURABILITY_MODE_SYNCHRONOUS && mode != ate.DurabilityMode_DURABILITY_MODE_ASYNCHRONOUS {
			return nil, errors.New("explicit synchronous or asynchronous durability mode required")
		}
		return client.SuspendActor(ctx, r)
	case "DeleteActor":
		r := &ate.DeleteActorRequest{}
		if err := decode(r); err != nil {
			return nil, err
		}
		if r.GetOptions().GetUid() == "" || r.GetOptions().GetVersion() < 1 {
			return nil, errors.New("delete UID and version preconditions required")
		}
		return client.DeleteActor(ctx, r)
	default:
		return nil, errors.New("unsupported Kabiro native operation")
	}
}

func serve(ctx context.Context, in io.Reader, out io.Writer) error {
	pool := newConnPool()
	defer pool.closeAll()
	var writeMu sync.Mutex
	writeResponse := func(resp serveResponse) {
		b, err := json.Marshal(resp)
		if err != nil {
			b, _ = json.Marshal(serveResponse{
				ID:    resp.ID,
				Error: &rpcError{Code: "Internal", Message: "encode native response failed"},
			})
		}
		writeMu.Lock()
		_, _ = out.Write(append(b, '\n'))
		writeMu.Unlock()
	}

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64<<10), 2<<20)
	var wg sync.WaitGroup
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		raw := append([]byte(nil), line...)
		var c command
		d := json.NewDecoder(bytes.NewReader(raw))
		d.DisallowUnknownFields()
		if err := d.Decode(&c); err != nil {
			writeResponse(serveResponse{
				ID:    c.ID,
				Error: &rpcError{Code: status.Code(err).String(), Message: err.Error()},
			})
			continue
		}
		if c.ID == "" {
			writeResponse(serveResponse{
				Error: &rpcError{Code: "InvalidArgument", Message: "request id is required in serve mode"},
			})
			continue
		}
		wg.Add(1)
		go func(req command) {
			defer wg.Done()
			reqCtx, cancel := commandContext(ctx, req.Method)
			defer cancel()
			result, err := callWithPool(reqCtx, req, pool)
			if err != nil {
				writeResponse(serveResponse{
					ID:    req.ID,
					Error: &rpcError{Code: status.Code(err).String(), Message: err.Error()},
				})
				return
			}
			b, err := protojson.Marshal(result)
			if err != nil {
				writeResponse(serveResponse{
					ID:    req.ID,
					Error: &rpcError{Code: "Internal", Message: "encode native response failed"},
				})
				return
			}
			writeResponse(serveResponse{ID: req.ID, Result: json.RawMessage(b)})
		}(c)
	}
	wg.Wait()
	return scanner.Err()
}

func main() {
	parent, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if len(os.Args) == 2 && os.Args[1] == "--serve" {
		if err := serve(parent, os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	var c command
	d := json.NewDecoder(io.LimitReader(os.Stdin, 2<<20))
	d.DisallowUnknownFields()
	err := d.Decode(&c)
	var result proto.Message
	if err == nil {
		ctx, cancel := commandContext(parent, c.Method)
		defer cancel()
		result, err = call(ctx, c)
	}
	if err != nil {
		// Errors are data; credentials and request bodies are never logged.
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"error": map[string]string{"code": status.Code(err).String(), "message": err.Error()}})
		return
	}
	b, err := protojson.Marshal(result)
	if err != nil {
		fmt.Fprintln(os.Stderr, "encode native response failed")
		os.Exit(1)
	}
	fmt.Println(string(b))
}
