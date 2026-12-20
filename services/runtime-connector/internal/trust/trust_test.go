package trust

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func bootstrapTrustServer(t *testing.T, name string) (*httptest.Server, []byte) {
	t.Helper()
	der, key, pemBytes := testutil.SelfSignedCert(t, name, true)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, name) }))
	srv.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, pemBytes
}

func TestNativeBootstrapTrustPublishReuseRotateAndReject(t *testing.T) {
	native, nativeCA := bootstrapTrustServer(t, "native roots")
	kabiro, kabiroCA := bootstrapTrustServer(t, "Kabiro")
	unrelated, _ := bootstrapTrustServer(t, "unrelated")
	dir := filepath.Join(t.TempDir(), "connector")
	p, _, err := PrepareBootstrapTrustBundle(dir, nativeCA, string(kabiroCA))
	testutil.Must(t, err)
	expected := append(append(bytes.Clone(nativeCA), '\n'), kabiroCA...)
	combined, err := os.ReadFile(p)
	testutil.Check(t, err == nil && p == filepath.Join(dir, "trust.pem") && bytes.Equal(combined, expected), "combined")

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

	orig, _ := os.Stat(p)
	sel, _, err := PrepareBootstrapTrustBundle(dir, nativeCA, string(kabiroCA))
	ret, _ := os.Stat(p)
	_, nextCA := bootstrapTrustServer(t, "next Kabiro CA")
	_, _, errRot := PrepareBootstrapTrustBundle(dir, nativeCA, string(nextCA))
	rot, _ := os.ReadFile(p)
	pubPath, _, errPub := PrepareBootstrapTrustBundle(filepath.Join(t.TempDir(), "pub"), nativeCA, "")
	pubBytes, _ := os.ReadFile(pubPath)
	testutil.Check(t, err == nil && sel == p && os.SameFile(orig, ret) && orig.ModTime().Equal(ret.ModTime()) &&
		errRot == nil && !bytes.Contains(rot, kabiroCA) && bytes.Contains(rot, nativeCA) && bytes.Contains(rot, nextCA) &&
		errPub == nil && bytes.Equal(pubBytes, nativeCA), "reuse/rotate/public")

	_, _, cert := testutil.SelfSignedCert(t, "public CA", false)
	priv := []byte("-----BEGIN PRIVATE KEY-----\nnever-copy-this\n-----END PRIVATE KEY-----\n")
	for name, inv := range map[string][]byte{
		"empty": nil, "ws": []byte(" \n"), "bad-der": []byte("-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n"),
		"priv": priv, "both": append(bytes.Clone(cert), priv...), "big": bytes.Repeat([]byte("x"), BootstrapTrustLimit+1),
	} {
		for _, invNative := range []bool{true, false} {
			if name == "empty" && !invNative {
				continue
			}
			d := filepath.Join(t.TempDir(), "connector")
			n, k := cert, cert
			if invNative {
				n = inv
			} else {
				k = inv
			}
			_, _, e := PrepareBootstrapTrustBundle(d, n, string(k))
			_, stErr := os.Lstat(d)
			testutil.Check(t, e != nil && os.IsNotExist(stErr), name, invNative)
		}
	}
}
