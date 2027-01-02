package language

import (
	"bufio"
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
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

func TestLanguageDiscoveryOverridesAndAvailability(t *testing.T) {
	for lang, spec := range languageSpecs {
		t.Run(lang, func(t *testing.T) {
			root := t.TempDir()
			a := testutil.ValidAssignment()
			a.WorkspaceFolder = root
			t.Setenv("PATH", root)
			tools, buns := filepath.Join(root, "tools"), filepath.Join(root, "bun")
			bin := filepath.Join(root, spec.candidates[0][0])
			testutil.Must(t, os.WriteFile(bin, []byte("#!/bin/sh\n"), 0700))
			cmd, err := nativeLanguageCommand(t.Context(), a, tools, buns, lang)
			testutil.Must(t, err)
			testutil.Check(t, cmd.Path == bin && reflect.DeepEqual(cmd.Args[1:], spec.candidates[0][1:]), cmd.Args)
			testutil.Check(t, slices.Contains(NewManager(t.Context(), a).AvailableLanguages(), lang), lang)
			if spec.packagedScript != "" {
				script := filepath.Join(tools, "node_modules", spec.packagedScript)
				bun := filepath.Join(buns, nativeLibcOrder()[0], "bun")
				for _, file := range []string{script, bun} {
					testutil.Must(t, os.MkdirAll(filepath.Dir(file), 0700))
					testutil.Must(t, os.WriteFile(file, []byte("fixture"), 0700))
				}
				cmd, err = nativeLanguageCommand(t.Context(), a, tools, buns, lang)
				testutil.Must(t, err)
				arg := "--stdio"
				if lang == "shell" {
					arg = "start"
				}
				testutil.Check(t, reflect.DeepEqual(cmd.Args, []string{bun, "--config=/dev/null", "--no-env-file", "--no-install", script, arg}), cmd.Args)
			}
			for _, command := range [][]string{{bin, "--custom"}, {filepath.Base(bin), "--custom"}} {
				a.LanguageServers = map[string]protocol.LanguageServerSpec{lang: {Command: command}}
				cmd, err = nativeLanguageCommand(t.Context(), a, tools, buns, lang)
				testutil.Must(t, err)
				testutil.Check(t, cmd.Path == bin && cmd.Args[1] == "--custom", cmd.Args)
			}
			a.LanguageServers[lang] = protocol.LanguageServerSpec{Disabled: true}
			_, err = nativeLanguageCommand(t.Context(), a, tools, buns, lang)
			testutil.Check(t, err != nil && !slices.Contains(NewManager(t.Context(), a).AvailableLanguages(), lang), lang)
			a.LanguageServers["custom-ls"] = protocol.LanguageServerSpec{Command: []string{bin}}
			testutil.Check(t, slices.Contains(NewManager(t.Context(), a).AvailableLanguages(), "custom-ls"), "custom")
		})
	}
}

func TestLanguageSystemPathPrecedesWorkspace(t *testing.T) {
	root, system := t.TempDir(), t.TempDir()
	local := filepath.Join(root, "node_modules", ".bin")
	testutil.Must(t, os.MkdirAll(local, 0700))
	for _, dir := range []string{system, local} {
		testutil.Must(t, os.WriteFile(filepath.Join(dir, "gopls"), []byte("#!/bin/sh\n"), 0700))
	}
	t.Setenv("PATH", system)
	a := testutil.ValidAssignment()
	a.Interactive = true
	a.WorkspaceFolder = root
	cmd, err := nativeLanguageCommand(t.Context(), a, t.TempDir(), t.TempDir(), "go")
	testutil.Must(t, err)
	testutil.Check(t, cmd.Path == filepath.Join(system, "gopls"), cmd.Path)
	m := NewManager(t.Context(), a)
	m.starting = 6
	w := httptest.NewRecorder()
	m.ServeWebSocket(w, httptest.NewRequest(http.MethodGet, "/", nil), "go", "workspace-a")
	testutil.Check(t, w.Code == http.StatusServiceUnavailable && m.starting == 6 && len(m.sessions) == 0, w.Code)
}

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

	tmpRoot := t.TempDir()
	venv := filepath.Join(tmpRoot, "venv")
	testutil.Must(t, os.MkdirAll(filepath.Join(venv, "bin"), 0700))
	testutil.Must(t, os.WriteFile(filepath.Join(venv, "bin/python"), []byte("py"), 0700))
	in := &noopWC{}
	sess := &languageSession{input: in, workspaceID: wsID, root: tmpRoot, queue: procutil.NewWriteQueue[any](16), command: &exec.Cmd{Env: procutil.FilterLanguageEnvironment(procutil.AssignedEnvironment(os.Environ(), map[string]string{"VIRTUAL_ENV": venv}))}}
	vals := sess.configuration(map[string]any{"items": []any{map[string]any{"section": "python"}, map[string]any{"section": "other"}}})
	testutil.Check(t, vals[0].(map[string]any)["pythonPath"] == filepath.Join(venv, "bin/python") && vals[1] == nil, "config")

	pr, pw := io.Pipe()
	defer pr.Close()
	started, closed := make(chan struct{}), make(chan struct{})
	m2 := NewManager(t.Context(), testutil.ValidAssignment())
	s2 := &languageSession{command: exec.Command("unused"), workspaceID: wsID, root: "/workspace", input: &blockedIn{pw, sync.OnceFunc(func() { close(started) }), sync.OnceFunc(func() { close(closed) })}, queue: procutil.NewWriteQueue[any](16)}
	m2.sessions[s2] = nil
	m2.readers.Go(func() { m2.writeLoop(s2) })
	defer m2.CloseAll()
	testutil.Must(t, s2.queue.Enqueue(map[string]any{"jsonrpc": "2.0", "method": "textDocument/didOpen"}))
	testutil.AwaitSig(t, started, time.Second, "start")
	m2.closeSession(s2)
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
	_, badLang := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, "brainfuck")
	pyBin := filepath.Join(a.WorkspaceFolder, "node_modules", ".bin", "pyright-langserver")
	testutil.Must(t, os.MkdirAll(filepath.Dir(pyBin), 0700))
	testutil.Must(t, os.WriteFile(pyBin, []byte("#!/bin/sh\n"), 0700))
	pyCmd, pyErr := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, "python")
	testutil.Must(t, pyErr)
	testutil.Check(t, reflect.DeepEqual(cmd.Args, []string{bunPath, "--config=/dev/null", "--no-env-file", "--no-install", script, "--stdio"}) && reflect.DeepEqual(pyCmd.Args, []string{pyBin, "--stdio"}) && !strings.Contains(strings.Join(cmd.Env, "\n"), "NODE_OPTIONS=") && badLang != nil, "cmd")

	for _, tc := range []struct {
		interactive bool
		wantStatus  int
	}{{false, http.StatusForbidden}, {true, http.StatusServiceUnavailable}} {
		la := testutil.ValidAssignment()
		la.Interactive, la.WorkspaceFolder = tc.interactive, t.TempDir()
		rec := httptest.NewRecorder()
		NewManager(t.Context(), la).ServeWebSocket(rec, httptest.NewRequest(http.MethodGet, "/lsp", nil), "typescript", wsID)
		testutil.Check(t, rec.Code == tc.wantStatus, tc, rec.Code)
	}
}

