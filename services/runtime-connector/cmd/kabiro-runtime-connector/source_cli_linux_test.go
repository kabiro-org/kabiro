package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"kabiro.dev/services/runtime-connector/workspacefiles"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func sourceCLICopyExecutable(t *testing.T, prefix string) (string, string) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("requires the owned root Linux Connector fixture")
	}
	dir, err := os.MkdirTemp("", prefix)
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	must(t, os.Chmod(dir, 0755))
	bin, err := os.ReadFile(os.Args[0])
	must(t, err)
	exe := filepath.Join(dir, "connector.test")
	must(t, os.WriteFile(exe, bin, 0555))
	return exe, dir
}

func sourceInitializeCLI(t *testing.T, exe string, input []byte, uid, gid uint32, env []string, args ...string) (string, error) {
	t.Helper()
	cmd := exec.Command(exe, "-test.run=^TestSourceInitializeCLIChild$")
	cmd.Stdin = bytes.NewReader(input)
	cmd.Env = append([]string{"PATH=/usr/local/bin:/usr/bin:/bin", "KABIRO_SOURCE_INITIALIZE_CLI_TEST=1"}, env...)
	if len(args) > 0 {
		cmd.Env = append(cmd.Env, "KABIRO_SOURCE_INITIALIZE_EXTRA_ARG="+args[0])
	}
	if os.Geteuid() == 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{}}}
	}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func sourceInitializeGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "safe.directory=" + dir, "-C", dir}, args...)...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=/tmp", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("fixture Git: %v: %s", err, out)
	}
	return strings.TrimSpace(string(out))
}

