package sshgateway

import (
	"errors"
	"io"
	"sync"

	"golang.org/x/crypto/ssh"
)

func proxyGlobalRequests(requests <-chan *ssh.Request, backend *ssh.Client) {
	for req := range requests {
		switch req.Type {
		case "keepalive@openssh.com", "no-more-sessions@openssh.com":
			ok, payload, err := backend.SendRequest(req.Type, req.WantReply, req.Payload)
			if req.WantReply {
				_ = req.Reply(err == nil && ok, payload)
			}
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

func proxyChannel(clientNewChannel ssh.NewChannel, backend *ssh.Client) {
	backendChan, backendReqs, err := backend.OpenChannel(clientNewChannel.ChannelType(), clientNewChannel.ExtraData())
	if err != nil {
		var openErr *ssh.OpenChannelError
		if errors.As(err, &openErr) {
			_ = clientNewChannel.Reject(openErr.Reason, openErr.Message)
		} else {
			_ = clientNewChannel.Reject(ssh.ConnectionFailed, "workspace channel open failed")
		}
		return
	}
	clientChan, clientReqs, err := clientNewChannel.Accept()
	if err != nil {
		_ = backendChan.Close()
		return
	}

	var backendWG sync.WaitGroup
	var allWG sync.WaitGroup
	backendWG.Add(3)
	allWG.Add(5)

	// Forward client -> backend channel requests (pty-req, window-change, env, shell, exec, subsystem, signal).
	go func() {
		defer allWG.Done()
		for req := range clientReqs {
			ok, reqErr := backendChan.SendRequest(req.Type, req.WantReply, req.Payload)
			if req.WantReply {
				_ = req.Reply(reqErr == nil && ok, nil)
			}
		}
		_ = backendChan.Close()
	}()

	// Forward backend -> client channel requests (exit-status, exit-signal).
	go func() {
		defer backendWG.Done()
		defer allWG.Done()
		for req := range backendReqs {
			ok, reqErr := clientChan.SendRequest(req.Type, req.WantReply, req.Payload)
			if req.WantReply {
				_ = req.Reply(reqErr == nil && ok, nil)
			}
		}
	}()

	// Client stdin -> backend stdin.
	go func() {
		defer allWG.Done()
		_, _ = io.Copy(backendChan, clientChan)
		_ = backendChan.CloseWrite()
	}()

	// Backend stdout -> client stdout.
	go func() {
		defer backendWG.Done()
		defer allWG.Done()
		_, _ = io.Copy(clientChan, backendChan)
		_ = clientChan.CloseWrite()
	}()

	// Backend stderr -> client stderr.
	go func() {
		defer backendWG.Done()
		defer allWG.Done()
		_, _ = io.Copy(clientChan.Stderr(), backendChan.Stderr())
	}()

	backendWG.Wait()
	_ = clientChan.Close()
	_ = backendChan.Close()
	allWG.Wait()
}
