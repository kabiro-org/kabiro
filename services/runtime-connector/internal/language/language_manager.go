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
	"net/textproto"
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
	NativeToolsRoot        = "/opt/kabiro-tools/opt/kabiro/language-tools"
	NativeBunRoot          = "/opt/kabiro-tools/opt/kabiro/opencode"
	maxLanguageClientBytes = 2 << 20
	maxLanguageServerBytes = 8 << 20
)

type languageSpec struct {
	packagedScript string
	candidates     [][]string
}

var (
	tsSpec        = languageSpec{"typescript-language-server/lib/cli.mjs", [][]string{{"typescript-language-server", "--stdio"}}}
	languageSpecs = map[string]languageSpec{
		"typescript": tsSpec, "javascript": tsSpec, "tsx": tsSpec, "jsx": tsSpec,
		"python":    {"pyright/langserver.index.js", [][]string{{"pyright-langserver", "--stdio"}, {"ruff", "server"}}},
		"go":        {candidates: [][]string{{"gopls"}}},
		"rust":      {candidates: [][]string{{"rust-analyzer"}}},
		"json":      {"vscode-langservers-extracted/bin/vscode-json-language-server", [][]string{{"vscode-json-language-server", "--stdio"}}},
		"html":      {"vscode-langservers-extracted/bin/vscode-html-language-server", [][]string{{"vscode-html-language-server", "--stdio"}}},
		"css":       {"vscode-langservers-extracted/bin/vscode-css-language-server", [][]string{{"vscode-css-language-server", "--stdio"}}},
		"yaml":      {"yaml-language-server/bin/yaml-language-server", [][]string{{"yaml-language-server", "--stdio"}}},
		"shell":     {"bash-language-server/out/cli.js", [][]string{{"bash-language-server", "start"}}},
		"vue":       {"@vue/language-server/bin/vue-language-server.js", [][]string{{"vue-language-server", "--stdio"}}},
		"svelte":    {"svelte-language-server/bin/server.js", [][]string{{"svelteserver", "--stdio"}}},
		"astro":     {"@astrojs/language-server/bin/nodeServer.js", [][]string{{"astro-ls", "--stdio"}}},
		"java":      {candidates: [][]string{{"jdtls"}}},
		"csharp":    {candidates: [][]string{{"csharp-ls"}, {"OmniSharp", "--languageserver"}}},
		"cpp":       {candidates: [][]string{{"clangd"}}},
		"kotlin":    {candidates: [][]string{{"kotlin-language-server"}}},
		"terraform": {candidates: [][]string{{"terraform-ls", "serve"}}},
		"php":       {candidates: [][]string{{"intelephense", "--stdio"}, {"phpactor", "language-server"}}},
		"ruby":      {candidates: [][]string{{"ruby-lsp"}, {"solargraph", "stdio"}}},
		"sql":       {candidates: [][]string{{"sqls"}}},
	}
	uriFieldKeys = map[string]bool{"uri": true, "targetUri": true, "rootUri": true, "scopeUri": true, "oldUri": true, "newUri": true}
)

func nativeLibcOrder() []string {
	if m, _ := filepath.Glob("/lib/ld-musl-*"); len(m) > 0 {
		return []string{"musl", "glibc"}
	}
	return []string{"glibc", "musl"}
}

func isExec(p string) bool {
	i, err := os.Stat(p)
	return err == nil && i.Mode().IsRegular() && i.Mode()&0111 != 0
}

