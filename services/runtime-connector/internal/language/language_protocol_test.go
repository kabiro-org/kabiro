package language

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/testutil"
)

var (
	must            = testutil.Must
	validAssignment = testutil.ValidAssignment
)

func TestLanguageFramingIsBoundedAndPreservesUnicode(t *testing.T) {
	var out bytes.Buffer
	must(t, writeLanguageMessage(&out, map[string]any{"jsonrpc": "2.0", "result": "Grüße 🐍"}))
	if body, err := readLanguageMessage(bufio.NewReader(&out)); err != nil || !strings.Contains(string(body), "Grüße") {
		t.Fatalf("frame: %q %v", body, err)
	}
	for _, in := range []string{"Content-Length: 1048577\r\n\r\n", "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "Content-Length: -1\r\n\r\n", strings.Repeat("X", 16<<10), "Content-Length: 3\r\n\r\n[]"} {
		if _, err := readLanguageMessage(bufio.NewReader(strings.NewReader(in))); err == nil {
			t.Fatal("accepted malformed/oversized frame")
		}
	}
}

func TestLanguageDependencyReadsAreReadOnlyAndBoundToReportedSessionAndAttempt(t *testing.T) {
	dep := filepath.Join(t.TempDir(), "dependency.py")
	must(t, os.WriteFile(dep, []byte("def amount() -> int:\n    return 17\n"), 0600))
	session := &languageSession{scope: languageURIs{"workspace-a", "/workspace"}, attemptID: "attempt-a", language: "python", documents: make(map[string]string)}
	virtual, err := session.toEditor("file://" + dep)
	if err != nil || !strings.HasPrefix(virtual, "kabiro-language://workspace-a/attempt-a/python/") {
		t.Fatalf("%s %v", virtual, err)
	}
	var resp protocol.Message
	mgr := NewManager(context.Background(), validAssignment(), func(m protocol.Message) error { resp = m; return nil })
	req := func(uri string) map[string]any { return map[string]any{"jsonrpc": "2.0", "id": 1, "params": map[string]any{"uri": uri}} }
	must(t, mgr.readDocument("owned", session, req(virtual)))
	if body, _ := base64.StdEncoding.DecodeString(resp.Data); !strings.Contains(string(body), "return 17") {
		t.Fatalf("wrong dependency: %s", body)
	}
	for _, uri := range []string{"file://" + dep, strings.Replace(virtual, "attempt-a", "attempt-b", 1), strings.Replace(virtual, "workspace-a", "workspace-b", 1), virtual + "?other"} {
		if mgr.readDocument("owned", session, req(uri)) == nil {
			t.Fatalf("read unreported identity %s", uri)
		}
	}
	other := &languageSession{scope: languageURIs{"workspace-a", "/workspace"}, attemptID: "attempt-a", documents: make(map[string]string)}
	if mgr.readDocument("other", other, req(virtual)) == nil {
		t.Fatal("another session adopted a reported document")
	}
	for _, m := range []string{"kabiro/writeDocument", "kabiro/execute", "textDocument/formatting"} {
		if allowedLanguageMethod(m) {
			t.Fatalf("unimplemented write operation %s is exposed", m)
		}
	}
	for _, m := range []string{"textDocument/documentSymbol", "textDocument/documentHighlight", "textDocument/typeDefinition", "textDocument/implementation", "textDocument/foldingRange", "textDocument/inlayHint"} {
		if !allowedLanguageMethod(m) {
			t.Fatalf("read-only language intelligence method %s should be allowed", m)
		}
	}
}

