package connector

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/workspacefiles"
	"golang.org/x/sys/unix"
)

// Run the in-Actor Source service as the actual development UID, not as
// Parent/root. The inherited listener is inside the Parent's 0700 directory;
// Project code cannot connect to it or read its random service-only capability.
// No Parent/Child/native control credential is inherited by this process.
type nativeSourceService struct {
	http.Handler
}

func startNativeSource(ctx context.Context, workspaceID string, generation, writerEpoch uint64, readOnly bool, directory string, failed context.CancelFunc) (*nativeSourceService, func(), error) {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return nil, nil, errors.New("native Source identity is unavailable")
	}
	access := workspacefiles.Access{WorkspaceID: workspaceID, ServiceID: "source-" + strings.ReplaceAll(workspaceID, "-", ""), Epoch: generation, Token: hex.EncodeToString(token[:]), WriterEpoch: writerEpoch, ReadOnly: readOnly}
	info, err := os.Lstat(directory)
	var owner *syscall.Stat_t
	known := false
	if err == nil {
		owner, known = info.Sys().(*syscall.Stat_t)
	}
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 || !known || int(owner.Uid) != os.Geteuid() {
		return nil, nil, errors.New("native Source private directory is unavailable")
	}
	socket := filepath.Join(directory, "source.sock")
	listener, err := listenPrivateUnix(socket)
	if err != nil {
		return nil, nil, errors.New("native Source listener is unavailable")
	}
	defer listener.Close()
	// The subprocess, not Parent, will accept. Keep the original pathname until
	// that exact process has been stopped; do not expose another listening port.
	listener.SetUnlinkOnClose(false)
	file, err := listener.File()
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	binary, err := os.Executable()
	if err != nil {
		return nil, nil, err
	}
	encoded, _ := json.Marshal(access)
	command := exec.CommandContext(ctx, binary, "native-source")
	command.Stdin = bytes.NewReader(encoded)
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin"}
	command.ExtraFiles = []*os.File{file}
	command.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}}
	if err := command.Start(); err != nil {
		return nil, nil, errors.New("native Source process could not start")
	}
	done := make(chan struct{})
	var stopping atomic.Bool
	go func() {
		_ = command.Wait()
		close(done)
		if !stopping.Load() {
			failed()
		}
	}()
	proxy, transport := nativeSourceProxy(socket, access)
	cleanup := func() {
		stopping.Store(true)
		_ = command.Process.Kill()
		<-done
		transport.CloseIdleConnections()
		// removeStaleSocket checks the exact file type/UID and refuses a live
		// replacement; never unlink an unrelated path during error cleanup.
		_ = removeStaleSocket(socket)
	}
	// Announcing the Parent Source channel admits Project entry. Confirm the
	// actual development-user file service first, not merely a forked process.
	ready, cancelReady := context.WithTimeout(ctx, 10*time.Second)
	defer cancelReady()
	client := &http.Client{Transport: transport}
	for {
		request, err := http.NewRequestWithContext(ready, http.MethodPost,
			"http://source.internal/v1/workspaces/"+workspaceID+"/stat", strings.NewReader(`{"path":""}`))
		if err != nil {
			cleanup()
			return nil, nil, err
		}
		request.Header.Set("Authorization", "Bearer "+access.Token)
		request.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
		request.Header.Set("X-Kabiro-Source-Epoch", fmt.Sprint(access.Epoch))
		response, err := client.Do(request)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
			response.Body.Close()
			if response.StatusCode == http.StatusOK {
				break
			}
			if response.StatusCode != http.StatusServiceUnavailable {
				cleanup()
				return nil, nil, errors.New("native Source readiness was denied")
			}
		}
		select {
		case <-ready.Done():
			cleanup()
			return nil, nil, errors.New("native Source file service readiness is unconfirmed")
		case <-time.After(20 * time.Millisecond):
		}
	}
	service := &nativeSourceService{Handler: proxy}
	return service, cleanup, nil
}

func nativeSourceProxy(socket string, access workspacefiles.Access) (*httputil.ReverseProxy, *http.Transport) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
		ResponseHeaderTimeout: 120 * time.Second,
	}
	proxy := &httputil.ReverseProxy{
		ErrorLog: log.New(io.Discard, "", 0),
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme, pr.Out.URL.Host = "http", "source.internal"
			pr.Out.Host = pr.In.Host
			pr.Out.Header.Set("Authorization", "Bearer "+access.Token)
			pr.Out.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
			pr.Out.Header.Set("X-Kabiro-Source-Epoch", fmt.Sprint(access.Epoch))
		},
		Transport:     transport,
		FlushInterval: -1,
		ErrorHandler: func(response http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(response, "Native Source is unavailable", http.StatusServiceUnavailable)
		},
	}
	return proxy, transport
}

// RunSubstrateSource serves exactly the native checkout through the inherited
// private listener. It never initializes/reclones Source or runs Project code.
func RunSubstrateSource(ctx context.Context) error {
	if os.Geteuid() != 1000 || os.Getegid() != 1000 {
		return errors.New("native Source requires the development identity")
	}
	if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 {
		// Go's race detector links cgo, where AllThreadsSyscall6 returns EOPNOTSUPP.
		// Shipped CGO_ENABLED=0 binaries apply PR_SET_NO_NEW_PRIVS to every thread.
		if errno != syscall.EOPNOTSUPP || unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != nil {
			return errors.New("native Source privileges could not be bounded")
		}
	}
	var access workspacefiles.Access
	decoder := json.NewDecoder(io.LimitReader(os.Stdin, 8193))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&access) != nil || decoder.Decode(new(any)) != io.EOF || access.WriterEpoch == 0 {
		return errors.New("native Source assignment is invalid")
	}
	file := os.NewFile(3, "native-source-listener")
	listener, err := net.FileListener(file)
	file.Close()
	if err != nil {
		return errors.New("native Source inherited listener is unavailable")
	}
	defer listener.Close()
	source, err := workspacefiles.Open("/var/lib/kabiro/source/project")
	if err != nil {
		return errors.New("native canonical Source is unavailable")
	}
	defer func() { _ = source.Close() }()
	service, err := workspacefiles.NewService(source, access)
	if err != nil {
		return err
	}
	defer service.Revoke()
	server := &http.Server{Handler: service, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8 << 10}
	go func() {
		<-ctx.Done()
		service.Revoke()
		_ = server.Close()
	}()
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return errors.New("native Source service stopped")
}
