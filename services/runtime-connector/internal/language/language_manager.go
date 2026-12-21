package language

import (
	"bufio"
	"compress/flate"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const (
	ToolsRoot        = "/opt/kabiro/language-tools"
	NativeToolsRoot  = "/opt/kabiro-tools" + ToolsRoot
	NativeBunRoot    = "/opt/kabiro-tools/opt/kabiro/opencode"
	maxLanguageBytes = 1 << 20
)

var languageScripts = map[string]string{
	"typescript": "typescript-language-server/lib/cli.mjs",
	"python":     "pyright/langserver.index.js",
}

func nativeLibcOrder() []string {
	if matches, err := filepath.Glob("/lib/ld-musl-*"); err == nil && len(matches) > 0 {
		return []string{"musl", "glibc"}
	}
	return []string{"glibc", "musl"}
}

func nativeLanguageCommand(ctx context.Context, a protocol.Assignment, toolsRoot, bunRoot, lang string) (*exec.Cmd, error) {
	rel, ok := languageScripts[lang]
	if !ok {
		return nil, errors.New("unsupported language")
	}
	script := filepath.Join(toolsRoot, "node_modules", rel)
	if info, err := os.Stat(script); err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("language server is not packaged")
	}
	for _, libc := range nativeLibcOrder() {
		bun := filepath.Join(bunRoot, libc, "bun")
		if info, err := os.Stat(bun); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			cmd := exec.CommandContext(ctx, bun, "--config=/dev/null", "--no-env-file", "--no-install", script, "--stdio")
			cmd.Dir = a.WorkspaceFolder
			cmd.Env = procutil.FilterLanguageEnvironment(procutil.AssignedEnvironment(os.Environ(), a.RuntimeEnvironment))
			cmd.Stderr = procutil.NewCappedWriter(os.Stderr, 8<<10)
			procutil.PrepareAssignedProcess(cmd)
			return cmd, nil
		}
	}
	return nil, errors.New("packaged Bun runtime is unavailable")
}

func readLanguageMessage(r *bufio.Reader) ([]byte, error) {
	length, headers := -1, 0
	for {
		data, err := r.ReadSlice('\n')
		if headers += len(data); err != nil || headers > 8<<10 {
			return nil, errors.New("invalid language server headers")
		}
		if string(data) == "\r\n" {
			break
		}
		if name, val, ok := strings.Cut(strings.TrimSpace(string(data)), ":"); ok && strings.EqualFold(name, "Content-Length") {
			if length != -1 {
				return nil, errors.New("duplicate Content-Length")
			}
			if length, err = strconv.Atoi(strings.TrimSpace(val)); err != nil {
				return nil, errors.New("invalid Content-Length")
			}
		}
	}
	if length < 1 || length > maxLanguageBytes {
		return nil, errors.New("invalid language message size")
	}
	body := make([]byte, length)
	_, err := io.ReadFull(r, body)
	return body, err
}

func writeLanguageMessage(w io.Writer, value any) error {
	body, err := json.Marshal(value)
	if err != nil || len(body) > maxLanguageBytes {
		return errors.New("invalid language message size")
	}
	_, err = fmt.Fprintf(w, "Content-Length: %d\r\n\r\n%s", len(body), body)
	return err
}

func workspaceToFileURI(wsID, root, raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "kabiro-workspace" || u.Host != wsID || u.RawQuery != "" || u.Fragment != "" || !filepath.IsAbs(u.Path) || filepath.Clean(u.Path) != u.Path {
		return "", errors.New("document is outside this workspace")
	}
	return (&url.URL{Scheme: "file", Path: filepath.Join(root, u.Path)}).String(), nil
}

func fileToWorkspaceURI(wsID, root, raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "file" || u.Host != "" || !filepath.IsAbs(u.Path) {
		return "", errors.New("invalid language document")
	}
	rel, err := filepath.Rel(root, u.Path)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("document is outside this workspace")
	}
	if rel == "." {
		rel = ""
	}
	return (&url.URL{Scheme: "kabiro-workspace", Host: wsID, Path: "/" + filepath.ToSlash(rel)}).String(), nil
}

