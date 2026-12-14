package sshserver

import (
	"context"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/crypto/ssh"
)

type directTCPIPRequest struct {
	DestHost string
	DestPort uint32
	OrigHost string
	OrigPort uint32
}

func handleDirectTCPIP(ctx context.Context, newChannel ssh.NewChannel) {
	var req directTCPIPRequest
	if err := ssh.Unmarshal(newChannel.ExtraData(), &req); err != nil {
		_ = newChannel.Reject(ssh.Prohibited, "invalid direct-tcpip payload")
		return
	}
	if !isLoopbackHost(req.DestHost) || req.DestPort == 0 || req.DestPort > 65535 {
		_ = newChannel.Reject(ssh.Prohibited, "port forwarding is restricted to loopback addresses")
		return
	}
	dialer := net.Dialer{Timeout: sshDialTimeout}
	target, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(req.DestHost, strconv.Itoa(int(req.DestPort))))
	if err != nil {
		_ = newChannel.Reject(ssh.ConnectionFailed, "loopback connection failed")
		return
	}
	channel, requests, err := newChannel.Accept()
	if err != nil {
		_ = target.Close()
		return
	}
	go func() {
		for req := range requests {
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}()

	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = target.Close()
			_ = channel.Close()
		case <-done:
		}
	}()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(target, channel)
		if tcpConn, ok := target.(*net.TCPConn); ok {
			_ = tcpConn.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(channel, target)
		_ = channel.CloseWrite()
	}()
	wg.Wait()
	close(done)
	_ = target.Close()
	_ = channel.Close()
}

func isLoopbackHost(host string) bool {
	trimmed := strings.TrimSpace(strings.ToLower(host))
	if trimmed == "localhost" {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}