func nativeLanguageCommand(ctx context.Context, a protocol.Assignment, toolsRoot, bunRoot, lang string) (*exec.Cmd, error) {
	spec, ok := languageSpecs[lang]
	if override, configured := a.LanguageServers[lang]; configured {
		if override.Disabled {
			return nil, errors.New("language server is disabled")
		}
		if len(override.Command) > 0 {
			spec, ok = languageSpec{candidates: [][]string{override.Command}}, true
		}
	}
	if !ok {
		return nil, errors.New("unsupported language")
	}
	env := procutil.FilterLanguageEnvironment(procutil.AssignedEnvironment(os.Environ(), a.RuntimeEnvironment))
	mkCmd := func(bin string, args ...string) *exec.Cmd {
		cmd := procutil.OwnedCommand(ctx, bin, args...)
		cmd.Dir, cmd.Env, cmd.Stderr = a.WorkspaceFolder, env, procutil.NewCappedWriter(os.Stderr, 8<<10)
		return cmd
	}
	if spec.packagedScript != "" {
		if script := filepath.Join(toolsRoot, "node_modules", spec.packagedScript); func() bool { i, e := os.Stat(script); return e == nil && i.Mode().IsRegular() }() {
			for _, libc := range nativeLibcOrder() {
				if bun := filepath.Join(bunRoot, libc, "bun"); isExec(bun) {
					arg := "--stdio"
					if lang == "shell" {
						arg = "start"
					}
					return mkCmd(bun, "--config=/dev/null", "--no-env-file", "--no-install", script, arg), nil
				}
			}
		}
	}
	dirs := []string{}
	for _, entry := range env {
		if pathEnv, ok := strings.CutPrefix(entry, "PATH="); ok {
			dirs = append(dirs, filepath.SplitList(pathEnv)...)
			break
		}
	}
	if a.WorkspaceFolder != "" {
		dirs = append(dirs, filepath.Join(a.WorkspaceFolder, "node_modules", ".bin"))
	}
	for _, cand := range spec.candidates {
		if len(cand) > 0 && filepath.IsAbs(cand[0]) && isExec(cand[0]) {
			return mkCmd(cand[0], cand[1:]...), nil
		}
		for _, dir := range dirs {
			if filepath.IsAbs(dir) && len(cand) > 0 && !strings.ContainsAny(cand[0], `/\\`) && isExec(filepath.Join(dir, cand[0])) {
				return mkCmd(filepath.Join(dir, cand[0]), cand[1:]...), nil
			}
		}
	}
	return nil, errors.New("language server is not installed in this workspace")
}

func readLanguageMessage(r *bufio.Reader) ([]byte, error) {
	hdr, err := textproto.NewReader(r).ReadMIMEHeader()
	if err != nil {
		return nil, err
	}
	n, err := strconv.Atoi(hdr.Get("Content-Length"))
	if err != nil || n < 1 || n > maxLanguageServerBytes {
		return nil, errors.New("invalid language message size")
	}
	body := make([]byte, n)
	_, err = io.ReadFull(r, body)
	return body, err
}

func writeLanguageMessage(w io.Writer, value any) error {
	body, err := json.Marshal(value)
	if err != nil || len(body) > maxLanguageClientBytes {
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
			if k == "changes" {
				if cm, ok := child.(map[string]any); ok {
					out := make(map[string]any, len(cm))
					for uk, edits := range cm {
						if strings.HasPrefix(uk, "file://") || strings.HasPrefix(uk, "kabiro-workspace://") {
							var err error
							if uk, err = convert(uk); err == nil {
								edits, err = mapLanguageURIs(edits, convert, dropFailed)
							}
							if err != nil {
								if dropFailed {
									continue
								}
								return nil, err
							}
						}
						out[uk] = edits
					}
					node[k] = out
					continue
				}
			}
			if text, ok := child.(string); ok && uriFieldKeys[k] {
				mapped, err := convert(text)
				if err != nil {
					return nil, err
				}
				node[k] = mapped
			} else if mapped, err := mapLanguageURIs(child, convert, dropFailed); err != nil {
				return nil, err
			} else {
				node[k] = mapped
			}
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
	}
	return value, nil
}

type warmKey struct {
	lang, workspaceID string
}

const maxPendingLSPRequests = 1024

type pendingClientReq struct {
	gen     uint64
	origID  any
	origKey string
}

type languageSession struct {
	command           *exec.Cmd
	input             io.WriteCloser
	workspaceID, root string
	lang              string
	queue             *procutil.WriteQueue[any]
	wsMu              sync.Mutex
	ws                *protocol.SafeWS
	wsGen             uint64
	stateMu           sync.Mutex
	clientGen         uint64
	nextWireSeq       uint64
	pendingReqs       map[string]pendingClientReq
	origToWire        map[string]string
	initReqID         any
	initResult        any
	hasInitResult     bool
	initializedSent   bool
	openURIs          map[string]struct{}
	dead              chan struct{}
	stopOnce          sync.Once
}

func jsonIDKey(id any) string {
	return fmt.Sprintf("%T:%v", id, id)
}

func isSyntheticWireID(id string) bool {
	if len(id) < 4 || id[0] != 'k' {
		return false
	}
	colon := strings.IndexByte(id, ':')
	return colon > 1 && colon < len(id)-1
}

func (s *languageSession) getWS() *protocol.SafeWS {
	s.wsMu.Lock()
	defer s.wsMu.Unlock()
	return s.ws
}

