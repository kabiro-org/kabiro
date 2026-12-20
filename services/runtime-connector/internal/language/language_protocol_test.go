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

type noopWC struct{ bytes.Buffer }

func (*noopWC) Close() error { return nil }

type blockedIn struct {
	*io.PipeWriter
	started, closed func()
}

func (i *blockedIn) Write(v []byte) (int, error) { i.started(); return i.PipeWriter.Write(v) }
func (i *blockedIn) Close() error                { i.closed(); return i.PipeWriter.Close() }

func TestLanguageFramingURIsInitConfigBackpressureAndNativeCommand(t *testing.T) {
	var out bytes.Buffer
	testutil.Must(t, writeLanguageMessage(&out, map[string]any{"jsonrpc": "2.0", "result": "Grüße 🐍"}))
	body, err := readLanguageMessage(bufio.NewReader(&out))
	_, badLen := readLanguageMessage(bufio.NewReader(strings.NewReader("Content-Length: 1048577\r\n\r\n")))
	testutil.Check(t, err == nil && strings.Contains(string(body), "Grüße") && badLen != nil, err)

	wsID, root, uri := "workspace-a", "/workspaces/original", "kabiro-workspace://workspace-a/src/%C3%BCber.ts"
	fileURI, e1 := workspaceToFileURI(wsID, root, uri)
	rev, e2 := fileToWorkspaceURI(wsID, root, fileURI)
	_, badWS := workspaceToFileURI(wsID, root, "kabiro-workspace://workspace-a/../secret")
	_, badFile := fileToWorkspaceURI(wsID, root, "file:///etc/passwd")
	filtered, e3 := mapLanguageURIs([]any{map[string]any{"uri": "file:///etc/passwd"}, map[string]any{"uri": fileURI}}, func(r string) (string, error) { return fileToWorkspaceURI(wsID, root, r) }, true)
	testutil.Check(t, e1 == nil && e2 == nil && rev == uri && badWS != nil && badFile != nil && e3 == nil && len(filtered.([]any)) == 1, "uris")

	mgr := NewManager(context.Background(), testutil.ValidAssignment(), func(protocol.Message) error { return nil }, nil)
	tmpRoot := t.TempDir()
	venv := filepath.Join(tmpRoot, "venv")
	testutil.Must(t, os.MkdirAll(filepath.Join(venv, "bin"), 0700))
	testutil.Must(t, os.WriteFile(filepath.Join(venv, "bin/python"), []byte("py"), 0700))
	in := &noopWC{}
	sess := &languageSession{input: in, workspaceID: wsID, root: tmpRoot, queue: procutil.NewWriteQueue[any](16), command: &exec.Cmd{Env: procutil.FilterLanguageEnvironment(procutil.AssignedEnvironment(os.Environ(), map[string]string{"VIRTUAL_ENV": venv}))}}
	mgr.sessions["owned"] = sess
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"rootUri": "file:///etc", "initializationOptions": map[string]any{"evil": true}}})
	_, err = mgr.Write(protocol.Message{StreamID: "owned", MessageType: 1, RawData: b})
	queued, _ := sess.queue.Pop()
	testutil.Must(t, writeLanguageMessage(in, queued))
	initBody, _ := readLanguageMessage(bufio.NewReader(in))
	vals := sess.configuration(map[string]any{"items": []any{map[string]any{"section": "python"}, map[string]any{"section": "other"}}})
	testutil.Check(t, err == nil && !strings.Contains(string(initBody), "evil") && vals[0].(map[string]any)["pythonPath"] == filepath.Join(venv, "bin/python") && vals[1] == nil, "init/config")

	pr, pw := io.Pipe()
	defer pr.Close()
	started, closed := make(chan struct{}), make(chan struct{})
	m2 := NewManager(t.Context(), testutil.ValidAssignment(), func(protocol.Message) error { return nil }, nil)
	s2 := &languageSession{command: exec.Command("unused"), workspaceID: wsID, root: "/workspace", input: &blockedIn{pw, sync.OnceFunc(func() { close(started) }), sync.OnceFunc(func() { close(closed) })}, queue: procutil.NewWriteQueue[any](16)}
	m2.sessions["owned"] = s2
	m2.readers.Go(func() { m2.writeLoop("owned", s2) })
	defer m2.CloseAll()
	_, err = m2.Write(protocol.Message{StreamID: "owned", MessageType: 1, RawData: []byte(`{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"kabiro-workspace://workspace-a/main.ts"}}}`)})
	testutil.Must(t, err)
	testutil.AwaitSig(t, started, time.Second, "start")
	m2.Close("owned")
	testutil.AwaitSig(t, closed, time.Second, "close")

	tRoot := t.TempDir()
	toolsRoot, bunRoot := filepath.Join(tRoot, "tools"), filepath.Join(tRoot, "bun")
	script := filepath.Join(toolsRoot, "node_modules/typescript-language-server/lib/cli.mjs")
	testutil.Must(t, os.MkdirAll(filepath.Dir(script), 0700))
	testutil.Must(t, os.WriteFile(script, []byte("ok"), 0600))
	bunPath := filepath.Join(bunRoot, nativeLibcOrder()[0], "bun")
	testutil.Must(t, os.MkdirAll(filepath.Dir(bunPath), 0700))
	testutil.Must(t, os.WriteFile(bunPath, []byte("bun"), 0700))
	a := testutil.ValidAssignment()
	a.WorkspaceFolder = t.TempDir()
	t.Setenv("NODE_OPTIONS", "--require=/hook.js")
	cmd, err := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, "typescript")
	testutil.Must(t, err)
	_, badLang := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, "rust")
	testutil.Check(t, reflect.DeepEqual(cmd.Args, []string{bunPath, "--config=/dev/null", "--no-env-file", "--no-install", script, "--stdio"}) && !strings.Contains(strings.Join(cmd.Env, "\n"), "NODE_OPTIONS=") && badLang != nil, "cmd")
}
