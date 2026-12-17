package protocol

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
)

var ErrResponseTooLarge = errors.New("channel response exceeded limit")

func DecodeStrictJSON[T any](r io.Reader) (T, error) {
	var value T
	decoder := json.NewDecoder(r)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return value, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return value, errors.New("trailing JSON data")
	}
	return value, nil
}

func NewUUID() (string, error) {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	value[6], value[8] = value[6]&0x0f|0x40, value[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", value[:4], value[4:6], value[6:8], value[8:10], value[10:]), nil
}

// WriteChunks splits data into bounded chunks and passes each to emit.
func WriteChunks(data []byte, chunkSize int, emit func([]byte) error) (int, error) {
	written := 0
	for len(data) > 0 {
		size := min(len(data), chunkSize)
		if err := emit(data[:size]); err != nil {
			return written, err
		}
		written += size
		data = data[size:]
	}
	return written, nil
}

// StreamChunks reads r in chunkSize pieces and passes each raw chunk to emit.
// When maxBytes > 0, returns ErrResponseTooLarge if exceeded.
func StreamChunks(r io.Reader, chunkSize int, maxBytes int64, emit func([]byte) error) error {
	if maxBytes > 0 {
		r = io.LimitReader(r, maxBytes+1)
	}
	buffer := make([]byte, chunkSize)
	var total int64
	for {
		count, readErr := r.Read(buffer)
		if count > 0 {
			if maxBytes > 0 {
				total += int64(count)
				if total > maxBytes {
					return ErrResponseTooLarge
				}
			}
			if err := emit(buffer[:count]); err != nil {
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

type BinarySender func(opcode, flags byte, streamID string, payload []byte) error

const (
	BinaryOpStreamData       byte = 0x01
	BinaryOpWebSocketMessage byte = 0x02
	BinaryFlagWSText         byte = 0x00
	BinaryFlagWSBinary       byte = 0x01
)

// EncodeBinaryStreamFrame encodes [opcode][1B idLen][idBytes][payload].
func EncodeBinaryStreamFrame(opcode byte, id string, payload []byte) ([]byte, error) {
	if len(id) == 0 || len(id) > 255 {
		return nil, errors.New("invalid binary frame stream id")
	}
	buf := make([]byte, 2+len(id)+len(payload))
	buf[0], buf[1] = opcode, byte(len(id))
	copy(buf[2:], id)
	copy(buf[2+len(id):], payload)
	return buf, nil
}

// EncodeBinarySocketFrame encodes [opcode][1B flags][1B idLen][idBytes][payload].
func EncodeBinarySocketFrame(opcode, flags byte, id string, payload []byte) ([]byte, error) {
	if len(id) == 0 || len(id) > 255 {
		return nil, errors.New("invalid binary frame stream id")
	}
	if flags != BinaryFlagWSText && flags != BinaryFlagWSBinary {
		return nil, errors.New("invalid binary websocket flags")
	}
	buf := make([]byte, 3+len(id)+len(payload))
	buf[0], buf[1], buf[2] = opcode, flags, byte(len(id))
	copy(buf[3:], id)
	copy(buf[3+len(id):], payload)
	return buf, nil
}

// DecodeBinaryStreamFrame decodes [opcode][1B idLen][idBytes][payload].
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

// DecodeBinarySocketFrame decodes [opcode][1B flags][1B idLen][idBytes][payload].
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

// EncodeBinaryFrame encodes hot data frames as raw binary WebSocket payloads:
//   - 0x01 stream-data:       [0x01][1B idLen][idBytes][payload]
//   - 0x02 websocket-message: [0x02][1B flags: 0x00=text, 0x01=binary][1B idLen][idBytes][payload]
func EncodeBinaryFrame(opcode, flags byte, id string, payload []byte) ([]byte, error) {
	switch opcode {
	case BinaryOpStreamData:
		return EncodeBinaryStreamFrame(opcode, id, payload)
	case BinaryOpWebSocketMessage:
		return EncodeBinarySocketFrame(opcode, flags, id, payload)
	default:
		return nil, fmt.Errorf("unknown binary frame opcode: 0x%02x", opcode)
	}
}

// DecodeBinaryFrame decodes a binary WebSocket data frame into a Message with RawData populated.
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

const (
	ConnectorProtocol = "kabiro-runtime-connector-v1"
	MaxMessageBytes   = 8 << 20
	MaxControlBytes   = 12 << 20
	MaxResponseBytes  = 16 << 20
	// Match the response-only cookie bounds in Kabiro's Runtime Hub.
	MaxResponseCookies       = 128
	MaxResponseCookieBytes   = 64 << 10
	MaxAppAuthorizationBytes = 16 << 10
)

type Message struct {
	Type                 string            `json:"type"`
	Role                 string            `json:"role,omitempty"`
	AttemptID            string            `json:"runtimeAttemptId,omitempty"`
	Generation           uint64            `json:"generation,omitempty"`
	Phase                string            `json:"phase,omitempty"`
	Process              string            `json:"process,omitempty"`
	ProcessLabel         string            `json:"processLabel,omitempty"`
	ProcessState         string            `json:"processState,omitempty"`
	StartedAt            string            `json:"startedAt,omitempty"`
	ExitCode             *int              `json:"exitCode,omitempty"`
	TerminalID           string            `json:"terminalId,omitempty"`
	TerminalCount        *int              `json:"terminalCount,omitempty"`
	TerminalBusy         *int              `json:"terminalBusy,omitempty"`
	TerminalRevision     *uint64           `json:"terminalRevision,omitempty"`
	CommandCount         *int              `json:"commandCount,omitempty"`
	Channels             []Channel         `json:"channels,omitempty"`
	SourceEpoch          *uint64           `json:"sourceEpoch,omitempty"`
	StreamID             string            `json:"streamId,omitempty"`
	Channel              string            `json:"channel,omitempty"`
	Method               string            `json:"method,omitempty"`
	Path                 string            `json:"path,omitempty"`
	Headers              map[string]string `json:"headers,omitempty"`
	Cookies              []string          `json:"cookies,omitempty"`
	AppAuthorization     string            `json:"appAuthorization,omitempty"`
	Status               int               `json:"status,omitempty"`
	Data                 string            `json:"data,omitempty"`
	RawData              []byte            `json:"-"`
	MessageType          int               `json:"messageType,omitempty"`
	Protocol             string            `json:"protocol,omitempty"`
	Error                string            `json:"error,omitempty"`
	OperationID          string            `json:"operationId,omitempty"`
	Action               string            `json:"action,omitempty"`
	Branch               string            `json:"branch,omitempty"`
	ExpectedSHA          string            `json:"expectedSha,omitempty"`
	MergeParentSHA       string            `json:"mergeParentSha,omitempty"`
	CommitSHA            string            `json:"commitSha,omitempty"`
	RepositoryURL        string            `json:"repositoryURL,omitempty"`
	RemoteSHA            string            `json:"remoteSha,omitempty"`
	CommitMessage        string            `json:"commitMessage,omitempty"`
	AuthorName           string            `json:"authorName,omitempty"`
	AuthorEmail          string            `json:"authorEmail,omitempty"`
	Username             string            `json:"username,omitempty"`
	Password             string            `json:"password,omitempty"`
}

// PayloadBytes returns RawData when populated from a binary frame, otherwise
// base64-decodes Data from a legacy JSON frame.
func (message Message) PayloadBytes() ([]byte, error) {
	if message.RawData != nil {
		return message.RawData, nil
	}
	return base64.StdEncoding.DecodeString(message.Data)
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

// State and identity are compact observations. Output is only a bounded in-memory tail.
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

func ValidAppAuthorization(value string) bool {
	if len(value) > MaxAppAuthorizationBytes {
		return false
	}
	for _, character := range value {
		if character < 0x20 || character == 0x7f || character > 0xff {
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
	for _, cookie := range cookies {
		total += len(cookie)
		if cookie == "" || total > MaxResponseCookieBytes {
			return false
		}
		for _, character := range cookie {
			if (character < 0x20 && character != '\t') || character == 0x7f {
				return false
			}
		}
	}
	return true
}

func FlattenHeaders(headers http.Header) map[string]string {
	result := make(map[string]string, len(headers))
	for name, values := range headers {
		if len(values) > 0 {
			result[name] = values[0]
		}
	}
	return result
}

// ValidCommitSHA reports whether value is a lowercase 40-char SHA-1 or 64-char SHA-256 commit hash.
func ValidCommitSHA(value string) bool {
	if len(value) != 40 && len(value) != 64 {
		return false
	}
	for _, char := range value {
		if !((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f')) {
			return false
		}
	}
	return true
}