func TestLanguageURIsKeepExactWorkspaceAndNeverRewriteDocumentText(t *testing.T) {
	scope := languageURIs{"workspace-a", "/workspaces/original"}
	uri := "kabiro-workspace://workspace-a/src/%C3%BCber.ts"
	actual, err := scope.toRuntime(uri)
	if err != nil || actual != "file:///workspaces/original/src/%C3%BCber.ts" {
		t.Fatalf("%s %v", actual, err)
	}
	if rev, err := scope.toEditor(actual); err != nil || rev != uri {
		t.Fatalf("%s %v", rev, err)
	}
	for _, u := range []string{"kabiro-workspace://workspace-b/src/app.ts", "kabiro-workspace://workspace-a/../secret", "kabiro-workspace://workspace-a/%2e%2e/secret", "file:///etc/passwd", "kabiro-workspace://workspace-a/file.ts?other"} {
		if _, err := scope.toRuntime(u); err == nil {
			t.Fatalf("accepted %s", u)
		}
	}
	for _, u := range []string{"file:///etc/passwd", "file:///workspaces/original-other/app.ts", "file://other/workspaces/original/app.ts"} {
		if _, err := scope.toEditor(u); err == nil {
			t.Fatalf("accepted %s", u)
		}
	}
	text := "const uri = 'kabiro-workspace://workspace-b/secret';"
	mapped, err := mapLanguageURIs(map[string]any{"textDocument": map[string]any{"uri": uri, "text": text}}, scope.toRuntime, false)
	must(t, err)
	if mapped.(map[string]any)["textDocument"].(map[string]any)["text"] != text {
		t.Fatal("rewrote source content")
	}
	if filtered, err := mapLanguageURIs([]any{map[string]any{"uri": "file:///etc/passwd"}, map[string]any{"uri": actual}}, scope.toEditor, true); err != nil || len(filtered.([]any)) != 1 {
		t.Fatal("external definition escaped its Workspace")
	}
}

type languageBuffer struct{ bytes.Buffer }

func (*languageBuffer) Close() error { return nil }

func TestLanguageClientCannotChooseExecutablesRootsPluginsOrApplyChanges(t *testing.T) {
	mgr := NewManager(context.Background(), validAssignment(), func(protocol.Message) error { return nil })
	in := &languageBuffer{}
	sess := &languageSession{input: in, scope: languageURIs{"workspace-a", "/workspace"}, writes: make(chan any, 16), done: make(chan struct{})}
	mgr.sessions["owned"] = sess
	send := func(v any) (bool, error) {
		b, _ := json.Marshal(v)
		return mgr.Write(protocol.Message{StreamID: "owned", MessageType: 1, Data: base64.StdEncoding.EncodeToString(b)})
	}
	handled, err := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{
		"rootUri": "file:///etc", "rootPath": "/etc", "processId": 42,
		"initializationOptions": map[string]any{"plugins": []any{map[string]any{"name": "arbitrary"}}, "tsserver": map[string]any{"path": "/evil.js"}},
	}})
	if !handled || err != nil {
		t.Fatal(err)
	}
	must(t, writeLanguageMessage(in, <-sess.writes))
	body, err := readLanguageMessage(bufio.NewReader(in))
	must(t, err)
	if strings.Contains(string(body), "evil") || strings.Contains(string(body), "arbitrary") || strings.Contains(string(body), "/etc") ||
		!strings.Contains(string(body), "file:///workspace") || !strings.Contains(string(body), `"disableAutomaticTypingAcquisition":true`) {
		t.Fatalf("unsafe initialization: %s", body)
	}
	// Verify RawData binary frame input avoids base64 and SetBinarySender emits 0x02 text frames.
	rawHover, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 9, "method": "textDocument/hover", "params": map[string]any{"textDocument": map[string]any{"uri": "kabiro-workspace://workspace-a/app.ts"}}})
	if ok, wErr := mgr.Write(protocol.Message{StreamID: "owned", MessageType: 1, RawData: rawHover}); !ok || wErr != nil {
		t.Fatalf("RawData language Write failed: handled=%v err=%v", ok, wErr)
	}
	<-sess.writes
	dep := filepath.Join(t.TempDir(), "bin.py")
	must(t, os.WriteFile(dep, []byte("x = 42\n"), 0600))
	sess.documents = map[string]string{"kabiro-language://workspace-a/a/python" + dep: dep}
	var gotOp, gotFlags byte
	var gotPayload []byte
	mgr.SetBinarySender(func(op, flags byte, id string, payload []byte) error {
		gotOp, gotFlags, gotPayload = op, flags, append([]byte(nil), payload...)
		return nil
	})
	must(t, mgr.readDocument("owned", sess, map[string]any{"jsonrpc": "2.0", "id": 10, "params": map[string]any{"uri": "kabiro-language://workspace-a/a/python" + dep}}))
	if gotOp != protocol.BinaryOpWebSocketMessage || gotFlags != protocol.BinaryFlagWSText || !strings.Contains(string(gotPayload), "x = 42") {
		t.Fatalf("unexpected binary language frame: op=0x%02x flags=0x%02x payload=%q", gotOp, gotFlags, string(gotPayload))
	}
	for _, m := range []string{"workspace/executeCommand", "workspace/applyEdit", "workspace/didChangeConfiguration", "client/registerCapability", "unknown"} {
		if _, err := send(map[string]any{"jsonrpc": "2.0", "id": 2, "method": m}); err == nil {
			t.Fatalf("accepted %s", m)
		}
	}
	if _, err := send(map[string]any{"jsonrpc": "2.0", "id": 3, "method": "textDocument/hover", "params": map[string]any{"textDocument": map[string]any{"uri": "kabiro-workspace://workspace-b/secret"}}}); err == nil {
		t.Fatal("accepted another Workspace")
	}
}