func sourceInitializeRepository(t *testing.T, dir string) (string, string) {
	t.Helper()
	repo := filepath.Join(dir, "repository")
	must(t, os.Mkdir(repo, 0755))
	sourceInitializeGit(t, repo, "init", "--initial-branch=main")
	must(t, os.WriteFile(filepath.Join(repo, "source.txt"), []byte("original"), 0644))
	sourceInitializeGit(t, repo, "add", ".")
	sourceInitializeGit(t, repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@kabiro.invalid", "commit", "-m", "source")
	must(t, filepath.WalkDir(repo, func(p string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return os.Chown(p, 1000, 1000)
	}))
	return repo, sourceInitializeGit(t, repo, "rev-parse", "HEAD")
}

func sourceInitializePrivateRoot(t *testing.T, dir, name string) string {
	t.Helper()
	root := filepath.Join(dir, name)
	must(t, os.Mkdir(root, 0700))
	must(t, os.Chown(root, 1000, 1000))
	return root
}

func TestSourceInitializeCLIRequiresDevelopmentIdentityAndStrictBoundedJSON(t *testing.T) {
	exe, _ := sourceCLICopyExecutable(t, "kabiro-source-initialize-")
	for _, id := range [][2]uint32{{0, 0}, {1000, 0}, {0, 1000}, {1001, 1000}} {
		if out, err := sourceInitializeCLI(t, exe, []byte(`{}`), id[0], id[1], nil); err == nil || out != "Source initialization requires UID/GID 1000" {
			t.Fatalf("wrong service identity was not refused: %v: %s", err, out)
		}
	}
	for _, input := range []string{`{`, `null`, `{"extra":true}`, `{"initialization":{"extra":true}}`, `{} {}`, `{} trailing`, `{}` + strings.Repeat(" ", 65537)} {
		if out, err := sourceInitializeCLI(t, exe, []byte(input), 1000, 1000, nil); err == nil || out != "Source initialization input is invalid" {
			t.Fatalf("unbounded/invalid CLI assignment was not refused: %v: %s", err, out)
		}
	}
	if out, err := sourceInitializeCLI(t, exe, []byte(`{}`), 1000, 1000, nil, "--root=untrusted"); err == nil || out != "source-initialize accepts only its fixed stdin assignment" {
		t.Fatalf("source initializer accepted arguments: %v: %s", err, out)
	}
}

func TestSourceInitializeCLIPublishesAndRetainsDirtyCheckout(t *testing.T) {
	exe, dir := sourceCLICopyExecutable(t, "kabiro-source-initialize-")
	repo, rev := sourceInitializeRepository(t, dir)
	root := sourceInitializePrivateRoot(t, dir, "private")
	input, _ := json.Marshal(map[string]any{"root": root, "initialization": map[string]string{
		"workspaceId": "owned-workspace", "projectId": "owned-project", "revision": rev,
		"repositoryUrl": "file://" + repo, "originUrl": "https://forge.kabiro.invalid/owned.git", "branch": "main",
	}})
	if out, err := sourceInitializeCLI(t, exe, input, 1000, 1000, nil); err != nil {
		t.Fatalf("Source CLI initialization failed: %v: %s", err, out)
	}
	canonical := filepath.Join(root, "project")
	if sourceInitializeGit(t, canonical, "remote", "get-url", "origin") != "https://forge.kabiro.invalid/owned.git" {
		t.Fatal("clone transport became the saved origin")
	}
	must(t, os.WriteFile(filepath.Join(canonical, "source.txt"), []byte("human edit"), 0644))
	if out, err := sourceInitializeCLI(t, exe, input, 1000, 1000, nil); err != nil {
		t.Fatalf("Source CLI recovery failed: %v: %s", err, out)
	}
	if content, err := os.ReadFile(filepath.Join(canonical, "source.txt")); err != nil || string(content) != "human edit" {
		t.Fatal("CLI recovery overwrote human Source")
	}
	if sourceInitializeGit(t, canonical, "symbolic-ref", "--short", "HEAD") != "main" {
		t.Fatal("CLI did not retain the requested personal branch")
	}
	must(t, filepath.WalkDir(canonical, func(p string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		if st := info.Sys().(*syscall.Stat_t); st.Uid != 1000 || st.Gid != 1000 {
			t.Error("CLI published Source with another identity")
		}
		return nil
	}))
}

func TestSourceInitializeCLIRejectsUnsafeParentsAndAuthorization(t *testing.T) {
	exe, dir := sourceCLICopyExecutable(t, "kabiro-source-initialize-")
	repo, rev := sourceInitializeRepository(t, dir)
	priv := sourceInitializePrivateRoot(t, dir, "private")
	shared := sourceInitializePrivateRoot(t, dir, "shared")
	must(t, os.Chmod(shared, 0755))
	foreign := sourceInitializePrivateRoot(t, dir, "foreign")
	must(t, os.Chown(foreign, 0, 0))
	link := filepath.Join(dir, "link")
	must(t, os.Symlink(priv, link))
	initMap := map[string]string{"workspaceId": "owned-workspace", "projectId": "owned-project", "revision": rev, "repositoryUrl": "file://" + repo, "originUrl": "file://" + repo}
	for _, root := range []string{"relative", "/", priv + "/../private", shared, foreign, link} {
		in, _ := json.Marshal(map[string]any{"root": root, "initialization": initMap})
		if out, err := sourceInitializeCLI(t, exe, in, 1000, 1000, nil); err == nil || !strings.HasPrefix(out, "Source initialization requires ") {
			t.Fatalf("unsafe parent was not refused: %v: %s", err, out)
		}
	}
	const valid = "Basic ZmFjdG9yeTpzZWNyZXQ="
	initMap["repositoryUrl"] = "https://forge.kabiro.invalid/owned.git"
	for _, auth := range []string{
		"Bearer secret", "Authorization: " + valid, "Basic not-base64", "Basic c2VjcmV0", valid + "\n",
		"Basic " + base64.StdEncoding.EncodeToString([]byte("kabiro:secret\ninjected")), "Basic " + strings.Repeat("a", 8192),
	} {
		in, _ := json.Marshal(map[string]any{"root": priv, "initialization": initMap, "gitAuthorization": auth})
		if out, err := sourceInitializeCLI(t, exe, in, 1000, 1000, nil); err == nil || out != "Source initialization Git authorization is invalid" {
			t.Fatalf("invalid authorization was not refused safely: %v: %s", err, out)
		}
	}
	initMap["repositoryUrl"] = "file://" + repo
	in, _ := json.Marshal(map[string]any{"root": priv, "initialization": initMap, "gitAuthorization": valid})
	if out, err := sourceInitializeCLI(t, exe, in, 1000, 1000, nil); err == nil || out != "Source initialization Git authorization is invalid" {
		t.Fatalf("file clone accepted an HTTP credential: %v: %s", err, out)
	}
	if entries, err := os.ReadDir(priv); err != nil || len(entries) != 0 {
		t.Fatal("invalid initialization created private checkout state")
	}
}

func TestSourceInitializeCLIBasicAuthNeverPersistsOrUsesAmbientGitAuthority(t *testing.T) {
	exe, dir := sourceCLICopyExecutable(t, "kabiro-source-initialize-")
	repo, rev := sourceInitializeRepository(t, dir)
	sourceInitializeGit(t, repo, "update-server-info")
	const secret = "owned-clone-secret"
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte("kabiro:"+secret))
	var mu sync.Mutex
	var headers []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		obs := r.Header.Values("Authorization")
		mu.Lock()
		headers = append(headers, strings.Join(obs, ","))
		mu.Unlock()
		if len(obs) != 1 || obs[0] != auth {
			w.Header().Set("WWW-Authenticate", `Basic realm="owned Git"`)
			http.Error(w, "authentication required", http.StatusUnauthorized)
			return
		}
		http.FileServer(http.Dir(repo)).ServeHTTP(w, r)
	}))
	defer srv.Close()
	root := sourceInitializePrivateRoot(t, dir, "private")
	wire := map[string]any{"root": root, "initialization": map[string]string{
		"workspaceId": "owned-workspace", "projectId": "owned-project", "revision": rev,
		"repositoryUrl": srv.URL + "/.git", "originUrl": "https://forge.kabiro.invalid/owned.git",
	}}
	marker, hooks := filepath.Join(root, "untrusted-hook-ran"), filepath.Join(dir, "hooks")
	must(t, os.Mkdir(hooks, 0755))
	must(t, os.WriteFile(filepath.Join(hooks, "post-checkout"), []byte("#!/bin/sh\ntouch '"+marker+"'\n"), 0755))
	ambient := []string{
		"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=http.extraHeader", "GIT_CONFIG_VALUE_0=Authorization: Basic AMBIENT",
		"GIT_CONFIG_KEY_1=core.hooksPath", "GIT_CONFIG_VALUE_1=" + hooks, "GIT_CONFIG_PARAMETERS='core.hooksPath=" + hooks + "'",
	}
	in, _ := json.Marshal(wire)
	if out, err := sourceInitializeCLI(t, exe, in, 1000, 1000, ambient); err == nil || strings.Contains(out, secret) || strings.Contains(out, "AMBIENT") {
		t.Fatal("CLI used ambient Git authorization or disclosed transport credentials")
	}
	takeHeaders := func() []string {
		mu.Lock()
		defer mu.Unlock()
		res := append([]string(nil), headers...)
		headers = nil
		return res
	}
	obs := takeHeaders()
	if len(obs) == 0 {
		t.Fatal("uncredentialed clone never reached owned Git")
	}
	for _, h := range obs {
		if h != "" {
			t.Fatal("ambient Git authorization reached the transport")
		}
	}
	wire["gitAuthorization"] = auth
	in, _ = json.Marshal(wire)
	if out, err := sourceInitializeCLI(t, exe, in, 1000, 1000, ambient); err != nil {
		t.Fatalf("explicit Basic clone failed: %v: %s", err, out)
	}
	obs = takeHeaders()
	if len(obs) == 0 {
		t.Fatal("explicit Basic authorization never reached Git")
	}
	for _, h := range obs {
		if h != auth {
			t.Fatal("clone authorization was duplicated, changed or absent")
		}
	}
	if _, err := os.Lstat(marker); !os.IsNotExist(err) {
		t.Fatal("initializer ran an inherited hook")
	}
	canonical := filepath.Join(root, "project")
	if sourceInitializeGit(t, canonical, "remote", "get-url", "origin") != "https://forge.kabiro.invalid/owned.git" {
		t.Fatal("initializer saved its clone transport as origin")
	}
	must(t, filepath.WalkDir(root, func(p string, e os.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		if data, err := os.ReadFile(p); err == nil && (bytes.Contains(data, []byte(secret)) || bytes.Contains(data, []byte(auth)) || bytes.Contains(data, []byte(srv.URL))) {
			t.Error("initializer persisted clone transport in Source or initialization identity")
		}
		return err
	}))
	wire["gitAuthorization"] = "Basic " + base64.StdEncoding.EncodeToString([]byte("kabiro:expired"))
	in, _ = json.Marshal(wire)
	if out, err := sourceInitializeCLI(t, exe, in, 1000, 1000, nil); err != nil || len(takeHeaders()) != 0 {
		t.Fatalf("credential rotation disturbed canonical recovery or performed clone: %v: %s", err, out)
	}
}