func mapLanguageURIs(value any, convert func(string) (string, error), dropFailed bool) (any, error) {
	switch node := value.(type) {
	case map[string]any:
		for k, child := range node {
			if k == "uri" || k == "targetUri" || k == "rootUri" || k == "scopeUri" {
				if text, ok := child.(string); ok {
					mapped, err := convert(text)
					if err != nil {
						return nil, err
					}
					node[k] = mapped
					continue
				}
			}
			mapped, err := mapLanguageURIs(child, convert, dropFailed)
			if err != nil {
				return nil, err
			}
			node[k] = mapped
		}
		return node, nil
	case []any:
		out := node[:0]
		for _, child := range node {
			if mapped, err := mapLanguageURIs(child, convert, dropFailed); err == nil {
				out = append(out, mapped)
			} else if !dropFailed {
				return nil, err
			}
		}
		return out, nil
	default:
		return value, nil
	}
}

type languageSession struct {
	command           *exec.Cmd
	input             io.WriteCloser
	workspaceID, root string
	queue             *procutil.WriteQueue[any]
	stopOnce          sync.Once
}

var wsUpgrader = websocket.Upgrader{
	CheckOrigin:       func(*http.Request) bool { return true },
	EnableCompression: true,
}

type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	mutex      sync.Mutex
	sessions   map[*languageSession]*websocket.Conn
	readers    sync.WaitGroup
	stopping   bool
}

func NewManager(ctx context.Context, a protocol.Assignment) *Manager {
	return &Manager{ctx: ctx, assignment: a, sessions: map[*languageSession]*websocket.Conn{}}
}

func (m *Manager) ServeWebSocket(w http.ResponseWriter, r *http.Request, lang, workspaceID string) {
	ch, ok := m.assignment.Channel("ide")
	if !ok || ch.Kind != "ide" || languageScripts[lang] == "" || !protocol.IdentityPattern.MatchString(workspaceID) {
		http.Error(w, "Language tools are unavailable for this Workspace.", http.StatusForbidden)
		return
	}
	cmd, err := nativeLanguageCommand(m.ctx, m.assignment, NativeToolsRoot, NativeBunRoot, lang)
	if err != nil {
		http.Error(w, "Language tools are unavailable in this Project.", http.StatusServiceUnavailable)
		return
	}
	input, err := cmd.StdinPipe()
	var output io.ReadCloser
	if err == nil {
		output, err = cmd.StdoutPipe()
	}
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		if input != nil {
			_ = input.Close()
		}
		if output != nil {
			_ = output.Close()
		}
		http.Error(w, "Language tools could not start in this Project.", http.StatusServiceUnavailable)
		return
	}
	sess := &languageSession{command: cmd, input: input, workspaceID: workspaceID, root: m.assignment.WorkspaceFolder, queue: procutil.NewWriteQueue[any](16)}
	m.mutex.Lock()
	if m.stopping || m.ctx.Err() != nil || len(m.sessions) >= 4 {
		m.mutex.Unlock()
		_ = input.Close()
		_ = output.Close()
		procutil.StopAssignedProcess(cmd)
		_ = cmd.Wait()
		http.Error(w, "Close unused language tools before opening another connection.", http.StatusTooManyRequests)
		return
	}
	m.mutex.Unlock()

	conn, err := wsUpgrader.Upgrade(w, r, nil)
	if err != nil {
		_ = input.Close()
		_ = output.Close()
		procutil.StopAssignedProcess(cmd)
		_ = cmd.Wait()
		return
	}
	conn.SetReadLimit(maxLanguageBytes)
	_ = conn.SetCompressionLevel(flate.BestSpeed)
	m.mutex.Lock()
	if m.stopping || m.ctx.Err() != nil {
		m.mutex.Unlock()
		_ = conn.Close()
		_ = input.Close()
		_ = output.Close()
		procutil.StopAssignedProcess(cmd)
		_ = cmd.Wait()
		return
	}
	m.sessions[sess] = conn
	m.mutex.Unlock()

	stop := func() { m.closeSession(sess) }
	defer stop()
	m.readers.Go(func() { m.read(sess, conn, output) })
	m.readers.Go(func() { m.writeLoop(sess) })
	for {
		mt, body, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var value map[string]any
		if len(body) > maxLanguageBytes || mt != websocket.TextMessage || json.Unmarshal(body, &value) != nil || value["jsonrpc"] != "2.0" {
			return
		}
		if value["method"] == "initialize" {
			params, ok := value["params"].(map[string]any)
			if !ok {
				return
			}
			rootURI := (&url.URL{Scheme: "kabiro-workspace", Host: sess.workspaceID, Path: "/"}).String()
			params["processId"], params["rootPath"], params["rootUri"] = nil, sess.root, rootURI
			params["workspaceFolders"] = []any{map[string]any{"uri": rootURI, "name": "Workspace"}}
			params["initializationOptions"] = map[string]any{"disableAutomaticTypingAcquisition": true, "tsserver": map[string]any{"useSyntaxServer": "auto"}}
		}
		mapped, err := mapLanguageURIs(value, func(raw string) (string, error) { return workspaceToFileURI(sess.workspaceID, sess.root, raw) }, false)
		if err != nil || sess.queue.Enqueue(mapped) != nil {
			return
		}
	}
}