func TestLanguageConfigurationUsesProjectEnvironmentAndStripsRuntimeLoaders(t *testing.T) {
	filtered := languageEnvironment([]string{
		"PATH=/project/bin",
		"NODE_OPTIONS=--require=/project/hook.js",
		"NODE_PATH=/project/modules",
		"BUN_OPTIONS=--preload=hook",
		"BUN_INSPECT=1",
		"BUN_INSPECT_CONNECT_TO=ws://evil",
		"BUN_CONFIG_VERBOSE_FETCH=curl",
		"PYTHONPATH=/project/deps",
	})
	if !reflect.DeepEqual(filtered, []string{"PATH=/project/bin", "PYTHONPATH=/project/deps"}) {
		t.Fatal(filtered)
	}
	if paths := languageEnvironment([]string{"LD_LIBRARY_PATH=/project/lib", "LD_PRELOAD=/project/loader.so", "LD_AUDIT=/project/audit.so", "LD_DEBUG=libs"}); len(paths) != 0 {
		t.Fatal(paths)
	}
	sess := &languageSession{scope: languageURIs{"workspace-a", t.TempDir()}}
	if res := sess.configuration(map[string]any{"items": []any{map[string]any{"section": "python.analysis"}, map[string]any{"section": "arbitrary"}}}); len(res) != 2 || res[1] != nil || res[0].(map[string]any)["diagnosticMode"] != "openFilesOnly" {
		t.Fatal(res)
	}
	mgr := NewManager(context.Background(), validAssignment(), func(m protocol.Message) error {
		if m.Type != "stream-error" {
			t.Fatal("invalid process was started")
		}
		return nil
	})
	mgr.Attach(protocol.Message{StreamID: "bad", Path: "/shell/workspace-a"})
	mgr.CloseAll()
	if _, err := readLanguageMessage(bufio.NewReader(strings.NewReader(""))); err == nil || err == io.EOF {
		t.Fatal("missing protocol error")
	}
}

func TestLanguageConfigurationUsesTheEffectiveAssignedPythonEnvironment(t *testing.T) {
	root := t.TempDir()
	env := filepath.Join(root, "assigned-environment")
	must(t, os.MkdirAll(filepath.Join(env, "bin"), 0700))
	must(t, os.WriteFile(filepath.Join(env, "bin/python"), []byte("owned interpreter fixture"), 0700))
	t.Setenv("VIRTUAL_ENV", filepath.Join(root, "image-default"))
	sess := &languageSession{
		scope:   languageURIs{"workspace-a", root},
		command: &exec.Cmd{Env: languageEnvironment(procutil.AssignedEnvironment(os.Environ(), map[string]string{"VIRTUAL_ENV": env}))},
	}
	if vals := sess.configuration(map[string]any{"items": []any{map[string]any{"section": "python"}}}); len(vals) != 1 || vals[0].(map[string]any)["pythonPath"] != filepath.Join(env, "bin/python") {
		t.Fatal(vals)
	}
}