func TestLanguageWarmSessionReuseAndCleanup(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	var buf bytes.Buffer
	var mu sync.Mutex
	gotDidClose := make(chan struct{})
	signalDidClose := sync.OnceFunc(func() { close(gotDidClose) })
	closed := make(chan struct{})
	m := NewManager(t.Context(), testutil.ValidAssignment())
	s := &languageSession{
		command:       exec.Command("unused"),
		workspaceID:   "workspace-a",
		root:          "/workspace",
		lang:          "typescript",
		input:         &blockedIn{pw, func() {}, sync.OnceFunc(func() { close(closed) })},
		queue:         procutil.NewWriteQueue[any](16),
		dead:          make(chan struct{}),
		hasInitResult: true,
		initResult:    map[string]any{"capabilities": map[string]any{"textDocumentSync": 2}},
	}
	s.recordOpenURI("file:///workspace/app.ts")
	go func() {
		tmp := make([]byte, 4096)
		for {
			n, err := pr.Read(tmp)
			if n > 0 {
				mu.Lock()
				buf.Write(tmp[:n])
				if strings.Contains(buf.String(), "textDocument/didClose") {
					signalDidClose()
				}
				mu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()
	m.readers.Go(func() { m.writeLoop(s) })
	m.sessions[s] = nil
	s.initializedSent = true
	gen1 := s.nextClientGen()
	staleWireID, ok := s.registerClientReq(gen1, 1)
	testutil.Check(t, ok && staleWireID != "", "register gen1 req")
	cancelWireID, cancelOK := s.lookupCancelWireID(gen1, 1)
	testutil.Check(t, cancelOK && cancelWireID == staleWireID, "cancel lookup must map to wire ID")
	m.parkOrCloseSession(s, nil, gen1)
	testutil.AwaitSig(t, gotDidClose, time.Second, "didClose written on park")
	reused := m.takeWarmSession("typescript", "workspace-a")
	testutil.Check(t, reused == s && len(reused.pendingReqs) == 0 && len(reused.origToWire) == 0, "warm session should retire pending maps on park")
	_, staleCancelOK := reused.lookupCancelWireID(gen1, 1)
	testutil.Check(t, !staleCancelOK, "retired request must not match cancel lookup")
	gen2 := reused.nextClientGen()
	ws2 := &protocol.SafeWS{}
	reused.setWS(gen2, ws2)
	testutil.Check(t, reused.getWSForGen(gen1) == nil && reused.getWSForGen(gen2) == ws2, "WS selection must be bound to generation")
	freshWireID, ok2 := reused.registerClientReq(gen2, 1)
	testutil.Check(t, ok2 && freshWireID != staleWireID, "register gen2 req")
	_, _, staleDrop := reused.resolveServerResponseID(staleWireID)
	origID, freshGen, freshDrop := reused.resolveServerResponseID(freshWireID)
	testutil.Check(t, staleDrop, "late response for retired synthetic wire ID must be dropped")
	testutil.Check(t, !freshDrop && freshGen == gen2 && origID == 1, "fresh response must restore original ID and target gen2")
	m.parkOrCloseSession(reused, nil, gen2)
	m.CloseAll()
	testutil.AwaitSig(t, closed, time.Second, "close warm session")
	mu.Lock()
	written := buf.String()
	mu.Unlock()
	testutil.Check(t, strings.Contains(written, "textDocument/didClose") && strings.Contains(written, "file:///workspace/app.ts") && strings.Contains(written, "$/cancelRequest"), written)
}
