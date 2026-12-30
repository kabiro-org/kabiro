package procutil

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestClientAndLanguageEnvironmentSecurity(t *testing.T) {
	for _, name := range []string{"NODE_OPTIONS", "BUN_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "JAVA_TOOL_OPTIONS", "RUBYOPT", "PERL5OPT", "BASH_ENV", "ENV", "GIT_SSH_COMMAND", "GIT_CONFIG_PARAMETERS", "GCONV_PATH", "LOCPATH", "SSL_CERT_FILE", "HTTP_PROXY", "HTTPS_PROXY"} {
		t.Run(name, func(t *testing.T) {
			if AllowedClientEnv(name, "payload") || len(FilterLanguageEnvironment([]string{name + "=payload"})) != 0 {
				t.Fatalf("accepted dangerous variable %s", name)
			}
		})
	}
	if !AllowedClientEnv("LANG", "en_US.UTF-8") {
		t.Fatal("safe client variable rejected")
	}
	t.Setenv("LANG", "original")
	count := 0
	for _, entry := range WorkspaceEnvironment("", nil, map[string]string{"LANG": "override"}, "") {
		if strings.HasPrefix(entry, "LANG=") {
			count++
			if entry != "LANG=override" {
				t.Fatal(entry)
			}
		}
	}
	if count != 1 {
		t.Fatalf("duplicate LANG entries: %d", count)
	}
}

func TestOwnedCommandEnvRetryAtomicWriteAndTrust(t *testing.T) {
	// OwnedCommand bounds inherited pipes on exit & cancels descendants.
	dir := t.TempDir()
	pidFile, bin := filepath.Join(dir, "pid"), filepath.Join(dir, "task")
	testutil.Must(t, os.WriteFile(bin, []byte(fmt.Sprintf("#!/bin/sh\n/bin/sleep 60 &\nprintf '%%s' \"$!\" > %q\nexit 0\n", pidFile)), 0700))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cmd := OwnedCommand(ctx, "/bin/sh", bin)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	t.Cleanup(func() {
		if raw, err := os.ReadFile(pidFile); err == nil {
			if pid, e := strconv.Atoi(strings.TrimSpace(string(raw))); e == nil && pid > 0 {
				if p, e := os.FindProcess(pid); e == nil {
					_ = p.Kill()
				}
			}
		}
	})
	testutil.Check(t, errors.Is(cmd.Run(), exec.ErrWaitDelay), "waitDelay")

	// Env validation, workspace tool PATH, retry classification, shell & atomic write.
	for _, bad := range []string{"KUBERNETES_SERVICE_HOST", "KABIRO_TOKEN", "HOME", "LD_PRELOAD", "../PATH"} {
		testutil.Check(t, !ValidateEnvironmentName(bad), bad)
	}
	testutil.Check(t, ValidateEnvironmentName("APP_TOKEN"), "env")
	ws := t.TempDir()
	toolsBin := filepath.Join(ws, ".kabiro-tools", "bin")
	testutil.Must(t, os.MkdirAll(toolsBin, 0o755))
	fakeTool := filepath.Join(toolsBin, "kabiro-custom-xyz")
	testutil.Must(t, os.WriteFile(fakeTool, []byte("#!/bin/sh\necho ok\n"), 0o755))
	env := AppendWorkspaceToolPath(ws, []string{"PATH=/usr/bin:/bin"})
	testutil.Check(t, ResolveWorkspaceExecutable(ws, "kabiro-custom-xyz") == fakeTool && ResolveWorkspaceExecutable(ws, "sh") == "sh" && strings.HasSuffix(env[0], toolsBin), env)
	testutil.Check(t, RetryRuntimeEnvironmentRead(&url.Error{Op: "Get", Err: &net.DNSError{IsTemporary: true}}) &&
		!RetryRuntimeEnvironmentRead(&url.Error{Op: "Get", Err: x509.UnknownAuthorityError{}}) &&
		RetryRuntimeEnvironmentRead(&url.Error{Op: "Get", Err: io.EOF}), "retry")
	testutil.Must(t, ProtectProcess())
	target := filepath.Join(t.TempDir(), "atomic.txt")
	testutil.Must(t, WriteFileAtomic(target, []byte("v2"), 0644))
	raw, _ := os.ReadFile(target)
	testutil.Check(t, DefaultShell() != "" && string(raw) == "v2", "shell/atomic")

	// Bootstrap trust bundle publish, reuse, rotate & rejections.
	mkTLS := func(name string) (*httptest.Server, []byte) {
		der, key, pemBytes := testutil.SelfSignedCert(t, name, true)
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, name) }))
		srv.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
		srv.StartTLS()
		t.Cleanup(srv.Close)
		return srv, pemBytes
	}
	native, nativeCA := mkTLS("native")
	kabiro, kabiroCA := mkTLS("kabiro")
	unrelated, _ := mkTLS("unrelated")
	tDir := filepath.Join(t.TempDir(), "connector")
	p, combined, err := PrepareBootstrapTrustBundle(tDir, nativeCA, string(kabiroCA))
	testutil.Must(t, err)
	roots := x509.NewCertPool()
	testutil.Check(t, roots.AppendCertsFromPEM(combined), "roots")
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}}}
	defer client.CloseIdleConnections()
	for _, ep := range []string{native.URL, kabiro.URL} {
		resp, err := client.Get(ep)
		testutil.Must(t, err)
		resp.Body.Close()
	}
	if resp, err := client.Get(unrelated.URL); err == nil {
		resp.Body.Close()
		t.Fatal("accepted unadmitted root")
	}
	_, nextCA := mkTLS("next")
	_, rot, errRot := PrepareBootstrapTrustBundle(tDir, nativeCA, string(nextCA))
	_, _, errPriv := PrepareBootstrapTrustBundle(filepath.Join(t.TempDir(), "bad"), []byte("-----BEGIN PRIVATE KEY-----\nno\n-----END PRIVATE KEY-----\n"), "")
	testutil.Check(t, p != "" && errRot == nil && bytes.Contains(rot, nextCA) && !bytes.Contains(rot, kabiroCA) && errPriv != nil, "trust")
}
