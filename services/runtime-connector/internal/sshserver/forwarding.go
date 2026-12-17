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

func handleDirectTCPIP(ctx context.Context, newChannel ssh.NewChannel) {
	var req struct {
		DestHost string
		DestPort uint32
		OrigHost string
		OrigPort uint32
	}
	if err := ssh.Unmarshal(newChannel.ExtraData(), &req); err != nil {
		_ = newChannel.Reject(ssh.Prohibited, "invalid direct-tcpip payload")
		return
	}
	if !isLoopbackHost(req.DestHost) || req.DestPort == 0 || req.DestPort > 65535 {
		_ = newChannel.Reject(ssh.Prohibited, "port forwarding is restricted to loopback addresses")
		return
	}
	target, err := (&net.Dialer{Timeout: sshDialTimeout}).DialContext(ctx, "tcp", net.JoinHostPort(req.DestHost, strconv.Itoa(int(req.DestPort))))
	if err != nil {
		_ = newChannel.Reject(ssh.ConnectionFailed, "loopback connection failed")
		return
	}
	channel, requests, err := newChannel.Accept()
	if err != nil {
		_ = target.Close()
		return
	}
	go ssh.DiscardRequests(requests)
	stopCancel := context.AfterFunc(ctx, func() {
		_ = target.Close()
		_ = channel.Close()
	})
	defer stopCancel()

	var wg sync.WaitGroup
	wg.Go(func() {
		_, _ = io.Copy(target, channel)
		if tcpConn, ok := target.(*net.TCPConn); ok {
			_ = tcpConn.CloseWrite()
		}
	})
	wg.Go(func() {
		_, _ = io.Copy(channel, target)
		_ = channel.CloseWrite()
	})
	wg.Wait()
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
