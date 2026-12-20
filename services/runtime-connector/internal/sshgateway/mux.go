package sshgateway

import (
	"cmp"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

type gwOpenResult struct {
	ok     bool
	reason uint32
	msg    string
}

type gwOutItem struct {
	op         byte
	data       []byte
	replyReqID uint32
	replyOK    bool
}

type gwPendingReq struct {
	req  *ssh.Request
	done chan struct{}
}

type gwChannel struct {
	id           uint32
	openCh       chan gwOpenResult
	outQueue     *procutil.WriteQueue[gwOutItem]
	sendWin      *protocol.SSHWindow
	mu           sync.Mutex
	pendingReqs  map[uint32]gwPendingReq
	closedCh     chan struct{}
	closeOnce    sync.Once
	remoteClosed atomic.Bool
}

func (ch *gwChannel) close() {
	ch.closeOnce.Do(func() { close(ch.closedCh); ch.outQueue.Close(); ch.sendWin.Close() })
}

func (ch *gwChannel) takePendingReq(reqID uint32) (*ssh.Request, chan struct{}) {
	ch.mu.Lock()
	e, ok := ch.pendingReqs[reqID]
	delete(ch.pendingReqs, reqID)
	ch.mu.Unlock()
	if !ok {
		return nil, nil
	}
	return e.req, e.done
}

type gatewayMux struct {
	ws         *websocket.Conn
	writeMu    sync.Mutex
	mu         sync.Mutex
	channels   map[uint32]*gwChannel
	nextChanID atomic.Uint32
	nextReqID  atomic.Uint32
	closed     bool
	done       chan struct{}
}

func newGatewayMux(ws *websocket.Conn) *gatewayMux {
	return &gatewayMux{ws: ws, channels: map[uint32]*gwChannel{}, done: make(chan struct{})}
}

func (m *gatewayMux) sendFrame(frame []byte) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	_ = m.ws.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
	return m.ws.WriteMessage(websocket.BinaryMessage, frame)
}

func (m *gatewayMux) closeAll() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	close(m.done)
	chans := slices.Collect(maps.Values(m.channels))
	clear(m.channels)
	m.mu.Unlock()
	for _, ch := range chans {
		ch.close()
	}
}

func (m *gatewayMux) readLoop() {
	for {
		mt, raw, err := m.ws.ReadMessage()
		if err != nil {
			return
		}
		if mt != websocket.BinaryMessage {
			continue
		}
		op, chanID, payload, err := protocol.DecodeSSHFrame(raw)
		if err != nil {
			return
		}
		m.mu.Lock()
		ch := m.channels[chanID]
		m.mu.Unlock()
		if ch == nil {
			continue
		}
		switch op {
		case protocol.SSHOpOpenOK:
			select {
			case ch.openCh <- gwOpenResult{ok: true}:
			default:
			}
		case protocol.SSHOpOpenErr:
			var p protocol.SSHErrorPayload
			_ = json.Unmarshal(payload, &p)
			select {
			case ch.openCh <- gwOpenResult{ok: false, reason: cmp.Or(p.Reason, protocol.SSHReasonConnectFail), msg: cmp.Or(p.Message, "workspace channel open failed")}:
			default:
			}
		case protocol.SSHOpWindow:
			if len(payload) == 4 {
				ch.sendWin.Release(int(binary.BigEndian.Uint32(payload)))
			}
		case protocol.SSHOpReply:
			var reply protocol.SSHReplyPayload
			if json.Unmarshal(payload, &reply) == nil && errors.Is(ch.outQueue.Enqueue(gwOutItem{op: op, replyReqID: reply.ReqID, replyOK: reply.OK}), procutil.ErrQueueFull) {
				return
			}
		case protocol.SSHOpData, protocol.SSHOpStderr, protocol.SSHOpEOF, protocol.SSHOpExit, protocol.SSHOpClose:
			if op == protocol.SSHOpClose {
				ch.remoteClosed.Store(true)
			}
			var copied []byte
			if len(payload) > 0 {
				copied = append([]byte(nil), payload...)
			}
			if errors.Is(ch.outQueue.Enqueue(gwOutItem{op: op, data: copied}), procutil.ErrQueueFull) {
				return
			}
		}
	}
}

