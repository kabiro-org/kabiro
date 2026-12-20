package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"os"
	"strings"
	"sync"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

type cachedConn struct {
	conn   *grpc.ClientConn
	caHash [32]byte
}

type connCache struct {
	mu    sync.Mutex
	conns map[string]cachedConn
}

func readToken(tokenFile string) (string, error) {
	raw, err := os.ReadFile(tokenFile)
	if err != nil {
		return "", fmt.Errorf("read projected token: %w", err)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", invalidArg("empty projected token")
	}
	return trimmed, nil
}

func dialSubstrateClient(endpoint string, ca []byte) (*grpc.ClientConn, error) {
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, invalidArg("invalid serving CA")
	}
	return grpc.NewClient(endpoint, grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: substrateServerName,
	})), grpc.WithDisableRetry(), grpcKeepalive)
}

func (c *connCache) acquire(endpoint, caFile string) (*grpc.ClientConn, error) {
	ca, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("read serving CA: %w", err)
	}
	hash := sha256.Sum256(ca)

	c.mu.Lock()
	if entry, ok := c.conns[endpoint]; ok && entry.caHash == hash {
		c.mu.Unlock()
		return entry.conn, nil
	}
	c.mu.Unlock()

	conn, err := dialSubstrateClient(endpoint, ca)
	if err != nil {
		return nil, err
	}

	var toClose *grpc.ClientConn
	c.mu.Lock()
	if c.conns == nil {
		c.conns = make(map[string]cachedConn)
	}
	if prev, ok := c.conns[endpoint]; ok {
		if prev.caHash == hash {
			toClose, conn = conn, prev.conn
		} else {
			toClose = prev.conn
			c.conns[endpoint] = cachedConn{conn: conn, caHash: hash}
		}
	} else {
		c.conns[endpoint] = cachedConn{conn: conn, caHash: hash}
	}
	c.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
	return conn, nil
}

func (c *connCache) close() {
	c.mu.Lock()
	conns := c.conns
	c.conns = nil
	c.mu.Unlock()
	for _, entry := range conns {
		_ = entry.conn.Close()
	}
}
