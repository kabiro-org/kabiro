package language

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/gorilla/websocket"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

const ToolsRoot = "/opt/kabiro/language-tools"

type languageSession struct {
	command     *exec.Cmd
	input       io.WriteCloser
	scope       languageURIs
	language    string
	writes      chan any
	done        chan struct{}
	stopOnce    sync.Once
	documentsMu sync.Mutex
	documents   map[string]string
	docReads    atomic.Int32
	attemptID   string
	initialized bool
}

const maxConcurrentLanguageDocReads = 8

type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	send       func(protocol.Message) error
	sendBinary protocol.BinarySender
	mutex      sync.Mutex
	sessions   map[string]*languageSession
	starting   map[string]struct{}
	readers    sync.WaitGroup
	stopping   bool
}

func (manager *Manager) sendWebSocket(streamID string, payload []byte) error {
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if manager.sendBinary == nil {
		return errors.New("binary sender is unavailable")
	}
	return manager.sendBinary(protocol.BinaryOpWebSocketMessage, protocol.BinaryFlagWSText, streamID, payload)
}

func NewManager(ctx context.Context, assignment protocol.Assignment, send func(protocol.Message) error, sendBinary protocol.BinarySender) *Manager {
	return &Manager{ctx: ctx, assignment: assignment, send: send, sendBinary: sendBinary, sessions: make(map[string]*languageSession), starting: make(map[string]struct{})}
}

// RegisterSession installs a pre-wired language input stream and starts its write loop.
func (manager *Manager) RegisterSession(streamID, workspaceID, root string, command *exec.Cmd, input io.WriteCloser) {
	session := &languageSession{
		command:   command,
		input:     input,
		scope:     languageURIs{workspaceID, root},
		documents: make(map[string]string),
		writes:    make(chan any, 16),
		done:      make(chan struct{}),
	}
	manager.mutex.Lock()
	manager.sessions[streamID] = session
	manager.readers.Add(1)
	manager.mutex.Unlock()
	go func() {
		defer manager.readers.Done()
		manager.writeLoop(streamID, session)
	}()
}

func (manager *Manager) Attach(message protocol.Message) {
	parts := strings.Split(strings.TrimPrefix(message.Path, "/"), "/")
	channel, declared := manager.assignment.Channel("ide")
	interactive := declared && channel.Kind == "ide"
	if !interactive || message.StreamID == "" || len(parts) != 2 || (parts[0] != "typescript" && parts[0] != "python") || !protocol.IdentityPattern.MatchString(parts[1]) {
		manager.fail(message.StreamID, "Language tools are unavailable for this Workspace.")
		return
	}
	manager.mutex.Lock()
	if manager.starting == nil {
		manager.starting = make(map[string]struct{})
	}
	_, starting := manager.starting[message.StreamID]
	if manager.stopping || len(manager.sessions)+len(manager.starting) >= 4 || manager.sessions[message.StreamID] != nil || starting {
		manager.mutex.Unlock()
		manager.fail(message.StreamID, "Close unused language tools before opening another connection.")
		return
	}
	manager.starting[message.StreamID] = struct{}{}
	manager.readers.Add(1)
	manager.mutex.Unlock()

	releaseStart := func() {
		manager.mutex.Lock()
		delete(manager.starting, message.StreamID)
		manager.mutex.Unlock()
		manager.readers.Done()
	}
	command, err := nativeLanguageCommand(manager.ctx, manager.assignment, NativeToolsRoot, NativeBunRoot, parts[0])
	if err != nil {
		releaseStart()
		manager.fail(message.StreamID, "Language tools are unavailable. This Project needs the read-only Kabiro tools image and a supported glibc or musl runtime.")
		return
	}
	input, err := command.StdinPipe()
	var output io.ReadCloser
	if err == nil {
		output, err = command.StdoutPipe()
	}
	if err == nil {
		err = command.Start()
	}
	if err != nil {
		if input != nil {
			input.Close()
		}
		if output != nil {
			output.Close()
		}
		releaseStart()
		manager.fail(message.StreamID, "Language tools could not start in this Project.")
		return
	}
	session := &languageSession{command: command, input: input, scope: languageURIs{parts[1], manager.assignment.WorkspaceFolder}, language: parts[0], documents: make(map[string]string), attemptID: manager.assignment.RuntimeAttemptID, writes: make(chan any, 16), done: make(chan struct{})}
	manager.mutex.Lock()
	delete(manager.starting, message.StreamID)
	if manager.stopping || manager.ctx.Err() != nil {
		manager.mutex.Unlock()
		_ = input.Close()
		_ = output.Close()
		procutil.StopAssignedProcess(command)
		_ = command.Wait()
		manager.readers.Done()
		return
	}
	manager.sessions[message.StreamID] = session
	manager.readers.Add(1)
	manager.mutex.Unlock()
	if manager.send(protocol.Message{Type: "websocket-ready", StreamID: message.StreamID}) != nil {
		manager.Close(message.StreamID)
		_ = output.Close()
		_ = command.Wait()
		manager.readers.Add(-2)
		return
	}
	go func() {
		defer manager.readers.Done()
		manager.read(message.StreamID, session, output)
	}()
	go func() {
		defer manager.readers.Done()
		manager.writeLoop(message.StreamID, session)
	}()
}

