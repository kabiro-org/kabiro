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
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

const (
	maxTokenBytes = 64 * 1024
	maxCABytes    = 256 * 1024
	maxConns      = 8
	maxFileCache  = 32
)

type cachedFile struct {
	data    []byte
	modTime time.Time
	size    int64
	ino     uint64
}

type cachedConn struct {
	conn  *grpc.ClientConn
	ca    []byte
	order uint64
}

type connCache struct {
	mu    sync.Mutex
	conns map[string]cachedConn
	files map[string]cachedFile
	next  uint64
}

func fileInode(fi os.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return st.Ino
	}
	return 0
}

func (c *connCache) readCachedFile(path string, limit int64) ([]byte, error) {
	if fi, err := os.Stat(path); err == nil && fi.Mode().IsRegular() && fi.Size() <= limit {
		ino := fileInode(fi)
		c.mu.Lock()
		if entry, ok := c.files[path]; ok && entry.size == fi.Size() && entry.modTime.Equal(fi.ModTime()) && entry.ino == ino {
			data := entry.data
			c.mu.Unlock()
			return data, nil
		}
		c.mu.Unlock()
	}
	raw, fi, err := readRegularFileStat(path, limit)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if c.files == nil {
		c.files = make(map[string]cachedFile)
	}
	if len(c.files) >= maxFileCache {
		clear(c.files)
	}
	c.files[path] = cachedFile{data: raw, modTime: fi.ModTime(), size: fi.Size(), ino: fileInode(fi)}
	c.mu.Unlock()
	return raw, nil
}

func readRegularFile(path string, limit int64) ([]byte, error) {
	raw, _, err := readRegularFileStat(path, limit)
	return raw, err
}

func readRegularFileStat(path string, limit int64) ([]byte, os.FileInfo, error) {
	// Nonblocking open lets us reject FIFOs without waiting for a writer.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = f.Close() }()
	fi, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, nil, invalidArg("projected credentials must be regular files")
	}
	if fi.Size() > limit {
		return nil, nil, invalidArg("projected credential file exceeds size limit")
	}
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(raw)) > limit {
		return nil, nil, invalidArg("projected credential file exceeds size limit")
	}
	return raw, fi, nil
}

func (c *connCache) readToken(tokenFile string) (string, error) {
	raw, err := c.readCachedFile(tokenFile, maxTokenBytes)
	if err != nil {
		return "", fmt.Errorf("read projected token: %w", err)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", invalidArg("empty projected token")
	}
	return trimmed, nil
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
	ca, err := c.readCachedFile(caFile, maxCABytes)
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
