package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"syscall"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

const (
	maxTokenBytes = 64 * 1024
	maxCABytes    = 256 * 1024
	maxConns      = 8
)

type cachedConn struct {
	conn  *grpc.ClientConn
	ca    []byte
	order uint64
}

type connCache struct {
	mu    sync.Mutex
	conns map[string]cachedConn
	next  uint64
}

func readRegularFile(path string, limit int64) ([]byte, error) {
	// Nonblocking open lets us reject FIFOs without waiting for a writer.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, invalidArg("projected credentials must be regular files")
	}
	if fi.Size() > limit {
		return nil, invalidArg("projected credential file exceeds size limit")
	}
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, invalidArg("projected credential file exceeds size limit")
	}
	return raw, nil
}

func readToken(tokenFile string) (string, error) {
	raw, err := readRegularFile(tokenFile, maxTokenBytes)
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
	ca, err := readRegularFile(caFile, maxCABytes)
	if err != nil {
		return nil, fmt.Errorf("read serving CA: %w", err)
	}

	c.mu.Lock()
	if entry, ok := c.conns[endpoint]; ok && bytes.Equal(entry.ca, ca) {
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
		if bytes.Equal(prev.ca, ca) {
			toClose, conn = conn, prev.conn
		} else {
			toClose = prev.conn
			c.next++
			c.conns[endpoint] = cachedConn{conn: conn, ca: ca, order: c.next}
		}
	} else {
		if len(c.conns) >= maxConns {
			var oldest string
			order := ^uint64(0)
			for key, entry := range c.conns {
				if entry.order < order {
					oldest, order = key, entry.order
				}
			}
			toClose = c.conns[oldest].conn
			delete(c.conns, oldest)
		}
		c.next++
		c.conns[endpoint] = cachedConn{conn: conn, ca: ca, order: c.next}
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
