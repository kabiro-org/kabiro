// substrate-control is a narrow gRPC process boundary supporting both persistent
// --serve daemon mode and single-shot CLI mode, not a lifecycle controller.
// It uses the official v1.0.1 generated public client. Nothing is retried.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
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
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const maxServeConcurrency = 64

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

func invalidArg(message string) error {
	return status.Error(codes.InvalidArgument, message)
}

var kabiroAtespace = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
var kabiroEditor = regexp.MustCompile(`^user:system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$`)
var kabiroTemplate = regexp.MustCompile(`^(?:(?:preview-)?browser-[a-f0-9]{32}|tpl-[a-f0-9]{8,58})$`)

func validActorIdentity(atespace, name string) bool {
	return kabiroAtespace.MatchString(atespace) && kabiroAtespace.MatchString(name)
}

const (
	defaultRPCTimeout   = 180 * time.Second
	lifecycleRPCTimeout = 10 * time.Minute
)

func commandContext(parent context.Context, method string) (context.Context, context.CancelFunc) {
	// Substrate bounds checkpoint/upload and wakeup work; keep a generous client
	// ceiling so a hung gRPC stream cannot leak a serve slot or advisory lock
	// indefinitely while avoiding premature cancellation during finalization.
	if method == "SuspendActor" || method == "ResumeActor" || method == "CreateTag" {
		return context.WithTimeout(parent, lifecycleRPCTimeout)
	}
	return context.WithTimeout(parent, defaultRPCTimeout)
}

func call(ctx context.Context, c command) (proto.Message, error) {
	return callWithPool(ctx, c, nil)
}

func callWithPool(ctx context.Context, c command, pool *connPool) (proto.Message, error) {
	if c.Endpoint == "" || c.ServerName != "api.ate-system.svc" || c.CAFile == "" || c.TokenFile == "" {
		return nil, invalidArg("explicit endpoint, serving name api.ate-system.svc and projected CA/token files required")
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
		return nil, invalidArg("empty projected token")
	}
	var conn *grpc.ClientConn
	if pool != nil {
		entry, err := pool.acquire(c.Endpoint, c.ServerName, c.CAFile, ca)
		if err != nil {
			return nil, err
		}
		defer pool.release(entry)
		conn = entry.conn
	} else {
		conn, err = dialSubstrateClient(c.Endpoint, c.ServerName, ca)
		if err != nil {
			return nil, err
		}
		defer func() { _ = conn.Close() }()
	}
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+strings.TrimSpace(string(token)))
	return dispatchRPC(ctx, ate.NewControlClient(conn), c)
}

func invokeRPC[Req any, PReq interface {
	*Req
	proto.Message
}, Resp proto.Message](
	ctx context.Context,
	raw json.RawMessage,
	validate func(PReq) error,
	fn func(context.Context, PReq, ...grpc.CallOption) (Resp, error),
) (proto.Message, error) {
	req := PReq(new(Req))
	if err := protojson.Unmarshal(raw, req); err != nil {
		return nil, invalidArg(err.Error())
	}
	if validate != nil {
		if err := validate(req); err != nil {
			return nil, err
		}
	}
	return fn(ctx, req)
}

