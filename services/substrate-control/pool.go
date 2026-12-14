package main

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"os"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

type cachedConn struct {
	key     string
	caMtime time.Time
	caSize  int64
	conn    *grpc.ClientConn
	refs    int
	retired bool
}

type connCache struct {
	mu      sync.Mutex
	current *cachedConn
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

func (c *connCache) acquire(endpoint, serverName, caFile string) (*grpc.ClientConn, func(), error) {
	info, err := os.Stat(caFile)
	if err != nil {
		return nil, nil, fmt.Errorf("read serving CA: %w", err)
	}
	key := endpoint + "\x00" + serverName + "\x00" + caFile
	c.mu.Lock()
	if cur := c.current; cur != nil && cur.key == key && cur.caMtime.Equal(info.ModTime()) && cur.caSize == info.Size() {
		cur.refs++
		conn := cur.conn
		c.mu.Unlock()
		return conn, c.releaser(cur), nil
	}
	ca, err := os.ReadFile(caFile)
	if err != nil {
		c.mu.Unlock()
		return nil, nil, fmt.Errorf("read serving CA: %w", err)
	}
	conn, err := dialSubstrateClient(endpoint, serverName, ca)
	if err != nil {
		c.mu.Unlock()
		return nil, nil, err
	}
	var toClose *grpc.ClientConn
	if old := c.current; old != nil {
		old.retired = true
		if old.refs == 0 {
			toClose = old.conn
		}
	}
	entry := &cachedConn{
		key:     key,
		caMtime: info.ModTime(),
		caSize:  info.Size(),
		conn:    conn,
		refs:    1,
	}
	c.current = entry
	c.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
	return conn, c.releaser(entry), nil
}

func (c *connCache) releaser(entry *cachedConn) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			entry.refs--
			var toClose *grpc.ClientConn
			if entry.retired && entry.refs == 0 {
				toClose = entry.conn
			}
			c.mu.Unlock()
			if toClose != nil {
				_ = toClose.Close()
			}
		})
	}
}

func (c *connCache) close() {
	c.mu.Lock()
	var toClose *grpc.ClientConn
	if old := c.current; old != nil {
		old.retired = true
		c.current = nil
		if old.refs == 0 {
			toClose = old.conn
		}
	}
	c.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
}
