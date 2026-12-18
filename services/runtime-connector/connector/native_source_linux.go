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
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

// The native controller owns this trusted development-user Source subprocess.
// Project containers and canonical checkout remain owned by Substrate.
type nativeSourceOwner struct {
	mu          sync.RWMutex
	service     *nativeSourceService
	stop        func()
	start       func(workspaceID string, epoch uint64) (*nativeSourceService, func(), error)
	workspaceID string
	ready       atomic.Bool
	epoch       atomic.Uint64
}

func (owner *nativeSourceOwner) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	owner.mu.RLock()
	service := owner.service
	ready := owner.ready.Load()
	owner.mu.RUnlock()
	if !ready || service == nil {
		http.Error(w, "Native Source is unavailable", http.StatusServiceUnavailable)
		return
	}
	service.ServeHTTP(w, r)
}

// Rebind updates the owned native Source service identity for a SourceTag fork
// (new workspaceID and epoch), restarting the development-user Source subprocess
// when backed by a live start factory.
func (owner *nativeSourceOwner) Rebind(workspaceID string, epoch uint64) error {
	if !protocol.IdentityPattern.MatchString(workspaceID) || epoch == 0 {
		return errors.New("native Source rebind identity is invalid")
	}
	owner.mu.Lock()
	defer owner.mu.Unlock()
	if owner.start != nil {
		owner.ready.Store(false)
		if owner.stop != nil {
			owner.stop()
			owner.stop = nil
		}
		owner.service = nil
		service, stop, err := owner.start(workspaceID, epoch)
		if err != nil {
			return err
		}
		owner.service = service
		owner.stop = stop
		owner.workspaceID = workspaceID
		owner.epoch.Store(epoch)
		owner.ready.Store(true)
		return nil
	}
	owner.workspaceID = workspaceID
	owner.epoch.Store(epoch)
	return nil
}

func (owner *nativeSourceOwner) close() {
	owner.mu.Lock()
	defer owner.mu.Unlock()
	owner.ready.Store(false)
	if owner.stop != nil {
		owner.stop()
		owner.stop = nil
	}
}

// Run the in-Actor Source service as the actual development UID, not as
// Parent/root. The inherited listener is inside the Parent's 0700 directory;
// Project code cannot connect to it or read its random service-only capability.
// No Parent/Child/native control credential is inherited by this process.
type nativeSourceService struct {
	http.Handler
}

func waitForNativeSourceReady(ctx context.Context, readyReader *os.File) error {
	readErr := make(chan error, 1)
	go func() {
		var buf [1]byte
		n, err := readyReader.Read(buf[:])
		if err != nil {
			readErr <- err
			return
		}
		if n != 1 || buf[0] != 1 {
			readErr <- errors.New("native Source readiness signal is invalid")
			return
		}
		readErr <- nil
	}()
	select {
	case err := <-readErr:
		if err != nil {
			return errors.New("native Source file service readiness is unconfirmed")
		}
		return nil
	case <-ctx.Done():
		_ = readyReader.Close()
		err := <-readErr
		_ = err
		return errors.New("native Source file service readiness is unconfirmed")
	}
}

func signalNativeSourceReady() error {
	var state unix.Stat_t
	if unix.Fstat(4, &state) != nil || state.Mode&unix.S_IFMT != unix.S_IFIFO {
		return nil
	}
	readyPipe := os.NewFile(4, "native-source-ready")
	if readyPipe == nil {
		return nil
	}
	defer readyPipe.Close()
	if _, err := readyPipe.Write([]byte{1}); err != nil {
		return errors.New("native Source readiness signal failed")
	}
	return nil
}

func startNativeSource(ctx context.Context, workspaceID string, generation uint64, directory string, failed context.CancelFunc) (*nativeSourceService, func(), error) {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return nil, nil, errors.New("native Source identity is unavailable")
	}
	access := workspacefiles.Access{WorkspaceID: workspaceID, ServiceID: "source-" + strings.ReplaceAll(workspaceID, "-", ""), Epoch: generation, Token: hex.EncodeToString(token[:])}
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
	listener, err := procutil.ListenPrivateUnix(socket)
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
	readyReader, readyWriter, err := os.Pipe()
	if err != nil {
		return nil, nil, errors.New("native Source readiness pipe is unavailable")
	}
	defer readyReader.Close()
	binary, err := os.Executable()
	if err != nil {
		_ = readyWriter.Close()
		return nil, nil, err
	}
	encoded, _ := json.Marshal(access)
	command := exec.CommandContext(ctx, binary, "native-source")
	command.Stdin = bytes.NewReader(encoded)
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin"}
	command.ExtraFiles = []*os.File{file, readyWriter}
	command.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}}
	if err := command.Start(); err != nil {
		_ = readyWriter.Close()
		return nil, nil, errors.New("native Source process could not start")
	}
	// Close the write end in the parent immediately so an early child exit yields EOF.
	_ = readyWriter.Close()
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
		// RemoveStaleSocket checks the exact file type/UID and refuses a live
		// replacement; never unlink an unrelated path during error cleanup.
		_ = procutil.RemoveStaleSocket(socket)
	}
	// Announcing the Parent Source channel admits Project entry. Wait for the
	// development-user service to signal on its inherited readiness pipe the
	// instant its Unix listener is ready to accept connections (0ms wait, zero polling).
	ready, cancelReady := context.WithTimeout(ctx, 10*time.Second)
	defer cancelReady()
	if err := waitForNativeSourceReady(ready, readyReader); err != nil {
		cleanup()
		return nil, nil, err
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
		MaxIdleConns:          128,
		MaxIdleConnsPerHost:   64,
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
	access, err := protocol.DecodeStrictJSON[workspacefiles.Access](io.LimitReader(os.Stdin, 8193))
	if err != nil {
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
	stopOnCancel := context.AfterFunc(ctx, func() {
		service.Revoke()
		_ = server.Close()
	})
	defer stopOnCancel()
	if err := signalNativeSourceReady(); err != nil {
		return err
	}
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return errors.New("native Source service stopped")
}
