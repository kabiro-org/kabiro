package language

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

type noopWriteCloser struct{ bytes.Buffer }

func (*noopWriteCloser) Close() error { return nil }

type blockedInput struct {
	pipe            *io.PipeWriter
	started, closed func()
}

func (i *blockedInput) Write(v []byte) (int, error) { i.started(); return i.pipe.Write(v) }
func (i *blockedInput) Close() error                { i.closed(); return i.pipe.Close() }

func TestLanguageFramingURIsInitConfigBackpressureAndNativeCommand(t *testing.T) {
	var out bytes.Buffer
	testutil.Must(t, writeLanguageMessage(&out, map[string]any{"jsonrpc": "2.0", "result": "Grüße 🐍"}))
	body, err := readLanguageMessage(bufio.NewReader(&out))
	testutil.Check(t, err == nil && strings.Contains(string(body), "Grüße"), body, err)
	for _, bad := range []string{"", "Content-Length: 1048577\r\n\r\n", "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "Content-Length: -1\r\n\r\n", strings.Repeat("X", 16<<10)} {
		_, e := readLanguageMessage(bufio.NewReader(strings.NewReader(bad)))
		testutil.Check(t, e != nil, bad)
	}

	wsID, root := "workspace-a", "/workspaces/original"
	uri := "kabiro-workspace://workspace-a/src/%C3%BCber.ts"
	fileURI, err := workspaceToFileURI(wsID, root, uri)
	rev, err2 := fileToWorkspaceURI(wsID, root, fileURI)
	testutil.Check(t, err == nil && fileURI == "file:///workspaces/original/src/%C3%BCber.ts" && err2 == nil && rev == uri, fileURI, rev)
	for _, bad := range []string{"kabiro-workspace://workspace-b/app.ts", "kabiro-workspace://workspace-a/../secret", "kabiro-workspace://workspace-a/%2e%2e/secret", "file:///etc/passwd", "kabiro-workspace://workspace-a/a.ts?x=1"} {
		_, e := workspaceToFileURI(wsID, root, bad)
		testutil.Check(t, e != nil, bad)
	}
	for _, bad := range []string{"file:///etc/passwd", "file:///workspaces/original-other/app.ts", "file://other/workspaces/original/app.ts"} {
		_, e := fileToWorkspaceURI(wsID, root, bad)
		testutil.Check(t, e != nil, bad)
	}
	text := "const uri = 'kabiro-workspace://workspace-b/secret';"
	mapped, e1 := mapLanguageURIs(map[string]any{"textDocument": map[string]any{"uri": uri, "text": text}}, func(r string) (string, error) { return workspaceToFileURI(wsID, root, r) }, false)
	filtered, e2 := mapLanguageURIs([]any{map[string]any{"uri": "file:///etc/passwd"}, map[string]any{"uri": fileURI}}, func(r string) (string, error) { return fileToWorkspaceURI(wsID, root, r) }, true)
	testutil.Check(t, e1 == nil && mapped.(map[string]any)["textDocument"].(map[string]any)["text"] == text && e2 == nil && len(filtered.([]any)) == 1, "mapLanguageURIs")

	// Initialize sanitization & python configuration.
	mgr := NewManager(context.Background(), testutil.ValidAssignment(), func(protocol.Message) error { return nil }, nil)
	tmpRoot := t.TempDir()
	venv := filepath.Join(tmpRoot, "venv")
	testutil.Must(t, os.MkdirAll(filepath.Join(venv, "bin"), 0700))
	testutil.Must(t, os.WriteFile(filepath.Join(venv, "bin/python"), []byte("py"), 0700))
	in := &noopWriteCloser{}
	sess := &languageSession{input: in, workspaceID: wsID, root: tmpRoot, queue: procutil.NewWriteQueue[any](16), command: &exec.Cmd{Env: procutil.FilterLanguageEnvironment(procutil.AssignedEnvironment(os.Environ(), map[string]string{"VIRTUAL_ENV": venv}))}}
	mgr.sessions["owned"] = sess
	send := func(v any) (bool, error) {
		b, _ := json.Marshal(v)
		return mgr.Write(protocol.Message{StreamID: "owned", MessageType: 1, RawData: b})
	}
	handled, err := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"rootUri": "file:///etc", "initializationOptions": map[string]any{"evil": true}}})
	testutil.Check(t, handled && err == nil, err)
	queued, _ := sess.queue.Pop()
	testutil.Must(t, writeLanguageMessage(in, queued))
	initBody, err := readLanguageMessage(bufio.NewReader(in))
	_, xwsErr := send(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "textDocument/hover", "params": map[string]any{"textDocument": map[string]any{"uri": "kabiro-workspace://workspace-b/x.ts"}}})
	vals := sess.configuration(map[string]any{"items": []any{map[string]any{"section": "python"}, map[string]any{"section": "python.analysis"}, map[string]any{"section": "other"}}})
	testutil.Check(t, err == nil && !strings.Contains(string(initBody), "evil") && !strings.Contains(string(initBody), "/etc") && strings.Contains(string(initBody), `"disableAutomaticTypingAcquisition":true`) &&
		xwsErr != nil && len(vals) == 3 && vals[0].(map[string]any)["pythonPath"] == filepath.Join(venv, "bin/python") && vals[1].(map[string]any)["diagnosticMode"] == "openFilesOnly" && vals[2] == nil, "init/config")

	// Close under stdin backpressure & native command resolution.
	pr, pw := io.Pipe()
	defer func() { _ = pr.Close() }()
	started, closed := make(chan struct{}), make(chan struct{})
	m2 := NewManager(t.Context(), testutil.ValidAssignment(), func(m protocol.Message) error {
		testutil.Check(t, m.StreamID != "bad" || m.Type == "stream-error", m)
		return nil
	}, nil)
	m2.Attach(protocol.Message{StreamID: "bad", Path: "/shell/workspace-a"})
	s2 := &languageSession{command: exec.Command("unused"), workspaceID: wsID, root: "/workspace", input: &blockedInput{pw, sync.OnceFunc(func() { close(started) }), sync.OnceFunc(func() { close(closed) })}, queue: procutil.NewWriteQueue[any](16)}
	m2.sessions["owned"] = s2
	m2.readers.Go(func() { m2.writeLoop("owned", s2) })
	defer m2.CloseAll()
	h, err := m2.Write(protocol.Message{StreamID: "owned", MessageType: 1, RawData: []byte(`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"kabiro-workspace://workspace-a/main.ts","languageId":"typescript","version":1,"text":"1"}}}`)})
	testutil.Check(t, h && err == nil, h, err)
	testutil.AwaitSig(t, started, time.Second, "stdin start")
	m2.Close("owned")
	testutil.AwaitSig(t, closed, time.Second, "stdin close")

	tRoot := t.TempDir()
	toolsRoot, bunRoot := filepath.Join(tRoot, "tools"), filepath.Join(tRoot, "bun")
	for _, rel := range []string{"node_modules/typescript-language-server/lib/cli.mjs", "node_modules/pyright/langserver.index.js"} {
		p := filepath.Join(toolsRoot, rel)
		testutil.Must(t, os.MkdirAll(filepath.Dir(p), 0700))
		testutil.Must(t, os.WriteFile(p, []byte("ok"), 0600))
	}
	bunPath := filepath.Join(bunRoot, nativeLibcOrder()[0], "bun")
	testutil.Must(t, os.MkdirAll(filepath.Dir(bunPath), 0700))
	testutil.Must(t, os.WriteFile(bunPath, []byte("bun"), 0700))
	a := testutil.ValidAssignment()
	a.WorkspaceFolder, a.RuntimeEnvironment = t.TempDir(), map[string]string{"VIRTUAL_ENV": "/project/.venv"}
	t.Setenv("NODE_OPTIONS", "--require=/hook.js")
	cmd, err := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, "typescript")
	testutil.Must(t, err)
	wantArgs := []string{bunPath, "--config=/dev/null", "--no-env-file", "--no-install", filepath.Join(toolsRoot, "node_modules/typescript-language-server/lib/cli.mjs"), "--stdio"}
	testutil.Check(t, cmd.Path == bunPath && cmd.Dir == a.WorkspaceFolder && reflect.DeepEqual(cmd.Args, wantArgs) && !strings.Contains(strings.Join(cmd.Env, "\n"), "NODE_OPTIONS="), cmd)
	for _, bad := range []string{"shell", "rust"} {
		_, e := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, bad)
		testutil.Check(t, e != nil, bad)
	}
}