func languageEnvironment(environment []string) []string {
	result := make([]string, 0, len(environment))
	for _, entry := range environment {
		name, _, _ := strings.Cut(entry, "=")
		if name == "NODE_OPTIONS" || name == "NODE_PATH" || name == "BUN_OPTIONS" ||
			strings.HasPrefix(name, "BUN_INSPECT") || strings.HasPrefix(name, "BUN_CONFIG") ||
			strings.HasPrefix(name, "LD_") {
			continue
		}
		result = append(result, entry)
	}
	return result
}

func (session *languageSession) write(value any) error {
	select {
	case <-session.done:
		return errors.New("language connection is closed")
	default:
	}
	select {
	case <-session.done:
		return errors.New("language connection is closed")
	case session.writes <- value:
		return nil
	default:
		return errors.New("language input queue is full")
	}
}

func (manager *Manager) writeLoop(streamID string, session *languageSession) {
	for {
		select {
		case <-session.done:
			return
		case value := <-session.writes:
			select {
			case <-session.done:
				return
			default:
			}
			if err := writeLanguageMessage(session.input, value); err != nil {
				select {
				case <-session.done:
					return
				default:
				}
				manager.fail(streamID, "Language connection is unavailable.")
				manager.Close(streamID)
				return
			}
		}
	}
}

func (manager *Manager) Write(message protocol.Message) (bool, error) {
	manager.mutex.Lock()
	session := manager.sessions[message.StreamID]
	manager.mutex.Unlock()
	if session == nil {
		return false, nil
	}
	body, err := message.PayloadBytes()
	if err != nil || len(body) > maxLanguageBytes || message.MessageType != websocket.TextMessage {
		return true, errors.New("invalid language message")
	}
	var value map[string]any
	if json.Unmarshal(body, &value) != nil || value["jsonrpc"] != "2.0" {
		return true, errors.New("invalid language message")
	}
	method, _ := value["method"].(string)
	if method == "kabiro/readDocument" {
		return true, manager.startReadDocument(message.StreamID, session, value)
	}
	if !allowedLanguageMethod(method) {
		return true, errors.New("language operation is not supported")
	}
	if method == "initialize" {
		if session.initialized {
			return true, errors.New("language connection is already initialized")
		}
		session.initialized = true
		// Kabiro, not browser input or a repository editor config, owns process
		// arguments, roots, server plugins and executable discovery.
		params, ok := value["params"].(map[string]any)
		if !ok {
			return true, errors.New("language initialization is invalid")
		}
		params["processId"] = nil
		params["rootPath"] = session.scope.root
		params["rootUri"] = (&url.URL{Scheme: "kabiro-workspace", Host: session.scope.workspaceID, Path: "/"}).String()
		params["workspaceFolders"] = []any{map[string]any{"uri": params["rootUri"], "name": "Workspace"}}
		params["initializationOptions"] = map[string]any{"disableAutomaticTypingAcquisition": true, "tsserver": map[string]any{"useSyntaxServer": "auto"}}
	}
	mapped, err := mapLanguageURIs(value, session.scope.toRuntime, false)
	if err != nil {
		return true, err
	}
	return true, session.write(mapped)
}

