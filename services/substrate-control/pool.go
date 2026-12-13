package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"sync"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

type pooledConn struct {
	caHash  [32]byte
	conn    *grpc.ClientConn
	active  int
	retired bool
}

type dialCall struct {
	done chan struct{}
	err  error
}

type connPool struct {
	mu      sync.Mutex
	conns   map[string]*pooledConn
	dialing map[string]*dialCall
}

func newConnPool() *connPool {
	return &connPool{
		conns:   make(map[string]*pooledConn),
		dialing: make(map[string]*dialCall),
	}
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

func (p *connPool) acquire(endpoint, serverName, caFile string, ca []byte) (*pooledConn, error) {
	hash := sha256.Sum256(ca)
	key := endpoint + "\x00" + serverName + "\x00" + caFile
	dialKey := key + "\x00" + string(hash[:])
	for {
		var retireNow *grpc.ClientConn
		p.mu.Lock()
		if existing, ok := p.conns[key]; ok {
			if existing.caHash == hash {
				existing.active++
				p.mu.Unlock()
				return existing, nil
			}
			// CA rotated on disk: retire the old entry from the pool without
			// dropping in-flight RPCs; release() closes it once active hits 0.
			delete(p.conns, key)
			existing.retired = true
			if existing.active == 0 {
				retireNow = existing.conn
			}
		}
		if inflight, ok := p.dialing[dialKey]; ok {
			p.mu.Unlock()
			if retireNow != nil {
				_ = retireNow.Close()
			}
			<-inflight.done
			if inflight.err != nil {
				return nil, inflight.err
			}
			continue
		}
		if p.dialing == nil {
			p.dialing = make(map[string]*dialCall)
		}
		call := &dialCall{done: make(chan struct{})}
		p.dialing[dialKey] = call
		p.mu.Unlock()
		if retireNow != nil {
			_ = retireNow.Close()
		}

		conn, err := dialSubstrateClient(endpoint, serverName, ca)
		if err != nil {
			p.mu.Lock()
			call.err = err
			delete(p.dialing, dialKey)
			close(call.done)
			p.mu.Unlock()
			return nil, err
		}

		p.mu.Lock()
		if existing, ok := p.conns[key]; ok && existing.caHash == hash {
			existing.active++
			delete(p.dialing, dialKey)
			close(call.done)
			p.mu.Unlock()
			_ = conn.Close()
			return existing, nil
		}
		var replaceClose *grpc.ClientConn
		if existing, ok := p.conns[key]; ok {
			delete(p.conns, key)
			existing.retired = true
			if existing.active == 0 {
				replaceClose = existing.conn
			}
		}
		entry := &pooledConn{caHash: hash, conn: conn, active: 1}
		p.conns[key] = entry
		delete(p.dialing, dialKey)
		close(call.done)
		p.mu.Unlock()
		if replaceClose != nil {
			_ = replaceClose.Close()
		}
		return entry, nil
	}
}

func (p *connPool) release(entry *pooledConn) {
	var closeConn *grpc.ClientConn
	p.mu.Lock()
	entry.active--
	if entry.active == 0 && entry.retired {
		closeConn = entry.conn
	}
	p.mu.Unlock()
	if closeConn != nil {
		_ = closeConn.Close()
	}
}

func (p *connPool) closeAll() {
	var toClose []*grpc.ClientConn
	p.mu.Lock()
	for k, entry := range p.conns {
		delete(p.conns, k)
		entry.retired = true
		if entry.active == 0 {
			toClose = append(toClose, entry.conn)
		}
	}
	p.mu.Unlock()
	for _, conn := range toClose {
		_ = conn.Close()
	}
}
