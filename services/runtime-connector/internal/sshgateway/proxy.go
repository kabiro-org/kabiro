package sshgateway

import (
	"errors"
	"io"
	"sync"

	"golang.org/x/crypto/ssh"
)

func proxyGlobalRequests(requests <-chan *ssh.Request, backend *ssh.Client) {
	for req := range requests {
		var ok bool
		var payload []byte
		if req.Type == "keepalive@openssh.com" || req.Type == "no-more-sessions@openssh.com" {
			var err error
			ok, payload, err = backend.SendRequest(req.Type, req.WantReply, req.Payload)
			ok = err == nil && ok
		}
		if req.WantReply {
			_ = req.Reply(ok, payload)
		}
	}
}

func forwardChannelRequests(requests <-chan *ssh.Request, dst ssh.Channel) {
	for req := range requests {
		ok, err := dst.SendRequest(req.Type, req.WantReply, req.Payload)
		if req.WantReply {
			_ = req.Reply(err == nil && ok, nil)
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

	var backendWG, allWG sync.WaitGroup
	runBackend := func(fn func()) {
		backendWG.Add(1)
		allWG.Go(func() {
			defer backendWG.Done()
			fn()
		})
	}

	// Client -> backend channel requests & stdin.
	allWG.Go(func() {
		forwardChannelRequests(clientReqs, backendChan)
		_ = backendChan.Close()
	})
	allWG.Go(func() {
		_, _ = io.Copy(backendChan, clientChan)
		_ = backendChan.CloseWrite()
	})

	// Backend -> client channel requests, stdout & stderr.
	runBackend(func() { forwardChannelRequests(backendReqs, clientChan) })
	runBackend(func() { _, _ = io.Copy(clientChan, backendChan) })
	runBackend(func() { _, _ = io.Copy(clientChan.Stderr(), backendChan.Stderr()) })

	backendWG.Wait()
	_ = clientChan.CloseWrite()
	_ = clientChan.Close()
	_ = backendChan.Close()
	allWG.Wait()
}
