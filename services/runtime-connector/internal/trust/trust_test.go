package trust

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func testCert(t *testing.T, name string, forServer bool) ([]byte, *ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	must(t, err)
	cert := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	if forServer {
		cert.KeyUsage |= x509.KeyUsageDigitalSignature
		cert.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
		cert.IPAddresses = []net.IP{net.ParseIP("127.0.0.1")}
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	must(t, err)
	return der, key, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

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

func TestNativeBootstrapTrustPublishesBothPublicRootsAndParentOnlyReusesExactBundle(t *testing.T) {
	native, nativeCA := bootstrapTrustServer(t, "native roots")
	kabiro, kabiroCA := bootstrapTrustServer(t, "Kabiro")
	unrelated, _ := bootstrapTrustServer(t, "unrelated")
	dir := filepath.Join(t.TempDir(), "connector")
	beforeNative, beforeKabiro := bytes.Clone(nativeCA), bytes.Clone(kabiroCA)
	if _, err := PrepareBootstrapTrust(dir, nativeCA, string(kabiroCA), false); err == nil {
		t.Fatal("readiness/Parent created missing cold trust")
	}
	path, err := PrepareBootstrapTrust(dir, nativeCA, string(kabiroCA), true)
	must(t, err)
	if path != filepath.Join(dir, "trust.pem") || BootstrapTrustProjection != "/run/ate/egress-trust-bundle/trust-bundle.pem" || BootstrapStateDirectory != "/var/lib/kabiro/control" {
		t.Fatal("native bootstrap trust changed its fixed paths")
	}
	expected := append(append(bytes.Clone(nativeCA), '\n'), kabiroCA...)
	if combined, err := os.ReadFile(path); err != nil || !bytes.Equal(combined, expected) || !bytes.Equal(nativeCA, beforeNative) || !bytes.Equal(kabiroCA, beforeKabiro) {
		t.Fatal("bootstrap replaced native roots or modified frozen public inputs")
	}
	for p, mode := range map[string]os.FileMode{dir: os.ModeDir | 0700, path: 0600} {
		if info, err := os.Lstat(p); err != nil || info.Mode() != mode {
			t.Fatalf("private trust permissions differ: %s %v %v", p, info, err)
		}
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
	for _, prep := range []bool{false, true, false} {
		if sel, err := PrepareBootstrapTrust(dir, nativeCA, string(kabiroCA), prep); err != nil || sel != path {
			t.Fatalf("same cold trust could not be reused: %q %v", sel, err)
		}
	}
	if ret, err := os.Stat(path); err != nil || !os.SameFile(orig, ret) || orig.ModTime() != ret.ModTime() {
		t.Fatal("readiness/Parent rewrote the daemon's selected bundle")
	}
	_, nextCA := bootstrapTrustServer(t, "next frozen Kabiro CA")
	if _, err := PrepareBootstrapTrust(dir, nativeCA, string(nextCA), false); err == nil {
		t.Fatal("Parent adopted another frozen Kabiro CA")
	}
	_, err = PrepareBootstrapTrust(dir, nativeCA, string(nextCA), true)
	must(t, err)
	if rot, err := os.ReadFile(path); err != nil || bytes.Contains(rot, kabiroCA) || !bytes.Contains(rot, nativeCA) || !bytes.Contains(rot, nextCA) {
		t.Fatal("cold trust accumulated a previous Kabiro CA or lost native roots")
	}
	// Public WebPKI mode (empty Kabiro CA) publishes only Substrate's native trust projection.
	pubDir := filepath.Join(t.TempDir(), "connector-public")
	pubPath, err := PrepareBootstrapTrust(pubDir, nativeCA, "", true)
	must(t, err)
	if pubBytes, err := os.ReadFile(pubPath); err != nil || !bytes.Equal(pubBytes, nativeCA) {
		t.Fatal("public WebPKI mode did not publish exact native roots")
	}
	if sel, err := PrepareBootstrapTrust(pubDir, nativeCA, "", false); err != nil || sel != pubPath {
		t.Fatalf("public WebPKI trust could not be reused: %q %v", sel, err)
	}
}

func TestNativeBootstrapTrustRejectsInvalidOrPrivateInputsBeforeWriting(t *testing.T) {
	_, _, cert := testCert(t, "public bootstrap CA", false)
	priv := []byte("-----BEGIN PRIVATE KEY-----\nnever-copy-this\n-----END PRIVATE KEY-----\n")
	for name, invalid := range map[string][]byte{
		"empty": nil, "whitespace": []byte(" \n"), "invalid-DER": []byte("-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n"),
		"private-key": priv, "public-and-private": append(bytes.Clone(cert), priv...),
		"junk-before": append([]byte("not a certificate\n"), cert...), "junk-after": append(bytes.Clone(cert), []byte("not a certificate\n")...),
		"skipped-malformed-PEM": append([]byte("-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----\n"), cert...),
		"too-large":             bytes.Repeat([]byte("x"), BootstrapTrustLimit+1),
	} {
		for _, invalidNative := range []bool{true, false} {
			if name == "empty" && !invalidNative {
				continue // empty Kabiro CA is valid for public WebPKI TLS
			}
			t.Run(name+map[bool]string{true: "/native", false: "/Kabiro"}[invalidNative], func(t *testing.T) {
				dir := filepath.Join(t.TempDir(), "connector")
				n, k := cert, cert
				if invalidNative {
					n = invalid
				} else {
					k = invalid
				}
				if _, err := PrepareBootstrapTrust(dir, n, string(k), true); err == nil {
					t.Fatal("invalid/private trust was published")
				}
				if _, err := os.Lstat(dir); !os.IsNotExist(err) {
					t.Fatal("rejected trust changed private state")
				}
			})
		}
	}
}

func TestNativeBootstrapTrustRefusesUnsafeRetainedPathsWithoutRepair(t *testing.T) {
	_, _, cert := testCert(t, "public bootstrap CA", false)
	for _, sc := range []string{"directory-symlink", "public-directory", "file-symlink", "public-file", "file-directory", "hardlink", "foreign-directory", "foreign-file"} {
		t.Run(sc, func(t *testing.T) {
			if (sc == "foreign-directory" || sc == "foreign-file") && os.Geteuid() != 0 {
				t.Skip("foreign UID fixture requires Linux/root proof")
			}
			root := t.TempDir()
			dir := filepath.Join(root, "connector")
			must(t, os.Mkdir(dir, 0700))
			path, target := filepath.Join(dir, "trust.pem"), filepath.Join(root, "unrelated")
			must(t, os.WriteFile(target, []byte("unrelated data"), 0600))
			switch sc {
			case "directory-symlink":
				must(t, os.Remove(dir))
				must(t, os.Symlink(root, dir))
				path = dir
			case "public-directory":
				must(t, os.Chmod(dir, 0755))
				path = dir
			case "file-symlink":
				must(t, os.Symlink(target, path))
			case "public-file":
				must(t, os.WriteFile(path, cert, 0644))
				must(t, os.Chmod(path, 0644))
			case "file-directory":
				must(t, os.Mkdir(path, 0600))
			case "hardlink":
				must(t, os.Link(target, path))
			case "foreign-directory":
				must(t, os.Chown(dir, 1000, 1000))
				path = dir
			case "foreign-file":
				must(t, os.WriteFile(path, cert, 0600))
				must(t, os.Chown(path, 1000, 1000))
			}
			orig, err := os.Lstat(path)
			must(t, err)
			for _, prep := range []bool{false, true} {
				if _, err := PrepareBootstrapTrust(dir, cert, string(cert), prep); err == nil {
					t.Fatal("unsafe retained trust was accepted")
				}
			}
			if ret, err := os.Lstat(path); err != nil || !os.SameFile(orig, ret) || orig.Mode() != ret.Mode() {
				t.Fatal("unsafe retained trust was changed instead of refused")
			}
			if data, err := os.ReadFile(target); err != nil || string(data) != "unrelated data" {
				t.Fatal("unrelated trust target was changed")
			}
		})
	}
}

func TestNativeBootstrapTrustParentRefusesMissingOrAlteredBundle(t *testing.T) {
	_, _, cert := testCert(t, "public bootstrap CA", false)
	dir := filepath.Join(t.TempDir(), "connector")
	path, err := PrepareBootstrapTrust(dir, cert, string(cert), true)
	must(t, err)
	for _, content := range [][]byte{cert, []byte("invalid retained trust")} {
		must(t, os.WriteFile(path, content, 0600))
		if _, err := PrepareBootstrapTrust(dir, cert, string(cert), false); err == nil {
			t.Fatal("Parent accepted a different bundle from dockerd")
		}
	}
	must(t, os.Remove(path))
	if _, err := PrepareBootstrapTrust(dir, cert, string(cert), false); err == nil {
		t.Fatal("Parent recreated missing daemon trust")
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("read-only trust selection changed state")
	}
}

func TestNativeProjectTemplateFirstImportIntegrity(t *testing.T) {
	root, rel := t.TempDir(), ".kabiro/actor-template.json"
	content := []byte("{\"containers\":[]}\n")
	must(t, os.Mkdir(filepath.Join(root, ".kabiro"), 0700))
	file := filepath.Join(root, filepath.FromSlash(rel))
	must(t, os.WriteFile(file, content, 0600))
	d := sha256.Sum256(content)
	exp := ProjectTemplate{rel, hex.EncodeToString(d[:])}
	must(t, VerifyProjectTemplate(root, rel, &exp))
	must(t, os.WriteFile(file, append(content, '\n'), 0600))
	if VerifyProjectTemplate(root, rel, &exp) == nil {
		t.Fatal("a different saved byte sequence was admitted")
	}
	for _, inv := range []ProjectTemplate{
		{"../escape", exp.SHA256}, {"/absolute", exp.SHA256}, {".kabiro//template.json", exp.SHA256},
		{`C:\escape`, exp.SHA256}, {rel, strings.ToUpper(exp.SHA256)}, {rel, "unconfirmed"},
		{rel, strings.Repeat("0", 62)}, {rel, strings.Repeat("0", 66)},
	} {
		if VerifyProjectTemplate(root, rel, &inv) == nil {
			t.Fatalf("invalid template identity accepted: %+v", inv)
		}
	}
	if VerifyProjectTemplate(root, ".kabiro/another.json", &exp) == nil {
		t.Fatal("another selected template path was admitted")
	}
	must(t, os.Remove(file))
	if VerifyProjectTemplate(root, rel, &exp) == nil {
		t.Fatal("a missing selected template was admitted")
	}
	for _, inv := range [][]byte{make([]byte, (64<<10)+1), {0xff, 0xfe}} {
		must(t, os.WriteFile(file, inv, 0600))
		h := sha256.Sum256(inv)
		cur := ProjectTemplate{rel, hex.EncodeToString(h[:])}
		if VerifyProjectTemplate(root, rel, &cur) == nil {
			t.Fatal("oversized or invalid UTF-8 bytes were admitted")
		}
		must(t, os.Remove(file))
	}
	outside := filepath.Join(t.TempDir(), "outside.json")
	must(t, os.WriteFile(outside, content, 0600))
	must(t, os.Symlink(outside, file))
	if VerifyProjectTemplate(root, rel, &exp) == nil {
		t.Fatal("a symlink escaped the admitted Source file")
	}
	must(t, os.Remove(file))
	must(t, os.Mkdir(file, 0700))
	if VerifyProjectTemplate(root, rel, &exp) == nil {
		t.Fatal("a directory was admitted as template bytes")
	}
}
