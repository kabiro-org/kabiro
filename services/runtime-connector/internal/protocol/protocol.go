package protocol

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
)

var ErrResponseTooLarge = errors.New("channel response exceeded limit")

const (
	BinaryOpStreamData       byte = 0x01
	BinaryOpWebSocketMessage byte = 0x02
	BinaryOpBrowserAppData   byte = 0x02
	BinaryOpBrowserAppSocket byte = 0x03
	BinaryOpProcessOutput    byte = 0x04
	BinaryFlagWSText         byte = 0x00
	BinaryFlagWSBinary       byte = 0x01

	ConnectorProtocol        = "kabiro-runtime-connector-v1"
	MaxMessageBytes          = 8 << 20
	MaxControlBytes          = 12 << 20
	MaxResponseBytes         = 34 << 20
	MaxResponseCookies       = 128
	MaxResponseCookieBytes   = 64 << 10
	MaxAppAuthorizationBytes = 16 << 10

	SSHOpOpen            byte   = 0x01
	SSHOpOpenOK          byte   = 0x02
	SSHOpOpenErr         byte   = 0x03
	SSHOpRequest         byte   = 0x04
	SSHOpReply           byte   = 0x05
	SSHOpData            byte   = 0x06
	SSHOpStderr          byte   = 0x07
	SSHOpEOF             byte   = 0x08
	SSHOpClose           byte   = 0x09
	SSHOpExit            byte   = 0x0A
	SSHOpWindow          byte   = 0x0B
	SSHChannelWindow            = 1 << 20
	SSHWindowMinCharge          = 1 << 10
	SSHWindowRefillAt           = 256 << 10
	SSHDataChunkBytes           = 32 << 10
	SSHReasonProhibited  uint32 = 1
	SSHReasonConnectFail uint32 = 2
	SSHReasonUnknownType uint32 = 3
	SSHReasonResource    uint32 = 4
)

type BinarySender func(opcode, flags byte, streamID string, payload []byte) error

func DecodeStrictJSON[T any](r io.Reader) (T, error) {
	var v T
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&v); err != nil {
		return v, err
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		return v, errors.New("trailing JSON data")
	}
	return v, nil
}

