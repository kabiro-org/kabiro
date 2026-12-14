package trust

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	must     = testutil.Must
	testCert = testutil.SelfSignedCert
)

func bootstrapTrustServer(t *testing.T, name string) (*httptest.Server, []byte) {
	t.Helper()
	der, key, pemBytes := testCert(t, name, true)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, name) }))
	srv.Config.ErrorLog = nil
	srv.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, pemBytes
}

func bootstrapTrustClient(path string) (*http.Client, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(b) {
		return nil, fmt.Errorf("selected trust contains no certificates")
	}
	return &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}}}, nil
}

func TestNativeBootstrapTrustPublishesBothPublicRootsAndReusesExactBundle(t *testing.T) {
	native, nativeCA := bootstrapTrustServer(t, "native roots")
	kabiro, kabiroCA := bootstrapTrustServer(t, "Kabiro")
	unrelated, _ := bootstrapTrustServer(t, "unrelated")
	dir := filepath.Join(t.TempDir(), "connector")
	path, err := PrepareBootstrapTrust(dir, nativeCA, string(kabiroCA))
	must(t, err)
	if path != filepath.Join(dir, "trust.pem") {
		t.Fatal("native bootstrap trust changed its fixed path")
	}
	expected := append(append(bytes.Clone(nativeCA), '\n'), kabiroCA...)
	if combined, err := os.ReadFile(path); err != nil || !bytes.Equal(combined, expected) {
		t.Fatal("bootstrap did not publish combined roots")
	}
	client, err := bootstrapTrustClient(path)
	must(t, err)
	defer client.CloseIdleConnections()
	for _, ep := range []string{native.URL, kabiro.URL} {
		resp, err := client.Get(ep)
		must(t, err)
		resp.Body.Close()
	}
	if resp, err := client.Get(unrelated.URL); err == nil {
		resp.Body.Close()
		t.Fatal("cold trust accepted an unadmitted TLS root")
	}
	orig, err := os.Stat(path)
	must(t, err)
	if sel, err := PrepareBootstrapTrust(dir, nativeCA, string(kabiroCA)); err != nil || sel != path {
		t.Fatalf("same cold trust could not be reused: %q %v", sel, err)
	}
	if ret, err := os.Stat(path); err != nil || !os.SameFile(orig, ret) || orig.ModTime() != ret.ModTime() {
		t.Fatal("reusing identical trust rewrote the selected bundle")
	}
	_, nextCA := bootstrapTrustServer(t, "next frozen Kabiro CA")
	_, err = PrepareBootstrapTrust(dir, nativeCA, string(nextCA))
	must(t, err)
	if rot, err := os.ReadFile(path); err != nil || bytes.Contains(rot, kabiroCA) || !bytes.Contains(rot, nativeCA) || !bytes.Contains(rot, nextCA) {
		t.Fatal("cold trust accumulated a previous Kabiro CA or lost native roots")
	}
	pubDir := filepath.Join(t.TempDir(), "connector-public")
	pubPath, err := PrepareBootstrapTrust(pubDir, nativeCA, "")
	must(t, err)
	if pubBytes, err := os.ReadFile(pubPath); err != nil || !bytes.Equal(pubBytes, nativeCA) {
		t.Fatal("public WebPKI mode did not publish exact native roots")
	}
}

func TestNativeBootstrapTrustRejectsInvalidOrPrivateInputsBeforeWriting(t *testing.T) {
	_, _, cert := testCert(t, "public bootstrap CA", false)
	priv := []byte("-----BEGIN PRIVATE KEY-----\nnever-copy-this\n-----END PRIVATE KEY-----\n")
	for name, invalid := range map[string][]byte{
		"empty":              nil,
		"whitespace":         []byte(" \n"),
		"invalid-DER":        []byte("-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n"),
		"private-key":        priv,
		"public-and-private": append(bytes.Clone(cert), priv...),
		"too-large":          bytes.Repeat([]byte("x"), BootstrapTrustLimit+1),
	} {
		for _, invalidNative := range []bool{true, false} {
			if name == "empty" && !invalidNative {
				continue
			}
			t.Run(name+map[bool]string{true: "/native", false: "/Kabiro"}[invalidNative], func(t *testing.T) {
				dir := filepath.Join(t.TempDir(), "connector")
				n, k := cert, cert
				if invalidNative {
					n = invalid
				} else {
					k = invalid
				}
				if _, err := PrepareBootstrapTrust(dir, n, string(k)); err == nil {
					t.Fatal("invalid/private trust was published")
				}
				if _, err := os.Lstat(dir); !os.IsNotExist(err) {
					t.Fatal("rejected trust changed private state")
				}
			})
		}
	}
}