func TestLanguageInputQueueIsOrderedBoundedAndFencedAfterClose(t *testing.T) {
	sess := &languageSession{writes: make(chan any, 16), done: make(chan struct{})}
	for i := range cap(sess.writes) {
		must(t, sess.write(i))
	}
	if sess.write("overflow") == nil {
		t.Fatal("unbounded language queue")
	}
	close(sess.done)
	if sess.write("after close") == nil {
		t.Fatal("closed session admitted another input")
	}
	for i := range cap(sess.writes) {
		if v := <-sess.writes; v != i {
			t.Fatalf("language input reordered: %v != %d", v, i)
		}
	}
}

func nativeLanguageFixture(t *testing.T, glibc, musl string) (string, string, protocol.Assignment, string) {
	t.Helper()
	root, log := t.TempDir(), filepath.Join(t.TempDir(), "probes")
	toolsRoot := filepath.Join(root, "language-tools")
	bunRoot := filepath.Join(root, "opencode")
	t.Setenv("NATIVE_LANGUAGE_PROBE_LOG", log)
	for p, content := range map[string]string{
		filepath.Join(bunRoot, "glibc/bun"):                                     glibc,
		filepath.Join(bunRoot, "musl/bun"):                                      musl,
		filepath.Join(toolsRoot, "node_modules/typescript-language-server/lib/cli.mjs"): "packaged server fixture",
		filepath.Join(toolsRoot, "node_modules/pyright/langserver.index.js"):            "packaged server fixture",
	} {
		must(t, os.MkdirAll(filepath.Dir(p), 0700))
		must(t, os.WriteFile(p, []byte(content), 0700))
	}
	a := validAssignment()
	a.WorkspaceFolder = t.TempDir()
	a.RuntimeEnvironment = map[string]string{"VIRTUAL_ENV": "/project/.venv", "PYTHONPATH": "/project/deps"}
	return toolsRoot, bunRoot, a, log
}