func dispatchRPC(ctx context.Context, client ate.ControlClient, c command) (proto.Message, error) {
	switch c.Method {
	case "CreateAtespace":
		return invokeRPC(ctx, c.Request, func(r *ate.CreateAtespaceRequest) error {
			if !kabiroAtespace.MatchString(r.GetAtespace().GetMetadata().GetName()) {
				return invalidArg("deterministic Kabiro atespace name required")
			}
			return nil
		}, client.CreateAtespace)
	case "GetAtespaceAccessPolicy":
		return invokeRPC(ctx, c.Request, nil, client.GetAtespaceAccessPolicy)
	case "CreateAtespaceAccessPolicy":
		return invokeRPC(ctx, c.Request, func(r *ate.CreateAtespaceAccessPolicyRequest) error {
			p := r.GetAccessPolicy()
			if !kabiroAtespace.MatchString(r.GetAtespace().GetName()) || p.GetMetadata().GetName() != "default" || p.GetMetadata().GetAtespace() != "" || len(p.GetBindings()) != 1 || p.GetBindings()[0].GetRole() != "editor" || len(p.GetBindings()[0].GetMembers()) != 1 || !kabiroEditor.MatchString(p.GetBindings()[0].GetMembers()[0]) {
				return invalidArg("one deterministic Kabiro atespace editor grant required")
			}
			return nil
		}, client.CreateAtespaceAccessPolicy)
	case "CreateActorTemplate":
		return invokeRPC(ctx, c.Request, func(r *ate.CreateActorTemplateRequest) error {
			t := r.GetActorTemplate()
			fidelity := t.GetSnapshotConfig().GetPreferredFidelity()
			goldenMode := t.GetSnapshotConfig().GetGoldenSnapshotConfig().GetMode()
			if !kabiroAtespace.MatchString(t.GetMetadata().GetAtespace()) || !kabiroTemplate.MatchString(t.GetMetadata().GetName()) || (fidelity != ate.SnapshotFidelity_SNAPSHOT_FIDELITY_MEMORY && fidelity != ate.SnapshotFidelity_SNAPSHOT_FIDELITY_ROOTFS) || (goldenMode != ate.GoldenSnapshotMode_GOLDEN_SNAPSHOT_MODE_DISABLED && goldenMode != ate.GoldenSnapshotMode_GOLDEN_SNAPSHOT_MODE_ENABLED) {
				return invalidArg("Kabiro MEMORY or ROOTFS runtime template with explicit golden snapshot mode required")
			}
			return nil
		}, client.CreateActorTemplate)
	case "GetAtespace":
		return invokeRPC(ctx, c.Request, nil, client.GetAtespace)
	case "GetActorTemplate":
		return invokeRPC(ctx, c.Request, nil, client.GetActorTemplate)
	case "DeleteActorTemplate":
		return invokeRPC(ctx, c.Request, func(r *ate.DeleteActorTemplateRequest) error {
			if !kabiroAtespace.MatchString(r.GetActorTemplate().GetAtespace()) || !kabiroTemplate.MatchString(r.GetActorTemplate().GetName()) || r.GetOptions().GetUid() == "" || r.GetOptions().GetVersion() < 1 {
				return invalidArg("owned runtime or Browser template with delete UID and version preconditions required")
			}
			return nil
		}, client.DeleteActorTemplate)
	case "GetActor":
		return invokeRPC(ctx, c.Request, nil, client.GetActor)
	case "GetActorEgressPolicy":
		return invokeRPC(ctx, c.Request, nil, client.GetActorEgressPolicy)
	case "CreateActorEgressPolicy":
		return invokeRPC(ctx, c.Request, func(r *ate.CreateActorEgressPolicyRequest) error {
			if !validActorIdentity(r.GetActor().GetAtespace(), r.GetActor().GetName()) ||
				r.GetEgressPolicy().GetMetadata().GetAtespace() != r.GetActor().GetAtespace() ||
				r.GetEgressPolicy().GetMetadata().GetName() != "default" {
				return invalidArg("deterministic Kabiro actor identity and default egress policy required")
			}
			return nil
		}, client.CreateActorEgressPolicy)
	case "CreateActor":
		return invokeRPC(ctx, c.Request, func(r *ate.CreateActorRequest) error {
			if !validActorIdentity(r.GetActor().GetMetadata().GetAtespace(), r.GetActor().GetMetadata().GetName()) {
				return invalidArg("deterministic Kabiro atespace and actor name required")
			}
			if srcTag := r.GetActor().GetSourceTag(); srcTag != nil && !validActorIdentity(srcTag.GetAtespace(), srcTag.GetName()) {
				return invalidArg("deterministic Kabiro source tag atespace and name required")
			}
			return nil
		}, client.CreateActor)
	case "ResumeActor":
		return invokeRPC(ctx, c.Request, func(r *ate.ResumeActorRequest) error {
			if !validActorIdentity(r.GetActor().GetAtespace(), r.GetActor().GetName()) {
				return invalidArg("deterministic Kabiro atespace and actor name required")
			}
			return nil
		}, client.ResumeActor)
	case "SuspendActor":
		return invokeRPC(ctx, c.Request, func(r *ate.SuspendActorRequest) error {
			if !validActorIdentity(r.GetActor().GetAtespace(), r.GetActor().GetName()) {
				return invalidArg("deterministic Kabiro atespace and actor name required")
			}
			mode := r.GetOptions().GetMode()
			if mode != ate.DurabilityMode_DURABILITY_MODE_SYNCHRONOUS && mode != ate.DurabilityMode_DURABILITY_MODE_ASYNCHRONOUS {
				return invalidArg("explicit synchronous or asynchronous durability mode required")
			}
			return nil
		}, client.SuspendActor)
	case "DeleteActor":
		return invokeRPC(ctx, c.Request, func(r *ate.DeleteActorRequest) error {
			if !validActorIdentity(r.GetActor().GetAtespace(), r.GetActor().GetName()) || r.GetOptions().GetUid() == "" || r.GetOptions().GetVersion() < 1 {
				return invalidArg("deterministic Kabiro actor identity with delete UID and version preconditions required")
			}
			return nil
		}, client.DeleteActor)
	case "CreateTag":
		return invokeRPC(ctx, c.Request, func(r *ate.CreateTagRequest) error {
			tag := r.GetTag()
			scope := tag.GetScope()
			if !validActorIdentity(tag.GetMetadata().GetAtespace(), tag.GetMetadata().GetName()) ||
				!validActorIdentity(tag.GetSourceActor().GetAtespace(), tag.GetSourceActor().GetName()) ||
				tag.GetMetadata().GetAtespace() != tag.GetSourceActor().GetAtespace() ||
				(scope != ate.TagScope_TAG_SCOPE_ATESPACE && scope != ate.TagScope_TAG_SCOPE_PUBLISHED) {
				return invalidArg("deterministic Kabiro tag identity, matching source actor, and explicit tag scope required")
			}
			return nil
		}, client.CreateTag)
	case "GetTag":
		return invokeRPC(ctx, c.Request, func(r *ate.GetTagRequest) error {
			if !validActorIdentity(r.GetTag().GetAtespace(), r.GetTag().GetName()) {
				return invalidArg("deterministic Kabiro tag atespace and name required")
			}
			return nil
		}, client.GetTag)
	default:
		return nil, invalidArg("unsupported Kabiro native operation")
	}
}

