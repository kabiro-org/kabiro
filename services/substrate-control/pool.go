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
	endpoint string
	caHash   [32]byte
}

type cachedConn struct {
	conn    *grpc.ClientConn
	active  int
	retired bool
}

type connCache struct {
	mu     sync.Mutex
	conns  map[connKey]*cachedConn
	latest map[string]connKey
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

func (c *connCache) release(key connKey) {
	var toClose *grpc.ClientConn
	c.mu.Lock()
	if entry := c.conns[key]; entry != nil {
		if entry.active > 0 {
			entry.active--
		}
		if entry.retired && entry.active == 0 {
			delete(c.conns, key)
			toClose = entry.conn
		}
	}
	c.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
}

func (c *connCache) acquire(endpoint, caFile string) (*grpc.ClientConn, func(), error) {
	ca, err := os.ReadFile(caFile)
	if err != nil {
		return nil, nil, fmt.Errorf("read serving CA: %w", err)
	}
	key := connKey{endpoint: endpoint, caHash: sha256.Sum256(ca)}

	c.mu.Lock()
	if entry := c.conns[key]; entry != nil {
		entry.active++
		entry.retired = false
		c.latest[endpoint] = key
		conn := entry.conn
		c.mu.Unlock()
		return conn, func() { c.release(key) }, nil
	}
	c.mu.Unlock()

	conn, err := dialSubstrateClient(endpoint, ca)
	if err != nil {
		return nil, nil, err
	}

	var retiredToClose *grpc.ClientConn
	var duplicateToClose *grpc.ClientConn
	c.mu.Lock()
	if c.conns == nil {
		c.conns = make(map[connKey]*cachedConn)
		c.latest = make(map[string]connKey)
	}
	if existing := c.conns[key]; existing != nil {
		existing.active++
		existing.retired = false
		c.latest[endpoint] = key
		duplicateToClose = conn
		conn = existing.conn
	} else {
		c.conns[key] = &cachedConn{conn: conn, active: 1}
		if prevKey, ok := c.latest[endpoint]; ok && prevKey != key {
			if prev := c.conns[prevKey]; prev != nil {
				prev.retired = true
				if prev.active == 0 {
					delete(c.conns, prevKey)
					retiredToClose = prev.conn
				}
			}
		}
		c.latest[endpoint] = key
	}
	c.mu.Unlock()

	if duplicateToClose != nil {
		_ = duplicateToClose.Close()
	}
	if retiredToClose != nil {
		_ = retiredToClose.Close()
	}
	return conn, func() { c.release(key) }, nil
}

func (c *connCache) close() {
	c.mu.Lock()
	conns := c.conns
	c.conns = nil
	c.latest = nil
	c.mu.Unlock()
	for _, entry := range conns {
		_ = entry.conn.Close()
	}
}
