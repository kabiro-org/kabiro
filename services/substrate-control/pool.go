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

type connKey struct {
	endpoint   string
	serverName string
	caHash     [32]byte
}

type connCache struct {
	mu    sync.Mutex
	conns map[connKey]*grpc.ClientConn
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

func dialSubstrateClient(endpoint, serverName string, ca []byte) (*grpc.ClientConn, error) {
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, invalidArg("invalid serving CA")
	}
	return grpc.NewClient(endpoint, grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{
		MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: serverName,
	})), grpc.WithDisableRetry(), grpcKeepalive)
}

func (c *connCache) get(endpoint, serverName, caFile string) (*grpc.ClientConn, error) {
	ca, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("read serving CA: %w", err)
	}
	key := connKey{endpoint: endpoint, serverName: serverName, caHash: sha256.Sum256(ca)}

	c.mu.Lock()
	if conn := c.conns[key]; conn != nil {
		c.mu.Unlock()
		return conn, nil
	}
	c.mu.Unlock()

	conn, err := dialSubstrateClient(endpoint, serverName, ca)
	if err != nil {
		return nil, err
	}

	c.mu.Lock()
	if existing := c.conns[key]; existing != nil {
		c.mu.Unlock()
		_ = conn.Close()
		return existing, nil
	}
	if c.conns == nil {
		c.conns = make(map[connKey]*grpc.ClientConn)
	}
	c.conns[key] = conn
	c.mu.Unlock()
	return conn, nil
}

func (c *connCache) close() {
	c.mu.Lock()
	conns := c.conns
	c.conns = nil
	c.mu.Unlock()
	for _, conn := range conns {
		_ = conn.Close()
	}
}