func (manager *Manager) read(streamID string, session *languageSession, output io.ReadCloser) {
	defer func() { _ = output.Close() }()
	defer func() { _ = session.command.Wait() }()
	defer manager.Close(streamID)
	reader := bufio.NewReaderSize(output, 8<<10)
	for {
		body, err := readLanguageMessage(reader)
		if err != nil {
			break
		}
		var value map[string]any
		if json.Unmarshal(body, &value) != nil {
			break
		}
		if method, ok := value["method"].(string); ok {
			if id, request := value["id"]; request {
				// No applyEdit, executeCommand, plugin registration or server-chosen
				// process may obtain writing authority through the language channel.
				response := map[string]any{"jsonrpc": "2.0", "id": id}
				if method == "workspace/configuration" {
					response["result"] = session.configuration(value["params"])
				} else {
					response["error"] = map[string]any{"code": -32601, "message": "Kabiro language operation is unavailable"}
				}
				if session.write(response) != nil {
					break
				}
				continue
			}
			if method != "textDocument/publishDiagnostics" {
				continue
			}
		}
		mapped, err := mapLanguageURIs(value, session.toEditor, true)
		if err != nil {
			// Do not expose backend-local or out-of-Workspace document identities.
			if id, request := value["id"]; request {
				mapped = map[string]any{"jsonrpc": "2.0", "id": id, "result": nil}
			} else {
				continue
			}
		}
		encoded, err := json.Marshal(mapped)
		if err != nil || len(encoded) > maxLanguageBytes {
			break
		}
		if manager.sendWebSocket(streamID, encoded) != nil {
			break
		}
	}
	_ = manager.send(protocol.Message{Type: "stream-close", StreamID: streamID})
}

func (session *languageSession) toEditor(value string) (string, error) {
	uri, err := url.Parse(value)
	if err != nil || uri.Scheme != "file" || uri.Host != "" || uri.User != nil || uri.RawQuery != "" || uri.Fragment != "" || !filepath.IsAbs(uri.Path) {
		return "", errors.New("invalid language document")
	}
	canonical, scoped := session.scope.toEditor(value)
	// Dependencies may be runtime-only mounts or live outside the checkout.
	// Never send their file:// identities to the independent Theia backend.
	if scoped == nil && !strings.Contains(uri.Path, "/node_modules/") && !strings.Contains(uri.Path, "/.venv/") {
		return canonical, nil
	}
	virtual := (&url.URL{Scheme: "kabiro-language", Host: session.scope.workspaceID, Path: "/" + session.attemptID + "/" + session.language + filepath.Clean(uri.Path)}).String()
	session.documentsMu.Lock()
	defer session.documentsMu.Unlock()
	if len(session.documents) >= 4096 && session.documents[virtual] == "" {
		return "", errors.New("language dependency document limit reached")
	}
	session.documents[virtual] = uri.Path
	return virtual, nil
}

func (manager *Manager) startReadDocument(streamID string, session *languageSession, request map[string]any) error {
	path, id, err := lookupReadDocument(session, request)
	if err != nil {
		return err
	}
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if session.done != nil {
		select {
		case <-session.done:
			return errors.New("language connection is closed")
		default:
		}
	}
	if session.docReads.Add(1) > maxConcurrentLanguageDocReads {
		session.docReads.Add(-1)
		return errors.New("too many concurrent dependency document reads")
	}
	manager.mutex.Lock()
	if manager.stopping || manager.sessions[streamID] != session {
		manager.mutex.Unlock()
		session.docReads.Add(-1)
		return errors.New("language connection is closed")
	}
	manager.readers.Add(1)
	manager.mutex.Unlock()
	go func() {
		defer manager.readers.Done()
		defer session.docReads.Add(-1)
		if err := manager.readDocumentAtPath(streamID, session, path, id); err != nil {
			if manager.ctx.Err() != nil {
				return
			}
			if session.done != nil {
				select {
				case <-session.done:
					return
				default:
				}
			}
			manager.fail(streamID, err.Error())
			manager.Close(streamID)
		}
	}()
	return nil
}