func (m *Manager) writeLoop(s *languageSession) {
	for val, ok := s.queue.Pop(); ok; val, ok = s.queue.Pop() {
		if writeLanguageMessage(s.input, val) != nil {
			m.closeSession(s)
			return
		}
	}
}

func (m *Manager) read(s *languageSession, conn *websocket.Conn, output io.ReadCloser) {
	defer func() { _ = output.Close(); _ = s.command.Wait(); m.closeSession(s) }()
	reader := bufio.NewReaderSize(output, 8<<10)
	for {
		body, err := readLanguageMessage(reader)
		var value map[string]any
		if err != nil || json.Unmarshal(body, &value) != nil {
			break
		}
		if method, ok := value["method"].(string); ok {
			if id, req := value["id"]; req {
				resp := map[string]any{"jsonrpc": "2.0", "id": id}
				if method == "workspace/configuration" {
					resp["result"] = s.configuration(value["params"])
				} else {
					resp["error"] = map[string]any{"code": -32601, "message": "method unsupported"}
				}
				if s.queue.Enqueue(resp) != nil {
					break
				}
				continue
			}
			if method != "textDocument/publishDiagnostics" {
				continue
			}
		}
		mapped, err := mapLanguageURIs(value, func(raw string) (string, error) { return fileToWorkspaceURI(s.workspaceID, s.root, raw) }, true)
		if err != nil {
			if id, req := value["id"]; req {
				mapped = map[string]any{"jsonrpc": "2.0", "id": id, "result": nil}
			} else {
				continue
			}
		}
		encoded, err := json.Marshal(mapped)
		if err != nil || len(encoded) > maxLanguageBytes || m.ctx.Err() != nil {
			break
		}
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if conn.WriteMessage(websocket.TextMessage, encoded) != nil {
			break
		}
	}
}

func (s *languageSession) configuration(params any) []any {
	analysis := map[string]any{"diagnosticMode": "openFilesOnly", "typeCheckingMode": "basic"}
	python := map[string]any{"analysis": analysis}
	venv := ""
	if s.command != nil {
		for _, entry := range s.command.Env {
			if val, ok := strings.CutPrefix(entry, "VIRTUAL_ENV="); ok {
				venv = val
				break
			}
		}
	}
	for _, c := range []string{filepath.Join(venv, "bin/python"), filepath.Join(s.root, ".venv/bin/python")} {
		if filepath.IsAbs(c) {
			if st, err := os.Stat(c); err == nil && !st.IsDir() {
				python["pythonPath"] = c
				break
			}
		}
	}
	root := map[string]any{"python": python, "pyright": map[string]any{}}
	sections := map[any]any{"python": python, "python.analysis": analysis, "pyright": root["pyright"], "": root, nil: root}
	obj, _ := params.(map[string]any)
	items, _ := obj["items"].([]any)
	res := make([]any, len(items))
	for i, item := range items {
		m, _ := item.(map[string]any)
		res[i] = sections[m["section"]]
	}
	return res
}

func (m *Manager) closeSession(s *languageSession) {
	m.mutex.Lock()
	conn := m.sessions[s]
	delete(m.sessions, s)
	m.mutex.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
	s.stopOnce.Do(func() {
		if s.queue != nil {
			s.queue.Close()
		}
		_ = s.input.Close()
		procutil.StopAssignedProcess(s.command)
	})
}

func (m *Manager) CloseAll() {
	m.mutex.Lock()
	m.stopping = true
	list := slices.Collect(maps.Keys(m.sessions))
	m.mutex.Unlock()
	for _, s := range list {
		m.closeSession(s)
	}
	m.readers.Wait()
}