func (s *languageSession) getWSForGen(gen uint64) *protocol.SafeWS {
	s.wsMu.Lock()
	defer s.wsMu.Unlock()
	if s.wsGen != gen {
		return nil
	}
	return s.ws
}

func (s *languageSession) setWS(gen uint64, ws *protocol.SafeWS) {
	s.wsMu.Lock()
	s.wsGen = gen
	s.ws = ws
	s.wsMu.Unlock()
}

func (s *languageSession) nextClientGen() uint64 {
	s.stateMu.Lock()
	s.clientGen++
	gen := s.clientGen
	s.stateMu.Unlock()
	return gen
}

func (s *languageSession) registerClientReq(gen uint64, origID any) (string, bool) {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if len(s.pendingReqs) >= maxPendingLSPRequests {
		return "", false
	}
	if s.pendingReqs == nil {
		s.pendingReqs = map[string]pendingClientReq{}
		s.origToWire = map[string]string{}
	}
	s.nextWireSeq++
	wireID := fmt.Sprintf("k%d:%d", gen, s.nextWireSeq)
	origKey := jsonIDKey(origID)
	s.pendingReqs[wireID] = pendingClientReq{gen: gen, origID: origID, origKey: origKey}
	s.origToWire[origKey] = wireID
	return wireID, true
}

func (s *languageSession) lookupCancelWireID(gen uint64, origID any) (string, bool) {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	wireID, ok := s.origToWire[jsonIDKey(origID)]
	if !ok {
		return "", false
	}
	req, exists := s.pendingReqs[wireID]
	if !exists || req.gen != gen {
		return "", false
	}
	return wireID, true
}

func (s *languageSession) resolveServerResponseID(wireID any) (origID any, reqGen uint64, drop bool) {
	key, ok := wireID.(string)
	if !ok {
		return wireID, 0, false
	}
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	req, found := s.pendingReqs[key]
	if !found {
		// Drop responses carrying retired/unknown synthetic wire IDs.
		return wireID, 0, isSyntheticWireID(key)
	}
	delete(s.pendingReqs, key)
	if s.origToWire[req.origKey] == key {
		delete(s.origToWire, req.origKey)
	}
	if req.gen != s.clientGen {
		return nil, 0, true
	}
	return req.origID, req.gen, false
}

func (s *languageSession) cancelPendingForGen(gen uint64) []string {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	var stale []string
	for wireID, req := range s.pendingReqs {
		if req.gen == gen {
			stale = append(stale, wireID)
			delete(s.pendingReqs, wireID)
			if s.origToWire[req.origKey] == wireID {
				delete(s.origToWire, req.origKey)
			}
		}
	}
	return stale
}

func (s *languageSession) recordOpenURI(uri string) {
	s.stateMu.Lock()
	if s.openURIs == nil {
		s.openURIs = map[string]struct{}{}
	}
	s.openURIs[uri] = struct{}{}
	s.stateMu.Unlock()
}

func (s *languageSession) recordCloseURI(uri string) {
	s.stateMu.Lock()
	delete(s.openURIs, uri)
	s.stateMu.Unlock()
}

func (s *languageSession) takeOpenURIs() []string {
	s.stateMu.Lock()
	uris := make([]string, 0, len(s.openURIs))
	for uri := range s.openURIs {
		uris = append(uris, uri)
	}
	clear(s.openURIs)
	s.stateMu.Unlock()
	return uris
}

func (s *languageSession) isAlive() bool {
	if s.dead == nil {
		return false
	}
	select {
	case <-s.dead:
		return false
	default:
		return true
	}
}

type Manager struct {
	ctx        context.Context
	assignment protocol.Assignment
	mutex      sync.Mutex
	sessions   map[*languageSession]*websocket.Conn
	warm       map[warmKey]*languageSession
	readers    sync.WaitGroup
	stopping   bool
	starting   int
}

func NewManager(ctx context.Context, a protocol.Assignment) *Manager {
	return &Manager{
		ctx:        ctx,
		assignment: a,
		sessions:   map[*languageSession]*websocket.Conn{},
		warm:       map[warmKey]*languageSession{},
	}
}

