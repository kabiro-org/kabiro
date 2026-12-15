package main

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

const (
	maxCachedConns = 16
	fileCacheTTL   = 5 * time.Second
)

type cachedConn struct {
	key      string
	caMtime  time.Time
	caSize   int64
	lastUsed time.Time
	conn     *grpc.ClientConn
	refs     int
	retired  bool
}

type cachedToken struct {
	value    string
	mtime    time.Time
	size     int64
	loadedAt time.Time
}

type connCache struct {
	mu       sync.Mutex
	conns    map[string]*cachedConn
	tokens   map[string]cachedToken
	now      func() time.Time
	readFile func(string) ([]byte, error)
}

func (c *connCache) currentTime() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *connCache) readBytes(path string) ([]byte, error) {
	if c.readFile != nil {
		return c.readFile(path)
	}
	return os.ReadFile(path)
}

func (c *connCache) readToken(tokenFile string) (string, error) {
	info, err := os.Stat(tokenFile)
	if err != nil {
		return "", fmt.Errorf("read projected token: %w", err)
	}
	now := c.currentTime()
	c.mu.Lock()
	if entry, ok := c.tokens[tokenFile]; ok && entry.mtime.Equal(info.ModTime()) && entry.size == info.Size() && now.Sub(entry.loadedAt) < fileCacheTTL {
		c.mu.Unlock()
		return entry.value, nil
	}
	c.mu.Unlock()

	raw, err := c.readBytes(tokenFile)
	if err != nil {
		return "", fmt.Errorf("read projected token: %w", err)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", invalidArg("empty projected token")
	}
	c.mu.Lock()
	if c.tokens == nil {
		c.tokens = make(map[string]cachedToken)
	} else if _, exists := c.tokens[tokenFile]; !exists && len(c.tokens) >= maxCachedConns {
		clear(c.tokens)
	}
	c.tokens[tokenFile] = cachedToken{
		value:    trimmed,
		mtime:    info.ModTime(),
		size:     info.Size(),
		loadedAt: now,
	}
	c.mu.Unlock()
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

func (c *connCache) acquire(endpoint, serverName, caFile string) (*grpc.ClientConn, func(), error) {
	info, err := os.Stat(caFile)
	if err != nil {
		return nil, nil, fmt.Errorf("read serving CA: %w", err)
	}
	key := endpoint + "\x00" + serverName + "\x00" + caFile
	now := c.currentTime()
	c.mu.Lock()
	if cur := c.conns[key]; cur != nil && cur.caMtime.Equal(info.ModTime()) && cur.caSize == info.Size() {
		cur.refs++
		cur.lastUsed = now
		conn := cur.conn
		c.mu.Unlock()
		return conn, c.releaser(cur), nil
	}
	c.mu.Unlock()

	ca, err := c.readBytes(caFile)
	if err != nil {
		return nil, nil, fmt.Errorf("read serving CA: %w", err)
	}
	conn, err := dialSubstrateClient(endpoint, serverName, ca)
	if err != nil {
		return nil, nil, err
	}

	c.mu.Lock()
	if cur := c.conns[key]; cur != nil && cur.caMtime.Equal(info.ModTime()) && cur.caSize == info.Size() {
		cur.refs++
		cur.lastUsed = now
		reused := cur.conn
		c.mu.Unlock()
		_ = conn.Close()
		return reused, c.releaser(cur), nil
	}
	if c.conns == nil {
		c.conns = make(map[string]*cachedConn)
	}
	var toClose []*grpc.ClientConn
	if old := c.conns[key]; old != nil {
		old.retired = true
		if old.refs == 0 {
			toClose = append(toClose, old.conn)
		}
	} else if len(c.conns) >= maxCachedConns {
		var victim *cachedConn
		for _, candidate := range c.conns {
			if candidate.refs == 0 && (victim == nil || candidate.lastUsed.Before(victim.lastUsed)) {
				victim = candidate
			}
		}
		if victim != nil {
			victim.retired = true
			delete(c.conns, victim.key)
			toClose = append(toClose, victim.conn)
		}
	}
	entry := &cachedConn{
		key:      key,
		caMtime:  info.ModTime(),
		caSize:   info.Size(),
		lastUsed: now,
		conn:     conn,
		refs:     1,
	}
	c.conns[key] = entry
	c.mu.Unlock()
	for _, stale := range toClose {
		_ = stale.Close()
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
	toClose := make([]*grpc.ClientConn, 0, len(c.conns))
	for _, old := range c.conns {
		old.retired = true
		if old.refs == 0 {
			toClose = append(toClose, old.conn)
		}
	}
	c.conns = nil
	c.tokens = nil
	c.mu.Unlock()
	for _, stale := range toClose {
		_ = stale.Close()
	}
}