func TestSourceInitializeCLIChild(t *testing.T) {
	if os.Getenv("KABIRO_SOURCE_INITIALIZE_CLI_TEST") != "1" {
		t.Skip("owned initializer CLI subprocess")
	}
	os.Args = []string{os.Args[0], "source-initialize"}
	if extra := os.Getenv("KABIRO_SOURCE_INITIALIZE_EXTRA_ARG"); extra != "" {
		os.Args = append(os.Args, extra)
	}
	main()
	os.Exit(0)
}

func TestNativeSourceServiceRunsAsDevelopmentUser(t *testing.T) {
	exe, dir := sourceCLICopyExecutable(t, "kabiro-source-identity-")
	priv, root, spool := filepath.Join(dir, "private"), filepath.Join(dir, "project"), filepath.Join(dir, "spool")
	for _, p := range []string{priv, root, spool} {
		must(t, os.Mkdir(p, 0700))
		if p != priv {
			must(t, os.Chown(p, 1000, 1000))
		}
	}
	socket := filepath.Join(priv, "source.sock")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	must(t, err)
	ln.SetUnlinkOnClose(false)
	defer ln.Close()
	fd, err := ln.File()
	must(t, err)
	defer fd.Close()
	source, err := os.Open(root)
	must(t, err)
	defer source.Close()
	cache, err := os.Open(spool)
	must(t, err)
	defer cache.Close()
	access := workspacefiles.Access{WorkspaceID: "owned-source", ServiceID: "source-owned-source", Epoch: 1, OwnerEpoch: 1, WriterEpoch: 1, Token: strings.Repeat("a", 64)}
	in, err := json.Marshal(access)
	must(t, err)
	cmd := exec.Command(exe, "-test.run=^TestNativeSourceServiceCLIChild$")
	cmd.Stdin = bytes.NewReader(in)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/proc/self/fd/5", "KABIRO_SOURCE_SERVICE_CLI_TEST=1"}
	cmd.ExtraFiles = []*os.File{fd, source, cache}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	must(t, cmd.Start())
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	defer func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("owned Source service shutdown failed: %v: %s", err, out.String())
			}
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
			t.Error("owned Source service did not join its normal shutdown")
		}
	}()
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return (&net.Dialer{}).DialContext(ctx, "unix", socket) }}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: time.Second}
	call := func(op string, value any) (*http.Response, error) {
		body, _ := json.Marshal(value)
		req, err := http.NewRequest("POST", "http://source/v1/workspaces/owned-source/"+op, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+access.Token)
		req.Header.Set("X-Kabiro-Source-Service", access.ServiceID)
		req.Header.Set("X-Kabiro-Source-Epoch", "1")
		req.Header.Set("X-Kabiro-Writer-Epoch", "1")
		return client.Do(req)
	}
	for until := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if resp, err := call("stat", map[string]string{"path": ""}); err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				break
			}
		}
		if time.Now().After(until) {
			t.Fatal("actual Source CLI did not become ready through its private inherited listener")
		}
	}
	checkCreds := func(path, label string) {
		state, err := os.ReadFile(path)
		if os.IsNotExist(err) && label != "process" {
			return
		}
		creds := sourceStatusCredentials(state)
		if err != nil || creds["Uid:"] != "1000 1000 1000 1000" || creds["Gid:"] != "1000 1000 1000 1000" || creds["CapEff:"] != "0000000000000000" || creds["Groups:"] != "" {
			t.Fatalf("actual Source %s retained privileged credentials: %v: %v", label, creds, err)
		}
	}
	pid := cmd.Process.Pid
	checkCreds(fmt.Sprintf("/proc/%d/status", pid), "process")
	threads, err := os.ReadDir(fmt.Sprintf("/proc/%d/task", pid))
	must(t, err)
	for _, th := range threads {
		checkCreds(fmt.Sprintf("/proc/%d/task/%s/status", pid, th.Name()), "thread "+th.Name())
	}
	resp, err := call("write", map[string]any{"path": "owned.txt", "content": []byte("development source\n")})
	must(t, err)
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("actual Source CLI could not save development Source: HTTP %d", resp.StatusCode)
	}
	var st unix.Stat_t
	if unix.Stat(filepath.Join(root, "owned.txt"), &st) != nil || st.Uid != 1000 || st.Gid != 1000 {
		t.Fatal("actual Source service created files with another identity")
	}
	if content, err := os.ReadFile(filepath.Join(root, "owned.txt")); err != nil || string(content) != "development source\n" {
		t.Fatal("actual Source service did not save the observed file bytes")
	}
}

func sourceStatusCredentials(status []byte) map[string]string {
	creds := make(map[string]string)
	for _, line := range strings.Split(string(status), "\n") {
		fields := strings.Fields(line)
		if len(fields) > 0 {
			switch fields[0] {
			case "Uid:", "Gid:", "CapEff:", "Groups:":
				creds[fields[0]] = strings.Join(fields[1:], " ")
			}
		}
	}
	return creds
}

func TestNativeSourceServiceCLIChild(t *testing.T) {
	if os.Getenv("KABIRO_SOURCE_SERVICE_CLI_TEST") != "1" {
		t.Skip("owned Source CLI subprocess")
	}
	if unix.Setuid(0) == nil || unix.Setgid(0) == nil {
		t.Fatal("Source regained initializer identity")
	}
	os.Args = []string{os.Args[0], "source-service"}
	main()
}
