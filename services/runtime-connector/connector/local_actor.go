package connector

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"time"

	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

// LocalActorConfig configures a host-local work Actor backed by the real runtime connector.
type LocalActorConfig struct {
	ControlURL   string `json:"controlUrl"`
	ProjectID    string `json:"projectId"`
	EntryToken   string `json:"entryToken"`
	ActorUID     string `json:"actorUid"`
	WorkspaceDir string `json:"workspaceDir"`
	ListenAddr   string `json:"listenAddr,omitempty"`
}

// RunLocalActor bootstraps a host-local work Actor from Kabiro and runs the real connector loop.
func RunLocalActor(ctx context.Context, cfg LocalActorConfig) error {
	if cfg.ControlURL == "" || cfg.ProjectID == "" || cfg.EntryToken == "" || cfg.ActorUID == "" || !filepath.IsAbs(cfg.WorkspaceDir) {
		return errors.New("local actor config is invalid")
	}
	entry := nativeProject{
		Version:         2,
		ProjectID:       cfg.ProjectID,
		Container:       "work",
		ControlURL:      cfg.ControlURL,
		EntryToken:      cfg.EntryToken,
		WorkspaceFolder: cfg.WorkspaceDir,
	}
	client := &http.Client{
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	reqCtx, cancelReq := context.WithTimeout(ctx, 30*time.Second)
	resp, err := fetchRuntimeBootstrap(reqCtx, entry, cfg.ActorUID, client)
	cancelReq()
	if err != nil {
		return err
	}
	sourceInit, err := protocol.DecodeStrictJSON[workspacefiles.Initialization](bytes.NewReader(resp.Source))
	if err != nil {
		return errors.New("local actor source initialization is invalid")
	}
	src, err := workspacefiles.Open(cfg.WorkspaceDir)
	if err != nil {
		return err
	}
	defer func() { _ = src.Close() }()
	svc, err := workspacefiles.NewService(src, sourceInit.WorkspaceID)
	if err != nil {
		return err
	}
	defer svc.Revoke()

	resp.Assignment.ControlURL = cfg.ControlURL
	resp.Assignment.WorkspaceFolder = cfg.WorkspaceDir
	resp.Assignment.Interactive = true
	resp.Assignment.Processes = nil
	resp.Assignment.Channels = nil
	resp.Assignment.SetNativeActorUID(cfg.ActorUID)
	resp.Assignment.SetNativeSource(companionSourceHandler(src, svc, sourceInit.WorkspaceID))
	addr := cfg.ListenAddr
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		return err
	}
	defer listener.Close()
	return runConnector(ctx, resp.Assignment, resp.Token, listener, nil, nil)
}