func NewUUID() (string, error) {
	var v [16]byte
	if _, err := rand.Read(v[:]); err != nil {
		return "", err
	}
	v[6], v[8] = v[6]&0x0f|0x40, v[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", v[:4], v[4:6], v[6:8], v[8:10], v[10:]), nil
}

func WriteChunks(data []byte, chunkSize int, emit func([]byte) error) (int, error) {
	written := 0
	for len(data) > 0 {
		n := min(len(data), chunkSize)
		if err := emit(data[:n]); err != nil {
			return written, err
		}
		written, data = written+n, data[n:]
	}
	return written, nil
}

func StreamChunks(r io.Reader, chunkSize int, maxBytes int64, emit func([]byte) error) error {
	if maxBytes > 0 {
		r = io.LimitReader(r, maxBytes+1)
	}
	buf := make([]byte, chunkSize)
	var total int64
	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			if maxBytes > 0 {
				if total += int64(n); total > maxBytes {
					return ErrResponseTooLarge
				}
			}
			if err := emit(buf[:n]); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func EncodeBinaryStreamFrame(op byte, id string, payload []byte) ([]byte, error) {
	if len(id) == 0 || len(id) > 255 {
		return nil, errors.New("invalid binary frame stream id")
	}
	buf := make([]byte, 2+len(id)+len(payload))
	buf[0], buf[1] = op, byte(len(id))
	copy(buf[2:], id)
	copy(buf[2+len(id):], payload)
	return buf, nil
}

func EncodeBinarySocketFrame(op, flags byte, id string, payload []byte) ([]byte, error) {
	if len(id) == 0 || len(id) > 255 {
		return nil, errors.New("invalid binary frame stream id")
	}
	if flags != BinaryFlagWSText && flags != BinaryFlagWSBinary {
		return nil, errors.New("invalid binary websocket flags")
	}
	buf := make([]byte, 3+len(id)+len(payload))
	buf[0], buf[1], buf[2] = op, flags, byte(len(id))
	copy(buf[3:], id)
	copy(buf[3+len(id):], payload)
	return buf, nil
}

func DecodeBinaryStreamFrame(raw []byte) (string, []byte, error) {
	if len(raw) < 2 {
		return "", nil, errors.New("binary frame too short")
	}
	idLen := int(raw[1])
	if idLen == 0 || 2+idLen > len(raw) {
		return "", nil, errors.New("invalid binary stream-data frame")
	}
	return string(raw[2 : 2+idLen]), raw[2+idLen:], nil
}

func DecodeBinarySocketFrame(raw []byte) (byte, string, []byte, error) {
	if len(raw) < 3 {
		return 0, "", nil, errors.New("binary websocket-message frame too short")
	}
	flags, idLen := raw[1], int(raw[2])
	if (flags != BinaryFlagWSText && flags != BinaryFlagWSBinary) || idLen == 0 || 3+idLen > len(raw) {
		return 0, "", nil, errors.New("invalid binary websocket-message frame")
	}
	return flags, string(raw[3 : 3+idLen]), raw[3+idLen:], nil
}

func EncodeBinaryFrame(op, flags byte, id string, payload []byte) ([]byte, error) {
	switch op {
	case BinaryOpStreamData, BinaryOpProcessOutput:
		return EncodeBinaryStreamFrame(op, id, payload)
	case BinaryOpWebSocketMessage:
		return EncodeBinarySocketFrame(op, flags, id, payload)
	default:
		return nil, fmt.Errorf("unknown binary frame opcode: 0x%02x", op)
	}
}

func DecodeBinaryFrame(raw []byte) (Message, error) {
	if len(raw) < 2 {
		return Message{}, errors.New("binary frame too short")
	}
	switch raw[0] {
	case BinaryOpStreamData:
		id, payload, err := DecodeBinaryStreamFrame(raw)
		if err != nil {
			return Message{}, err
		}
		return Message{Type: "stream-data", StreamID: id, RawData: payload}, nil
	case BinaryOpProcessOutput:
		id, payload, err := DecodeBinaryStreamFrame(raw)
		if err != nil {
			return Message{}, err
		}
		return Message{Type: "process-output", Process: id, RawData: payload}, nil
	case BinaryOpWebSocketMessage:
		flags, id, payload, err := DecodeBinarySocketFrame(raw)
		if err != nil {
			return Message{}, err
		}
		mt := 1
		if flags == BinaryFlagWSBinary {
			mt = 2
		}
		return Message{Type: "websocket-message", StreamID: id, MessageType: mt, RawData: payload}, nil
	default:
		return Message{}, fmt.Errorf("unknown binary frame opcode: 0x%02x", raw[0])
	}
}

type Message struct {
	Type             string            `json:"type"`
	Role             string            `json:"role,omitempty"`
	AttemptID        string            `json:"runtimeAttemptId,omitempty"`
	Generation       uint64            `json:"generation,omitempty"`
	Phase            string            `json:"phase,omitempty"`
	Process          string            `json:"process,omitempty"`
	ProcessLabel     string            `json:"processLabel,omitempty"`
	ProcessState     string            `json:"processState,omitempty"`
	StartedAt        string            `json:"startedAt,omitempty"`
	ExitCode         *int              `json:"exitCode,omitempty"`
	TerminalID       string            `json:"terminalId,omitempty"`
	TerminalCount    *int              `json:"terminalCount,omitempty"`
	TerminalBusy     *int              `json:"terminalBusy,omitempty"`
	TerminalRevision *uint64           `json:"terminalRevision,omitempty"`
	CommandCount     *int              `json:"commandCount,omitempty"`
	Channels         []Channel         `json:"channels,omitempty"`
	StreamID         string            `json:"streamId,omitempty"`
	Channel          string            `json:"channel,omitempty"`
	Method           string            `json:"method,omitempty"`
	Path             string            `json:"path,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	Cookies          []string          `json:"cookies,omitempty"`
	AppAuthorization string            `json:"appAuthorization,omitempty"`
	Status           int               `json:"status,omitempty"`
	BodyStream       bool              `json:"bodyStream,omitempty"`
	Data             string            `json:"data,omitempty"`
	RawData          []byte            `json:"-"`
	MessageType      int               `json:"messageType,omitempty"`
	Protocol         string            `json:"protocol,omitempty"`
	Error            string            `json:"error,omitempty"`
	OperationID      string            `json:"operationId,omitempty"`
	Action           string            `json:"action,omitempty"`
	Branch           string            `json:"branch,omitempty"`
	ExpectedSHA      string            `json:"expectedSha,omitempty"`
	MergeParentSHA   string            `json:"mergeParentSha,omitempty"`
	CommitSHA        string            `json:"commitSha,omitempty"`
	RepositoryURL    string            `json:"repositoryURL,omitempty"`
	RemoteSHA        string            `json:"remoteSha,omitempty"`
	CommitMessage    string            `json:"commitMessage,omitempty"`
	AuthorName       string            `json:"authorName,omitempty"`
	AuthorEmail      string            `json:"authorEmail,omitempty"`
	Username         string            `json:"username,omitempty"`
	Password         string            `json:"password,omitempty"`
}

func (m Message) PayloadBytes() ([]byte, error) {
	if m.RawData != nil {
		return m.RawData, nil
	}
	return base64.StdEncoding.DecodeString(m.Data)
}

type CommandRequest struct {
	ID      string            `json:"id"`
	Digest  string            `json:"digest"`
	Command string            `json:"command"`
	Cwd     string            `json:"cwd,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

type CommandRead struct {
	ID     string `json:"id"`
	Stdout uint64 `json:"stdout,omitempty"`
	Stderr uint64 `json:"stderr,omitempty"`
}

type CommandView struct {
	ID          string `json:"id"`
	Digest      string `json:"digest"`
	State       string `json:"state"`
	PID         int    `json:"pid,omitempty"`
	StartedAt   string `json:"startedAt,omitempty"`
	CompletedAt string `json:"completedAt,omitempty"`
	ExitCode    *int   `json:"exitCode,omitempty"`
	Stdout      []byte `json:"stdout,omitempty"`
	Stderr      []byte `json:"stderr,omitempty"`
	StdoutFrom  uint64 `json:"stdoutFrom"`
	StderrFrom  uint64 `json:"stderrFrom"`
	StdoutNext  uint64 `json:"stdoutNext"`
	StderrNext  uint64 `json:"stderrNext"`
	OutputLost  bool   `json:"outputLost"`
}

func ErrorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func ValidAppAuthorization(v string) bool {
	if len(v) > MaxAppAuthorizationBytes {
		return false
	}
	for _, c := range v {
		if c < 0x20 || c == 0x7f || c > 0xff {
			return false
		}
	}
	return true
}

func ValidResponseCookies(cookies []string) bool {
	if len(cookies) > MaxResponseCookies {
		return false
	}
	total := 0
	for _, c := range cookies {
		if total += len(c); c == "" || total > MaxResponseCookieBytes {
			return false
		}
		for _, ch := range c {
			if (ch < 0x20 && ch != '\t') || ch == 0x7f {
				return false
			}
		}
	}
	return true
}

func FlattenHeaders(headers http.Header) map[string]string {
	res := make(map[string]string, len(headers))
	for k, v := range headers {
		if len(v) > 0 {
			res[k] = v[0]
		}
	}
	return res
}

func ValidCommitSHA(v string) bool {
	if len(v) != 40 && len(v) != 64 {
		return false
	}
	for _, c := range v {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

type SSHOpenPayload struct {
	Kind string `json:"kind"`
	Host string `json:"host,omitempty"`
	Port uint16 `json:"port,omitempty"`
}

type SSHErrorPayload struct {
	Reason  uint32 `json:"reason"`
	Message string `json:"message"`
}

type SSHRequestPayload struct {
	ReqID   uint32 `json:"reqId,omitempty"`
	Type    string `json:"type"`
	Term    string `json:"term,omitempty"`
	Cols    uint32 `json:"cols,omitempty"`
	Rows    uint32 `json:"rows,omitempty"`
	Name    string `json:"name,omitempty"`
	Value   string `json:"value,omitempty"`
	Command string `json:"command,omitempty"`
}

type SSHReplyPayload struct {
	ReqID uint32 `json:"reqId"`
	OK    bool   `json:"ok"`
}

func EncodeSSHFrame(op byte, chanID uint32, payload []byte) []byte {
	buf := make([]byte, 5+len(payload))
	buf[0] = op
	binary.BigEndian.PutUint32(buf[1:5], chanID)
	copy(buf[5:], payload)
	return buf
}

func EncodeSSHJSON(op byte, chanID uint32, v any) ([]byte, error) {
	payload, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return EncodeSSHFrame(op, chanID, payload), nil
}

func EncodeSSHUint32(op byte, chanID, v uint32) []byte {
	var raw [4]byte
	binary.BigEndian.PutUint32(raw[:], v)
	return EncodeSSHFrame(op, chanID, raw[:])
}

func DecodeSSHFrame(raw []byte) (byte, uint32, []byte, error) {
	if len(raw) < 5 {
		return 0, 0, nil, errors.New("SSH mux frame too short")
	}
	return raw[0], binary.BigEndian.Uint32(raw[1:5]), raw[5:], nil
}

func SSHLoopbackTarget(host string, port uint32) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	ip := net.ParseIP(h)
	return (h == "localhost" || (ip != nil && ip.IsLoopback())) && port > 0 && port <= 65535
}

func SSHDataCharge(n int) int { return max(n, SSHWindowMinCharge) }

type SSHWindow struct {
	mu     sync.Mutex
	cond   *sync.Cond
	avail  int
	closed bool
}

func NewSSHWindow(initial int) *SSHWindow {
	w := &SSHWindow{avail: initial}
	w.cond = sync.NewCond(&w.mu)
	return w
}

func (w *SSHWindow) Reserve(maxBytes int) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	for !w.closed && w.avail < SSHWindowMinCharge {
		w.cond.Wait()
	}
	if w.closed {
		return 0
	}
	grant := min(w.avail, maxBytes)
	w.avail -= grant
	return grant
}

func (w *SSHWindow) Release(delta int) {
	if delta <= 0 {
		return
	}
	w.mu.Lock()
	w.avail = min(w.avail+delta, SSHChannelWindow*2)
	w.cond.Broadcast()
	w.mu.Unlock()
}

func (w *SSHWindow) Close() {
	w.mu.Lock()
	w.closed = true
	w.cond.Broadcast()
	w.mu.Unlock()
}

func PumpSSHOutput(win *SSHWindow, r io.Reader, emit func([]byte) error) error {
	buf := make([]byte, SSHDataChunkBytes)
	for {
		grant := win.Reserve(len(buf))
		if grant == 0 {
			return nil
		}
		n, err := r.Read(buf[:grant])
		if n > 0 {
			win.Release(grant - SSHDataCharge(n))
			if sendErr := emit(buf[:n]); sendErr != nil {
				return sendErr
			}
		} else {
			win.Release(grant)
		}
		if err != nil {
			return err
		}
	}
}