type scanLine struct {
	raw []byte
	err error
	eof bool
}

func readLines(ctx context.Context, in io.Reader) <-chan scanLine {
	lines := make(chan scanLine)
	go func() {
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 64<<10), 2<<20)
		for scanner.Scan() {
			raw := append([]byte(nil), bytes.TrimSpace(scanner.Bytes())...)
			select {
			case lines <- scanLine{raw: raw}:
			case <-ctx.Done():
				return
			}
		}
		select {
		case lines <- scanLine{err: scanner.Err(), eof: true}:
		case <-ctx.Done():
		}
	}()
	return lines
}

func serve(ctx context.Context, in io.Reader, out io.Writer) error {
	serveCtx, cancelServe := context.WithCancel(ctx)
	defer cancelServe()
	pool := newConnPool()
	defer pool.closeAll()
	var writeMu sync.Mutex
	var writeErr error
	writeResponse := func(resp serveResponse) {
		b, err := json.Marshal(resp)
		if err != nil {
			b, _ = json.Marshal(serveResponse{
				ID:    resp.ID,
				Error: &rpcError{Code: "Internal", Message: "encode native response failed"},
			})
		}
		writeMu.Lock()
		if _, err := out.Write(append(b, '\n')); err != nil && writeErr == nil {
			writeErr = err
			cancelServe()
		}
		writeMu.Unlock()
	}

	lines := readLines(serveCtx, in)
	sem := make(chan struct{}, maxServeConcurrency)
	var wg sync.WaitGroup
	var scanErr error
loop:
	for {
		select {
		case <-serveCtx.Done():
			break loop
		case item := <-lines:
			if item.eof {
				scanErr = item.err
				break loop
			}
			if len(item.raw) == 0 {
				continue
			}
			var c command
			d := json.NewDecoder(bytes.NewReader(item.raw))
			d.DisallowUnknownFields()
			if err := d.Decode(&c); err != nil {
				writeResponse(serveResponse{
					ID:    c.ID,
					Error: &rpcError{Code: codes.InvalidArgument.String(), Message: err.Error()},
				})
				continue
			}
			if c.ID == "" {
				writeResponse(serveResponse{
					Error: &rpcError{Code: codes.InvalidArgument.String(), Message: "request id is required in serve mode"},
				})
				continue
			}
			select {
			case sem <- struct{}{}:
			case <-serveCtx.Done():
				break loop
			}
			wg.Add(1)
			go func(req command) {
				defer func() { <-sem; wg.Done() }()
				reqCtx, cancel := commandContext(serveCtx, req.Method)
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
	}
	wg.Wait()
	if writeErr != nil {
		return writeErr
	}
	return scanErr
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
	if err != nil {
		err = invalidArg(err.Error())
	}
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
