package connector

import (
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"sync"
	"time"

	"kabiro.dev/services/runtime-connector/workspacefiles"
)

// LocalActorConfig configures a host-local work Actor backed by the real runtime connector.
type LocalActorConfig struct {
	WorkspaceDir string `json:"workspaceDir"`
	ListenAddr   string `json:"listenAddr,omitempty"`
}

// RunLocalActor serves a host-local work Actor awaiting push assignment over POST /assign.
func RunLocalActor(ctx context.Context, cfg LocalActorConfig) error {
	if !filepath.IsAbs(cfg.WorkspaceDir) {
		return errors.New("local actor config is invalid")
	}
	src, err := workspacefiles.Open(cfg.WorkspaceDir)
	if err != nil {
		return err
	}
	defer func() { _ = src.Close() }()

	addr := cfg.ListenAddr
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		return err
	}
	defer listener.Close()

	doneCh := make(chan error, 1)
	var (
		cleanupMu sync.Mutex
		activeSrv *actorServer
		activeSvc *workspacefiles.Service
	)
	handler := &assignableHandler{
		onAssign: func(payload runtimeAssignPayload) (http.Handler, error) {
			svc, sErr := workspacefiles.NewService(src, payload.Assignment.RuntimeAttemptID)
			if sErr != nil {
				return nil, sErr
			}
			payload.Assignment.WorkspaceFolder = cfg.WorkspaceDir
			payload.Assignment.Interactive = true
			payload.Assignment.Processes = nil
			payload.Assignment.Channels = nil
			srv := newActorServer(ctx, payload.Assignment, payload.Token)
			srv.setNativeSource(svc)
			cleanupMu.Lock()
			activeSvc = svc
			activeSrv = srv
			cleanupMu.Unlock()
			go func() {
				doneCh <- runAssignedConnector(ctx, srv, nil)
			}()
			return srv, nil
		},
	}

	httpSrv := &http.Server{Handler: handler, ReadHeaderTimeout: actorReadHeaderTimeout, IdleTimeout: 60 * time.Second, MaxHeaderBytes: actorMaxHeaderBytes}
	serveErrCh := make(chan error, 1)
	go func() { serveErrCh <- httpSrv.Serve(listener) }()
	defer func() {
		_ = httpSrv.Close()
		cleanupMu.Lock()
		srv, svc := activeSrv, activeSvc
		cleanupMu.Unlock()
		if srv != nil {
			srv.close()
		}
		if svc != nil {
			svc.Revoke()
		}
	}()

	select {
	case <-ctx.Done():
		return nil
	case err := <-doneCh:
		return err
	case err := <-serveErrCh:
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
}