func (m *gatewayMux) handleChannel(newChan ssh.NewChannel, noMoreSessions *atomic.Bool) {
	openPayload, reason, msg := parseOpenChannel(newChan, noMoreSessions)
	if reason != 0 {
		_ = newChan.Reject(reason, msg)
		return
	}
	ch := &gwChannel{
		id: m.nextChanID.Add(1), openCh: make(chan gwOpenResult, 1),
		outQueue: procutil.NewWriteQueue[gwOutItem](gwChannelQueueCap), sendWin: protocol.NewSSHWindow(protocol.SSHChannelWindow),
		pendingReqs: map[uint32]gwPendingReq{}, closedCh: make(chan struct{}),
	}
	m.mu.Lock()
	closed := m.closed
	if !closed {
		m.channels[ch.id] = ch
	}
	m.mu.Unlock()
	if closed {
		_ = newChan.Reject(ssh.ConnectionFailed, "workspace stream closed")
		return
	}
	defer func() { m.mu.Lock(); delete(m.channels, ch.id); m.mu.Unlock(); ch.close() }()
	openFrame, err := protocol.EncodeSSHJSON(protocol.SSHOpOpen, ch.id, openPayload)
	if err != nil || m.sendFrame(openFrame) != nil {
		_ = newChan.Reject(ssh.ConnectionFailed, "workspace channel open failed")
		return
	}
	var res gwOpenResult
	select {
	case res = <-ch.openCh:
	case <-m.done:
		_ = newChan.Reject(ssh.ConnectionFailed, "workspace stream closed")
		return
	}
	if !res.ok {
		_ = newChan.Reject(ssh.RejectionReason(res.reason), res.msg)
		return
	}
	clientChan, clientReqs, err := newChan.Accept()
	if err != nil {
		_ = m.sendFrame(protocol.EncodeSSHFrame(protocol.SSHOpClose, ch.id, nil))
		return
	}
	var wg sync.WaitGroup
	wg.Go(func() { m.pumpOutbound(ch, clientChan); _ = clientChan.Close(); ch.close() })
	wg.Go(func() {
		err := protocol.PumpSSHOutput(ch.sendWin, clientChan, func(chunk []byte) error {
			return m.sendFrame(protocol.EncodeSSHFrame(protocol.SSHOpData, ch.id, chunk))
		})
		if errors.Is(err, io.EOF) && !ch.remoteClosed.Load() {
			_ = m.sendFrame(protocol.EncodeSSHFrame(protocol.SSHOpEOF, ch.id, nil))
		}
	})
	wg.Go(func() {
		if openPayload.Kind == "session" {
			m.pumpSessionRequests(ch, clientReqs)
		} else {
			ssh.DiscardRequests(clientReqs)
		}
		if !ch.remoteClosed.Load() {
			_ = m.sendFrame(protocol.EncodeSSHFrame(protocol.SSHOpClose, ch.id, nil))
		}
		ch.close()
	})
	wg.Wait()
	_ = clientChan.Close()
}

func (m *gatewayMux) pumpOutbound(ch *gwChannel, clientChan ssh.Channel) {
	consumed := 0
	for {
		item, ok := ch.outQueue.Pop()
		if !ok {
			return
		}
		switch item.op {
		case protocol.SSHOpReply:
			if req, doneCh := ch.takePendingReq(item.replyReqID); req != nil {
				_ = req.Reply(item.replyOK, nil)
				close(doneCh)
			}
		case protocol.SSHOpData, protocol.SSHOpStderr:
			var w io.Writer = clientChan
			if item.op == protocol.SSHOpStderr {
				w = clientChan.Stderr()
			}
			if _, err := w.Write(item.data); err != nil {
				return
			}
			if consumed += protocol.SSHDataCharge(len(item.data)); consumed >= protocol.SSHWindowRefillAt {
				if m.sendFrame(protocol.EncodeSSHUint32(protocol.SSHOpWindow, ch.id, uint32(consumed))) != nil {
					return
				}
				consumed = 0
			}
		case protocol.SSHOpExit:
			if len(item.data) == 4 {
				_, _ = clientChan.SendRequest("exit-status", false, item.data)
			}
		case protocol.SSHOpEOF:
			_ = clientChan.CloseWrite()
		case protocol.SSHOpClose:
			return
		}
	}
}