func lookupReadDocument(session *languageSession, request map[string]any) (string, any, error) {
	params, _ := request["params"].(map[string]any)
	uri, _ := params["uri"].(string)
	session.documentsMu.Lock()
	path := session.documents[uri]
	session.documentsMu.Unlock()
	if path == "" || request["id"] == nil {
		return "", nil, errors.New("only reported dependency documents can be read")
	}
	return path, request["id"], nil
}

func (manager *Manager) readDocument(streamID string, session *languageSession, request map[string]any) error {
	path, id, err := lookupReadDocument(session, request)
	if err != nil {
		return err
	}
	return manager.readDocumentAtPath(streamID, session, path, id)
}

func (manager *Manager) readDocumentAtPath(streamID string, session *languageSession, path string, id any) error {
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if session.done != nil {
		select {
		case <-session.done:
			return errors.New("language connection is closed")
		default:
		}
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return errors.New("dependency document is unavailable")
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > maxLanguageBytes {
		return errors.New("dependency document is unavailable or too large")
	}
	text, err := io.ReadAll(io.LimitReader(file, maxLanguageBytes+1))
	if err != nil || len(text) > maxLanguageBytes {
		return errors.New("dependency document is unavailable or too large")
	}
	if manager.ctx.Err() != nil {
		return manager.ctx.Err()
	}
	if session.done != nil {
		select {
		case <-session.done:
			return errors.New("language connection is closed")
		default:
		}
	}
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{"text": string(text)}})
	if len(body) > maxLanguageBytes {
		return errors.New("dependency document is too large")
	}
	return manager.sendWebSocket(streamID, body)
}

func (session *languageSession) configuration(params any) []any {
	analysis := map[string]any{"diagnosticMode": "openFilesOnly", "typeCheckingMode": "basic"}
	python := map[string]any{"analysis": analysis}
	// Use the actual Project environment; pyrightconfig/pyproject may
	// further select its project environments. No IDE-local interpreter exists.
	virtualEnvironment := ""
	if session.command != nil {
		for _, entry := range session.command.Env {
			if value, found := strings.CutPrefix(entry, "VIRTUAL_ENV="); found {
				virtualEnvironment = value
				break
			}
		}
	}
	for _, candidate := range []string{filepath.Join(virtualEnvironment, "bin/python"), filepath.Join(session.scope.root, ".venv/bin/python")} {
		if filepath.IsAbs(candidate) {
			if stat, err := os.Stat(candidate); err == nil && !stat.IsDir() {
				python["pythonPath"] = candidate
				break
			}
		}
	}
	root := map[string]any{"python": python, "pyright": map[string]any{}}
	object, _ := params.(map[string]any)
	items, _ := object["items"].([]any)
	results := make([]any, 0, len(items))
	for _, item := range items {
		object, _ := item.(map[string]any)
		switch object["section"] {
		case "python":
			results = append(results, python)
		case "python.analysis":
			results = append(results, analysis)
		case "pyright":
			results = append(results, root["pyright"])
		case "", nil:
			results = append(results, root)
		default:
			results = append(results, nil)
		}
	}
	return results
}

func (manager *Manager) fail(streamID, message string) {
	_ = manager.send(protocol.Message{Type: "stream-error", StreamID: streamID, Error: message})
}

func (manager *Manager) Close(streamID string) bool {
	manager.mutex.Lock()
	session := manager.sessions[streamID]
	delete(manager.sessions, streamID)
	manager.mutex.Unlock()
	if session == nil {
		return false
	}
	session.stopOnce.Do(func() {
		close(session.done)
		session.input.Close()
		procutil.StopAssignedProcess(session.command)
	})
	return true
}

func (manager *Manager) CloseAll() {
	manager.mutex.Lock()
	manager.stopping = true
	ids := make([]string, 0, len(manager.sessions))
	for id := range manager.sessions {
		ids = append(ids, id)
	}
	manager.mutex.Unlock()
	for _, id := range ids {
		manager.Close(id)
	}
	manager.readers.Wait()
}

func (manager *Manager) Reconnect() {
	manager.mutex.Lock()
	manager.stopping = false
	manager.mutex.Unlock()
}
