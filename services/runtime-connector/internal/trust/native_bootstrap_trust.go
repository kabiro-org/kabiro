package trust

import (
	"bytes"
	"crypto/x509"
	"errors"
	"os"
	"path/filepath"

	"kabiro.dev/services/runtime-connector/internal/procutil"
)

const (
	ProjectTrustDirectory    = "/run/kabiro-public"
	ProjectTrustFile         = "/run/kabiro-public/trust.pem"
	BootstrapTrustProjection = "/run/ate/egress-trust-bundle/trust-bundle.pem"
	BootstrapStateDirectory  = "/var/lib/kabiro/control"
	BootstrapTrustLimit      = 2 << 20
)

func ValidCertificates(data []byte) bool {
	return len(data) > 0 && len(data) <= BootstrapTrustLimit &&
		!bytes.Contains(data, []byte("PRIVATE KEY")) &&
		x509.NewCertPool().AppendCertsFromPEM(data)
}

// PrepareBootstrapTrustBundle publishes the combined native + optional Kabiro public trust
// bundle and returns the validated certificate bytes for immediate reuse.
func PrepareBootstrapTrustBundle(directory string, native []byte, kabiro string) (string, []byte, error) {
	denied := errors.New("native bootstrap public trust is unavailable")
	if !ValidCertificates(native) {
		return "", nil, denied
	}
	expected := bytes.Clone(native)
	if kabiro != "" {
		if !ValidCertificates([]byte(kabiro)) || len(native)+1+len(kabiro) > BootstrapTrustLimit {
			return "", nil, denied
		}
		expected = append(append(expected, '\n'), kabiro...)
	}
	if err := os.MkdirAll(directory, 0700); err != nil {
		return "", nil, denied
	}
	path := filepath.Join(directory, "trust.pem")
	if current, err := os.ReadFile(path); err == nil && bytes.Equal(current, expected) {
		return path, expected, nil
	}
	if err := procutil.WriteFileAtomic(path, expected, 0600); err != nil {
		return "", nil, denied
	}
	return path, expected, nil
}