func (m *gatewayMux) pumpSessionRequests(ch *gwChannel, requests <-chan *ssh.Request) {
	failPending := func(reqID uint32) {
		if req, _ := ch.takePendingReq(reqID); req != nil {
			_ = req.Reply(false, nil)
		}
	}
	for req := range requests {
		payload, ok := parseSessionRequest(req)
		if !ok {
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
			continue
		}
		var doneCh chan struct{}
		if req.WantReply {
			payload.ReqID, doneCh = m.nextReqID.Add(1), make(chan struct{})
			ch.mu.Lock()
			ch.pendingReqs[payload.ReqID] = gwPendingReq{req: req, done: doneCh}
			ch.mu.Unlock()
		}
		frame, err := protocol.EncodeSSHJSON(protocol.SSHOpRequest, ch.id, payload)
		if err != nil || m.sendFrame(frame) != nil {
			if req.WantReply {
				failPending(payload.ReqID)
			}
			return
		}
		if req.WantReply {
			select {
			case <-doneCh:
			case <-ch.closedCh:
				failPending(payload.ReqID)
				return
			case <-m.done:
				failPending(payload.ReqID)
				return
			}
		}
	}
}

func parseOpenChannel(newChan ssh.NewChannel, noMoreSessions *atomic.Bool) (protocol.SSHOpenPayload, ssh.RejectionReason, string) {
	switch newChan.ChannelType() {
	case "session":
		if noMoreSessions.Load() {
			return protocol.SSHOpenPayload{}, ssh.Prohibited, "no more sessions"
		}
		return protocol.SSHOpenPayload{Kind: "session"}, 0, ""
	case "direct-tcpip":
		var req struct {
			DestHost string
			DestPort uint32
			OrigHost string
			OrigPort uint32
		}
		if ssh.Unmarshal(newChan.ExtraData(), &req) != nil {
			return protocol.SSHOpenPayload{}, ssh.Prohibited, "invalid direct-tcpip payload"
		}
		if !protocol.SSHLoopbackTarget(req.DestHost, req.DestPort) {
			return protocol.SSHOpenPayload{}, ssh.Prohibited, "port forwarding is restricted to loopback addresses"
		}
		return protocol.SSHOpenPayload{Kind: "direct-tcpip", Host: req.DestHost, Port: uint16(req.DestPort)}, 0, ""
	default:
		return protocol.SSHOpenPayload{}, ssh.UnknownChannelType, "unsupported channel type"
	}
}

func parseSessionRequest(req *ssh.Request) (protocol.SSHRequestPayload, bool) {
	switch req.Type {
	case "pty-req":
		var p struct {
			Term                      string
			Cols, Rows, Width, Height uint32
			Modes                     string
		}
		if ssh.Unmarshal(req.Payload, &p) == nil {
			return protocol.SSHRequestPayload{Type: "pty-req", Term: p.Term, Cols: p.Cols, Rows: p.Rows}, true
		}
	case "window-change":
		var p struct{ Cols, Rows, Width, Height uint32 }
		if ssh.Unmarshal(req.Payload, &p) == nil {
			return protocol.SSHRequestPayload{Type: "window-change", Cols: p.Cols, Rows: p.Rows}, true
		}
	case "env":
		var p struct{ Name, Value string }
		if ssh.Unmarshal(req.Payload, &p) == nil {
			return protocol.SSHRequestPayload{Type: "env", Name: p.Name, Value: p.Value}, true
		}
	case "shell":
		return protocol.SSHRequestPayload{Type: "shell"}, true
	case "exec":
		var p struct{ Command string }
		if ssh.Unmarshal(req.Payload, &p) == nil {
			return protocol.SSHRequestPayload{Type: "exec", Command: p.Command}, true
		}
	case "subsystem":
		var p struct{ Name string }
		if ssh.Unmarshal(req.Payload, &p) == nil {
			return protocol.SSHRequestPayload{Type: "subsystem", Name: p.Name}, true
		}
	}
	return protocol.SSHRequestPayload{}, false
}
