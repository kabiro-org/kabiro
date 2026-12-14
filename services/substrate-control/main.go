// substrate-control is a narrow gRPC stdio daemon bridging Kabiro to the
// official Substrate v1.0.1 Control API. Nothing is retried.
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

const (
	maxServeConcurrency = 64
	defaultRPCTimeout   = 180 * time.Second
	lifecycleRPCTimeout = 10 * time.Minute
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

func invalidArg(message string) error {
	return status.Error(codes.InvalidArgument, message)
}

func commandContext(parent context.Context, method string) (context.Context, context.CancelFunc) {
	if method == "SuspendActor" || method == "ResumeActor" || method == "CreateTag" {
		return context.WithTimeout(parent, lifecycleRPCTimeout)
	}
	return context.WithTimeout(parent, defaultRPCTimeout)
}

func callWithCache(ctx context.Context, c command, cache *connCache) (proto.Message, error) {
	if c.Endpoint == "" || c.ServerName != "api.ate-system.svc" || c.CAFile == "" || c.TokenFile == "" {
		return nil, invalidArg("explicit endpoint, serving name api.ate-system.svc and projected CA/token files required")
	}
	token, err := os.ReadFile(c.TokenFile)
	if err != nil {
		return nil, fmt.Errorf("read projected token: %w", err)
	}
	trimmedToken := strings.TrimSpace(string(token))
	if trimmedToken == "" {
		return nil, invalidArg("empty projected token")
	}
	conn, release, err := cache.acquire(c.Endpoint, c.ServerName, c.CAFile)
	if err != nil {
		return nil, err
	}
	defer release()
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
	case "GetAtespace":
		return invokeRPC(ctx, c.Request, client.GetAtespace)
	case "GetAtespaceAccessPolicy":
		return invokeRPC(ctx, c.Request, client.GetAtespaceAccessPolicy)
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
	case "CreateActor":
		return invokeRPC(ctx, c.Request, client.CreateActor)
	case "ResumeActor":
		return invokeRPC(ctx, c.Request, client.ResumeActor)
	case "SuspendActor":
		return invokeRPC(ctx, c.Request, client.SuspendActor)
	case "DeleteActor":
		return invokeRPC(ctx, c.Request, client.DeleteActor)
	case "GetActorEgressPolicy":
		return invokeRPC(ctx, c.Request, client.GetActorEgressPolicy)
	case "CreateActorEgressPolicy":
		return invokeRPC(ctx, c.Request, client.CreateActorEgressPolicy)
	case "CreateTag":
		return invokeRPC(ctx, c.Request, client.CreateTag)
	case "GetTag":
		return invokeRPC(ctx, c.Request, client.GetTag)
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
	cache := &connCache{}
	defer cache.close()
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
				result, err := callWithCache(reqCtx, req, cache)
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
	if err := serve(parent, os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