func TestNativeLanguageCommandUsesMountedLibcVariantsAndProjectEnvironment(t *testing.T) {
	for _, lang := range []string{"typescript", "python"} {
		for _, libc := range []string{"glibc", "musl"} {
			t.Run(lang+"/"+libc, func(t *testing.T) {
				ok := "#!/bin/sh\nprintf '%s\\n' \"$0\" >> \"$NATIVE_LANGUAGE_PROBE_LOG\"\nexit 0\n"
				glibc := ok
				if libc == "musl" {
					glibc = strings.Replace(ok, "exit 0", "exit 1", 1)
				}
				toolsRoot, bunRoot, a, log := nativeLanguageFixture(t, glibc, ok)
				for k, v := range map[string]string{
					"PATH":                     "/project/bin",
					"NODE_OPTIONS":             "--require=/project/hook.js",
					"BUN_OPTIONS":              "--preload=/project/hook.js",
					"BUN_CONFIG_VERBOSE_FETCH": "curl",
					"BUN_INSPECT_CONNECT_TO":   "ws://127.0.0.1:9999",
					"LD_LIBRARY_PATH":          "/project/lib",
					"LD_DEBUG":                 "libs",
					"VIRTUAL_ENV":              "/wrong-image-default",
				} {
					t.Setenv(k, v)
				}
				cmd, err := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, lang)
				must(t, err)
				script := "typescript-language-server/lib/cli.mjs"
				if lang == "python" {
					script = "pyright/langserver.index.js"
				}
				wantArgs := []string{cmd.Path, "--config=/dev/null", "--no-env-file", "--no-install", filepath.Join(toolsRoot, "node_modules", script), "--stdio"}
				if cmd.Path != filepath.Join(bunRoot, libc, "bun") || cmd.Dir != a.WorkspaceFolder || !reflect.DeepEqual(cmd.Args, wantArgs) {
					t.Fatalf("wrong native execution: %#v", cmd)
				}
				if cmd.Stderr == nil || cmd.Stderr == io.Discard {
					t.Fatalf("expected capped stderr writer, got %#v", cmd.Stderr)
				}
				envStr := "\n" + strings.Join(cmd.Env, "\n") + "\n"
				for _, exp := range []string{"PATH=/project/bin", "VIRTUAL_ENV=/project/.venv", "PYTHONPATH=/project/deps"} {
					if !strings.Contains(envStr, "\n"+exp+"\n") {
						t.Fatalf("missing %s in %v", exp, cmd.Env)
					}
				}
				for _, forbidden := range []string{"NODE_OPTIONS=", "BUN_OPTIONS=", "BUN_CONFIG_VERBOSE_FETCH=", "BUN_INSPECT_CONNECT_TO=", "LD_LIBRARY_PATH=", "LD_DEBUG="} {
					if strings.Contains(envStr, "\n"+forbidden) {
						t.Fatalf("Project loader option %s reached packaged Bun", forbidden)
					}
				}
				// Re-attaching in the same container must reuse the cached Bun path without re-probing.
				otherLang := "python"
				if lang == "python" {
					otherLang = "typescript"
				}
				second, err := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, otherLang)
				must(t, err)
				if second.Path != cmd.Path {
					t.Fatalf("cached bun mismatch: %s != %s", second.Path, cmd.Path)
				}
				wantProbes := filepath.Join(bunRoot, "glibc/bun") + "\n"
				if libc == "musl" {
					wantProbes += filepath.Join(bunRoot, "musl/bun") + "\n"
				}
				if probes, err := os.ReadFile(log); err != nil || string(probes) != wantProbes {
					t.Fatalf("wrong libc probes (expected cached single probe): %q %v", probes, err)
				}
				var capped bytes.Buffer
				cw := procutil.NewCappedWriter(&capped, 5)
				n, wErr := cw.Write([]byte("abcdefg"))
				if wErr != nil || n != 7 || capped.String() != "abcde" {
					t.Fatalf("capped writer failed: n=%d err=%v got=%q", n, wErr, capped.String())
				}
			})
		}
	}
}

func TestNativeLanguageCommandRejectsMissingToolsAndUnrunnableLibc(t *testing.T) {
	toolsRoot, bunRoot, a, _ := nativeLanguageFixture(t, "#!/bin/sh\nexit 1\n", "#!/bin/sh\nexit 1\n")
	for _, lang := range []string{"shell", "typescript", "python"} {
		if cmd, err := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, lang); err == nil || cmd != nil {
			t.Fatalf("accepted unavailable %s tools: %v", lang, cmd)
		}
	}
	must(t, os.Remove(filepath.Join(toolsRoot, "node_modules/pyright/langserver.index.js")))
	if _, err := nativeLanguageCommand(t.Context(), a, toolsRoot, bunRoot, "python"); err == nil || !strings.Contains(err.Error(), "not packaged") {
		t.Fatalf("missing script was announced as usable: %v", err)
	}
	if cmd, err := nativeLanguageCommand(t.Context(), a, t.TempDir(), t.TempDir(), "typescript"); err == nil || cmd != nil {
		t.Fatal("missing image volume fell back to an injected runtime or Project Bun")
	}
}

func TestNativeLanguageRuntimeProbesRespectCancellation(t *testing.T) {
	toolsRoot, bunRoot, a, _ := nativeLanguageFixture(t, "#!/bin/sh\nprintf started >> \"$NATIVE_LANGUAGE_PROBE_LOG\"\nexec /bin/sleep 30\n", "#!/bin/sh\nexit 0\n")
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := nativeLanguageCommand(ctx, a, toolsRoot, bunRoot, "python"); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 5*time.Second {
		t.Fatalf("runtime probe cancellation failed: err=%v elapsed=%v", err, time.Since(start))
	}
}