func (m *Manager) AvailableLanguages() []string {
	langs := map[string]bool{}
	for lang := range languageSpecs {
		langs[lang] = true
	}
	for lang := range m.assignment.LanguageServers {
		langs[lang] = true
	}
	available := []string{}
	for lang := range langs {
		if _, err := nativeLanguageCommand(m.ctx, m.assignment, NativeToolsRoot, NativeBunRoot, lang); err == nil {
			available = append(available, lang)
		}
	}
	slices.Sort(available)
	return available
}

func (m *Manager) takeWarmSession(lang, workspaceID string) *languageSession {
	key := warmKey{lang: lang, workspaceID: workspaceID}
	m.mutex.Lock()
	sess := m.warm[key]
	if sess != nil {
		delete(m.warm, key)
	}
	m.mutex.Unlock()
	if sess != nil && !sess.isAlive() {
		m.closeSession(sess)
		return nil
	}
	return sess
}

func (m *Manager) evictOneWarmLocked() *languageSession {
	for k, s := range m.warm {
		delete(m.warm, k)
		return s
	}
	return nil
}

func (m *Manager) parkOrCloseSession(s *languageSession, conn *websocket.Conn, gen uint64) {
	s.setWS(0, nil)
	s.stateMu.Lock()
	canPark := s.hasInitResult && s.initializedSent
	s.stateMu.Unlock()
	if !canPark || !s.isAlive() || m.ctx.Err() != nil {
		m.closeSession(s)
		return
	}
	for _, wireID := range s.cancelPendingForGen(gen) {
		if s.queue.Enqueue(map[string]any{
			"jsonrpc": "2.0",
			"method":  "$/cancelRequest",
			"params":  map[string]any{"id": wireID},
		}) != nil {
			m.closeSession(s)
			return
		}
	}
	for _, uri := range s.takeOpenURIs() {
		if s.queue.Enqueue(map[string]any{
			"jsonrpc": "2.0",
			"method":  "textDocument/didClose",
			"params":  map[string]any{"textDocument": map[string]any{"uri": uri}},
		}) != nil {
			m.closeSession(s)
			return
		}
	}
	var replaced *languageSession
	m.mutex.Lock()
	if m.stopping || m.ctx.Err() != nil {
		m.mutex.Unlock()
		m.closeSession(s)
		return
	}
	if m.sessions[s] == conn {
		delete(m.sessions, s)
	}
	key := warmKey{lang: s.lang, workspaceID: s.workspaceID}
	replaced = m.warm[key]
	m.warm[key] = s
	m.mutex.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
	if replaced != nil && replaced != s {
		m.closeSession(replaced)
	}
}

