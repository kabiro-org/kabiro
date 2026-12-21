package protocol

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
)

const MaxMessageBytes = 1 << 20

func RandomHex(byteLength int) (string, error) {
	raw := make([]byte, byteLength)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	const hexDigits = "0123456789abcdef"
	out := make([]byte, len(raw)*2)
	for i, b := range raw {
		out[i*2], out[i*2+1] = hexDigits[b>>4], hexDigits[b&0x0f]
	}
	return string(out), nil
}

func DecodeStrictJSON[T any](r io.Reader) (T, error) {
	var zero, value T
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&value); err != nil {
		return zero, err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return zero, errors.New("unexpected trailing JSON input")
	}
	return value, nil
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

type Message struct {
	Type             string    `json:"type"`
	AttemptID        string    `json:"runtimeAttemptId,omitempty"`
	Generation       uint64    `json:"generation,omitempty"`
	Phase            string    `json:"phase,omitempty"`
	Process          string    `json:"process,omitempty"`
	ProcessLabel     string    `json:"processLabel,omitempty"`
	ProcessState     string    `json:"processState,omitempty"`
	StartedAt        string    `json:"startedAt,omitempty"`
	ExitCode         *int      `json:"exitCode,omitempty"`
	TerminalID       string    `json:"terminalId,omitempty"`
	TerminalCount    *int      `json:"terminalCount,omitempty"`
	TerminalBusy     *int      `json:"terminalBusy,omitempty"`
	TerminalRevision *uint64   `json:"terminalRevision,omitempty"`
	CommandCount     *int      `json:"commandCount,omitempty"`
	Channels         []Channel `json:"channels,omitempty"`
	Data             string    `json:"data,omitempty"`
	Error            string    `json:"error,omitempty"`
	OperationID      string    `json:"operationId,omitempty"`
	Action           string    `json:"action,omitempty"`
	Branch           string    `json:"branch,omitempty"`
	ExpectedSHA      string    `json:"expectedSha,omitempty"`
	MergeParentSHA   string    `json:"mergeParentSha,omitempty"`
	CommitSHA        string    `json:"commitSha,omitempty"`
	RepositoryURL    string    `json:"repositoryURL,omitempty"`
	RemoteSHA        string    `json:"remoteSha,omitempty"`
	CommitMessage    string    `json:"commitMessage,omitempty"`
	AuthorName       string    `json:"authorName,omitempty"`
	AuthorEmail      string    `json:"authorEmail,omitempty"`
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

type SSHExecOpen struct {
	PTY       bool              `json:"pty"`
	Term      string            `json:"term,omitempty"`
	Cols      uint16            `json:"cols,omitempty"`
	Rows      uint16            `json:"rows,omitempty"`
	Command   string            `json:"command,omitempty"`
	Subsystem string            `json:"subsystem,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
}

type SSHExecControl struct {
	Type string `json:"type"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
	Code int    `json:"code,omitempty"`
	Data string `json:"data,omitempty"`
}

func IsLoopbackHost(host string) bool {
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func ErrorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func ValidCommitSHA(v string) bool {
	if len(v) != 40 {
		return false
	}
	for _, c := range v {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
