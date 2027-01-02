// substrate-control is a narrow gRPC Unix-socket HTTP daemon bridging Kabiro
// to the official Substrate v1.0.1 Control API. Nothing is retried.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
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

const (
	substrateServerName = "api.ate-system.svc"
	maxServeConcurrency = 64
	maxRequestBytes     = 2 << 20
	minRPCTimeout       = time.Second
	defaultRPCTimeout   = 180 * time.Second
	lifecycleRPCTimeout = 10 * time.Minute
)

var grpcKeepalive = grpc.WithKeepaliveParams(keepalive.ClientParameters{
	Time:                5 * time.Minute,
	Timeout:             20 * time.Second,
	PermitWithoutStream: false,
})

type command struct {
	TimeoutMs int             `json:"timeoutMs,omitempty"`
	Endpoint  string          `json:"endpoint"`
	CAFile    string          `json:"caFile"`
	TokenFile string          `json:"tokenFile"`
	Method    string          `json:"method"`
	Request   json.RawMessage `json:"request"`
}

type serveResponse struct {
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

func commandContext(parent context.Context, timeoutMs int) (context.Context, context.CancelFunc) {
	budget := defaultRPCTimeout
	if timeoutMs > 0 {
		budget = min(max(time.Duration(timeoutMs)*time.Millisecond, minRPCTimeout), lifecycleRPCTimeout)
	}
	return context.WithTimeout(parent, budget)
}

func callWithCache(ctx context.Context, c command, cache *connCache) (proto.Message, error) {
	if c.Endpoint == "" || c.CAFile == "" || c.TokenFile == "" {
		return nil, invalidArg("explicit endpoint and projected CA/token files required")
	}
	trimmedToken, err := cache.readToken(c.TokenFile)
	if err != nil {
		return nil, err
	}
	conn, err := cache.acquire(c.Endpoint, c.CAFile)
	if err != nil {
		return nil, err
	}
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+trimmedToken)
	return dispatchRPC(ctx, ate.NewControlClient(conn), c)
}

func invokeRPC[Req any, PReq interface {
	*Req
	proto.Message
}, Resp proto.Message](
	ctx context.Context,
	raw json.RawMessage,
	fn func(context.Context, PReq, ...grpc.CallOption) (Resp, error),
) (proto.Message, error) {
	req := PReq(new(Req))
	if err := protojson.Unmarshal(raw, req); err != nil {
		return nil, invalidArg(err.Error())
	}
	return fn(ctx, req)
}

func dispatchRPC(ctx context.Context, client ate.ControlClient, c command) (proto.Message, error) {
	switch c.Method {
	case "CreateAtespace":
		return invokeRPC(ctx, c.Request, client.CreateAtespace)
	case "CreateAtespaceAccessPolicy":
		return invokeRPC(ctx, c.Request, client.CreateAtespaceAccessPolicy)
	case "CreateActorTemplate":
		return invokeRPC(ctx, c.Request, client.CreateActorTemplate)
	case "GetActorTemplate":
		return invokeRPC(ctx, c.Request, client.GetActorTemplate)
	case "DeleteActorTemplate":
		return invokeRPC(ctx, c.Request, client.DeleteActorTemplate)
	case "GetActor":
		return invokeRPC(ctx, c.Request, client.GetActor)
	case "ListActors":
		return invokeRPC(ctx, c.Request, client.ListActors)
	case "CreateActor":
		return invokeRPC(ctx, c.Request, client.CreateActor)
	case "ResumeActor":
		return invokeRPC(ctx, c.Request, client.ResumeActor)
	case "SuspendActor":
		return invokeRPC(ctx, c.Request, client.SuspendActor)
	case "DeleteActor":
		return invokeRPC(ctx, c.Request, client.DeleteActor)
	case "CreateActorEgressPolicy":
		return invokeRPC(ctx, c.Request, client.CreateActorEgressPolicy)
	default:
		return nil, invalidArg("unsupported Kabiro native operation")
	}
}

func writeJSON(w http.ResponseWriter, resp serveResponse) {
	b, err := json.Marshal(resp)
	if err != nil {
		b, _ = json.Marshal(serveResponse{
			Error: &rpcError{Code: "Internal", Message: "encode native response failed"},
		})
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(b)
}

func newHandler(cache *connCache) http.Handler {
	sem := make(chan struct{}, maxServeConcurrency)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/rpc" {
			http.NotFound(w, r)
			return
		}
		var c command
		d := json.NewDecoder(io.LimitReader(r.Body, maxRequestBytes))
		d.DisallowUnknownFields()
		if err := d.Decode(&c); err != nil {
			writeJSON(w, serveResponse{Error: &rpcError{Code: codes.InvalidArgument.String(), Message: err.Error()}})
			return
		}
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		default:
			writeJSON(w, serveResponse{Error: &rpcError{Code: codes.ResourceExhausted.String(), Message: "substrate control concurrency limit reached"}})
			return
		}
		rpcCtx, cancel := commandContext(r.Context(), c.TimeoutMs)
		defer cancel()
		result, err := callWithCache(rpcCtx, c, cache)
		if err != nil {
			writeJSON(w, serveResponse{Error: &rpcError{Code: status.Code(err).String(), Message: err.Error()}})
			return
		}
		b, err := protojson.Marshal(result)
		if err != nil {
			writeJSON(w, serveResponse{Error: &rpcError{Code: "Internal", Message: "encode native response failed"}})
			return
		}
		writeJSON(w, serveResponse{Result: json.RawMessage(b)})
	})
}

func serveUnix(ctx context.Context, sockPath string, readyOut io.Writer) error {
	dir := filepath.Dir(sockPath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	fi, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if fi.Mode().Perm()&0077 != 0 {
		return errors.New("substrate control socket directory must be private (0700)")
	}
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return err
	}
	defer func() {
		_ = ln.Close()
		_ = os.Remove(sockPath)
	}()
	if err := os.Chmod(sockPath, 0600); err != nil {
		return err
	}
	cache := &connCache{}
	defer cache.close()
	srv := &http.Server{Handler: newHandler(cache), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	if readyOut != nil {
		_, _ = fmt.Fprintln(readyOut, "ready")
	}
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func main() {
	if len(os.Args) != 2 || os.Args[1] == "" {
		fmt.Fprintln(os.Stderr, "usage: kabiro-substrate-control <unix-socket-path>")
		os.Exit(1)
	}
	parent, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()
	if err := serveUnix(ctx, os.Args[1], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
