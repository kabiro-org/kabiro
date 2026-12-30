package connector

import (
	"os"
	"path/filepath"
	"testing"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

func TestNativeProjectEnvironmentAndDataDirectories(t *testing.T) {
	for _, name := range []string{"SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "KABIRO_CONNECTOR_CA_FILE", "EXAMPLE"} {
		t.Setenv(name, "original")
	}
	for _, name := range []string{"PATH", "KABIRO_CONNECTOR_CA_FILE", "INVALID-NAME"} {
		_, err := applyNativeProjectEnvironment("/trusted/ca.pem", procutil.RuntimeEnvironment{Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{{Name: name, Value: "untrusted"}}}})
		testutil.Check(t, err != nil, name)
	}
	values, err := applyNativeProjectEnvironment("/trusted/ca.pem", procutil.RuntimeEnvironment{Bundle: procutil.EnvironmentBundle{Variables: []procutil.EnvironmentVariable{
		{Name: "SSL_CERT_FILE", Value: "untrusted"}, {Name: "GIT_SSL_CAINFO", Value: "untrusted"}, {Name: "NODE_EXTRA_CA_CERTS", Value: "untrusted"}, {Name: "EXAMPLE", Value: "allowed"},
	}}})
	testutil.Must(t, err)
	for _, name := range []string{"SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS", "KABIRO_CONNECTOR_CA_FILE"} {
		testutil.Check(t, values[name] == "/trusted/ca.pem" && os.Getenv(name) == "/trusted/ca.pem", name)
	}
	testutil.Check(t, values["EXAMPLE"] == "allowed", values)
	for _, pgdata := range []string{"/etc/postgresql/data", "/root/data", "/data-other/data", "relative/data"} {
		t.Setenv("PGDATA", pgdata)
		err := dropNativeProjectToNonRoot(nativeProject{Container: "postgres", Command: []string{"postgres"}})
		testutil.Check(t, err != nil && err.Error() == "native Project data directory is invalid", pgdata, err)
	}
	root := t.TempDir()
	testutil.Must(t, os.Mkdir(filepath.Join(root, "actual"), 0755))
	testutil.Must(t, os.Symlink("actual", filepath.Join(root, "alias")))
	testutil.Check(t, chownNativeDirectory(filepath.Join(root, "alias"), -1, -1) != nil, "symlink directory accepted")
	testutil.Must(t, os.Mkdir(filepath.Join(root, "actual", "child"), 0755))
	testutil.Check(t, chownNativeDirectory(filepath.Join(root, "alias", "child"), -1, -1) != nil, "symlink ancestor accepted")
}