func (m *Manager) ServeWebSocket(w http.ResponseWriter, r *http.Request, lang, workspaceID string) {
	if !m.assignment.Interactive || !protocol.ChannelPattern.MatchString(lang) || !protocol.IdentityPattern.MatchString(workspaceID) {
		http.Error(w, "Language tools are unavailable for this Workspace.", http.StatusForbidden)
		return
	}
	reused := m.takeWarmSession(lang, workspaceID)
	var evicted *languageSession
	m.mutex.Lock()
	if m.stopping || m.ctx.Err() != nil || len(m.sessions)+m.starting >= 6 {
		m.mutex.Unlock()
		if reused != nil {
			m.closeSession(reused)
		}
		http.Error(w, "Language tools are at capacity.", http.StatusServiceUnavailable)
		return
	}
	if reused == nil && len(m.sessions)+m.starting+len(m.warm) >= 6 {
		evicted = m.evictOneWarmLocked()
	}
	m.starting++
	m.readers.Add(1)
	m.mutex.Unlock()
	if evicted != nil {
		m.closeSession(evicted)
	}
	reserved := true
	defer func() {
		m.mutex.Lock()
		if reserved {
			m.starting--
		}
		m.mutex.Unlock()
		m.readers.Done()
	}()

	var (
		sess   *languageSession
		output io.ReadCloser
	)
	if reused != nil {
		sess = reused
	} else {
		cmd, err := nativeLanguageCommand(m.ctx, m.assignment, NativeToolsRoot, NativeBunRoot, lang)
		if err != nil {
			http.Error(w, "Language tools are unavailable in this Project.", http.StatusServiceUnavailable)
			return
		}
		input, errIn := cmd.StdinPipe()
		var errOut error
		output, errOut = cmd.StdoutPipe()
		if errIn != nil || errOut != nil || cmd.Start() != nil {
			if input != nil {
				_ = input.Close()
			}
			if output != nil {
				_ = output.Close()
			}
			http.Error(w, "Language tools could not start in this Project.", http.StatusServiceUnavailable)
			return
		}
		sess = &languageSession{
			command: cmd, input: input, workspaceID: workspaceID, root: m.assignment.WorkspaceFolder, lang: lang,
			queue: procutil.NewWriteQueue[any](128), dead: make(chan struct{}),
		}
	}
	abortNew := func() {
		if reused != nil {
			m.closeSession(sess)
			return
		}
		_ = sess.input.Close()
		_ = output.Close()
		procutil.StopAssignedProcess(sess.command)
		_ = sess.command.Wait()
	}
	conn, err := protocol.WSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		abortNew()
		return
	}
	conn.SetReadLimit(maxLanguageClientBytes)
	_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(90 * time.Second)) })
	_ = conn.SetCompressionLevel(flate.BestSpeed)
	safeWS := &protocol.SafeWS{Conn: conn, Timeout: 10 * time.Second}
	clientGen := sess.nextClientGen()
	sess.setWS(clientGen, safeWS)

	m.mutex.Lock()
	if m.stopping || m.ctx.Err() != nil {
		m.mutex.Unlock()
		_ = conn.Close()
		abortNew()
		return
	}
	m.starting--
	reserved = false
	m.sessions[sess] = conn
	pingDone := make(chan struct{})
	if reused == nil {
		m.readers.Go(func() { m.read(sess, output) })
		m.readers.Go(func() { m.writeLoop(sess) })
	}
	m.readers.Go(func() { safeWS.PingLoop(m.ctx, pingDone, 30*time.Second, func() { _ = conn.Close() }) })
	m.mutex.Unlock()
	defer func() { close(pingDone); m.parkOrCloseSession(sess, conn, clientGen) }()

	for {
		mt, body, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		var value map[string]any
		if len(body) > maxLanguageClientBytes || mt != websocket.TextMessage || json.Unmarshal(body, &value) != nil || value["jsonrpc"] != "2.0" {
			return
		}
		method, _ := value["method"].(string)
		if method == "initialize" {
			sess.stateMu.Lock()
			hasCached := sess.hasInitResult
			cachedResult := sess.initResult
			sess.stateMu.Unlock()
			if hasCached {
				if id, hasID := value["id"]; hasID {
					if encoded, mErr := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": cachedResult}); mErr == nil {
						if safeWS.Write(websocket.TextMessage, encoded) != nil {
							return
						}
					}
				}
				continue
			}
			params, ok := value["params"].(map[string]any)
			if !ok {
				return
			}
			rootURI := (&url.URL{Scheme: "kabiro-workspace", Host: sess.workspaceID, Path: "/"}).String()
			params["processId"], params["rootPath"], params["rootUri"] = nil, sess.root, rootURI
			params["workspaceFolders"] = []any{map[string]any{"uri": rootURI, "name": "Workspace"}}
			if lang == "typescript" || lang == "javascript" || lang == "tsx" || lang == "jsx" {
				params["initializationOptions"] = map[string]any{"disableAutomaticTypingAcquisition": true, "tsserver": map[string]any{"useSyntaxServer": "auto"}}
			}
			if lang == "astro" || lang == "vue" {
				params["initializationOptions"] = map[string]any{"typescript": map[string]any{"tsdk": filepath.Join(NativeToolsRoot, "node_modules", "typescript", "lib")}}
				if lang == "vue" {
					params["initializationOptions"].(map[string]any)["vue"] = map[string]any{"hybridMode": false}
				}
			}
		} else if method == "initialized" {
			sess.stateMu.Lock()
			alreadyInitialized := sess.initializedSent
			sess.stateMu.Unlock()
			if alreadyInitialized {
				continue
			}
		} else if method == "$/cancelRequest" {
			params, ok := value["params"].(map[string]any)
			if !ok {
				continue
			}
			origID, hasID := params["id"]
			if !hasID {
				continue
			}
			wireID, ok := sess.lookupCancelWireID(clientGen, origID)
			if !ok {
				continue
			}
			params["id"] = wireID
		}
		if origID, hasID := value["id"]; hasID && method != "" {
			wireID, ok := sess.registerClientReq(clientGen, origID)
			if !ok {
				return
			}
			value["id"] = wireID
			if method == "initialize" {
				sess.stateMu.Lock()
				sess.initReqID = wireID
				sess.stateMu.Unlock()
			}
		}
		mapped, err := mapLanguageURIs(value, func(raw string) (string, error) { return workspaceToFileURI(sess.workspaceID, sess.root, raw) }, false)
		if err != nil {
			return
		}
		if method == "textDocument/didOpen" || method == "textDocument/didClose" {
			if mObj, ok := mapped.(map[string]any); ok {
				if params, ok := mObj["params"].(map[string]any); ok {
					if td, ok := params["textDocument"].(map[string]any); ok {
						if uri, ok := td["uri"].(string); ok && uri != "" {
							if method == "textDocument/didOpen" {
								sess.recordOpenURI(uri)
							} else {
								sess.recordCloseURI(uri)
							}
						}
					}
				}
			}
		}
		if sess.queue.Enqueue(mapped) != nil {
			return
		}
		if method == "initialized" {
			sess.stateMu.Lock()
			sess.initializedSent = true
			sess.stateMu.Unlock()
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

func (m *Manager) read(s *languageSession, output io.ReadCloser) {
	defer func() {
		if s.dead != nil {
			close(s.dead)
		}
		_ = output.Close()
		_ = s.command.Wait()
		m.closeSession(s)
	}()
	reader := bufio.NewReaderSize(output, 8<<10)
	for {
		body, err := readLanguageMessage(reader)
		var value map[string]any
		if err != nil || json.Unmarshal(body, &value) != nil {
			return
		}
		var targetGen uint64
		if method, ok := value["method"].(string); ok {
			if id, req := value["id"]; req {
				resp := map[string]any{"jsonrpc": "2.0", "id": id}
				switch method {
				case "workspace/configuration":
					resp["result"] = s.configuration(value["params"])
				case "client/registerCapability", "window/workDoneProgress/create":
					resp["result"] = nil
				default:
					resp["error"] = map[string]any{"code": -32601, "message": "method unsupported"}
				}
				if s.queue.Enqueue(resp) != nil {
					return
				}
				continue
			}
			if method != "textDocument/publishDiagnostics" {
				continue
			}
		} else if id, hasID := value["id"]; hasID {
			if _, hasErr := value["error"]; !hasErr {
				s.stateMu.Lock()
				if !s.hasInitResult && s.initReqID != nil && fmt.Sprint(s.initReqID) == fmt.Sprint(id) {
					s.initResult = value["result"]
					s.hasInitResult = true
				}
				s.stateMu.Unlock()
			}
			origID, reqGen, drop := s.resolveServerResponseID(id)
			if drop {
				continue
			}
			targetGen = reqGen
			value["id"] = origID
		}
		mapped, err := mapLanguageURIs(value, func(raw string) (string, error) { return fileToWorkspaceURI(s.workspaceID, s.root, raw) }, true)
		encoded, mErr := json.Marshal(mapped)
		if err != nil || mErr != nil || len(encoded) > maxLanguageServerBytes {
			id, req := value["id"]
			if !req {
				continue
			}
			if encoded, mErr = json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": nil}); mErr != nil {
				return
			}
		}
		if m.ctx.Err() != nil {
			return
		}
		var ws *protocol.SafeWS
		if targetGen != 0 {
			ws = s.getWSForGen(targetGen)
		} else {
			ws = s.getWS()
		}
		if ws != nil {
			_ = ws.Write(websocket.TextMessage, encoded)
		}
	}
}

func (s *languageSession) configuration(params any) []any {
	analysis := map[string]any{"diagnosticMode": "openFilesOnly", "typeCheckingMode": "basic"}
	python := map[string]any{"analysis": analysis}
	venv := ""
	if s.command != nil {
		for _, e := range s.command.Env {
			if v, ok := strings.CutPrefix(e, "VIRTUAL_ENV="); ok {
				venv = v
				break
			}
		}
	}
	for _, c := range []string{filepath.Join(venv, "bin/python"), filepath.Join(s.root, ".venv/bin/python")} {
		if st, err := os.Stat(c); filepath.IsAbs(c) && err == nil && !st.IsDir() {
			python["pythonPath"] = c
			break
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
	key := warmKey{lang: s.lang, workspaceID: s.workspaceID}
	if m.warm[key] == s {
		delete(m.warm, key)
	}
	m.mutex.Unlock()
	s.setWS(0, nil)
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
	for _, s := range m.warm {
		list = append(list, s)
	}
	clear(m.warm)
	m.mutex.Unlock()
	for _, s := range list {
		m.closeSession(s)
	}
	m.readers.Wait()
}
