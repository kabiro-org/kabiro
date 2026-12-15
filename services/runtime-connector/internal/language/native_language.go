package language

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// The native image volume exposes the entire tools image, not just /opt/kabiro.
// Its packaged libc variants stay read-only; there is no injected runtime/ tree.
const (
	NativeToolsRoot        = "/opt/kabiro-tools" + ToolsRoot
	NativeBunRoot          = "/opt/kabiro-tools/opt/kabiro/opencode"
	maxLanguageStderrBytes = 8 << 10
	maxProbeStderrBytes    = 4 << 10
)

type cachedNativeBun struct {
	mu   sync.Mutex
	path atomic.Pointer[string]
}

var (
	nativeBunCacheMu sync.Mutex
	nativeBunCache   = map[string]*cachedNativeBun{}
	libcOrderOnce    sync.Once
	libcOrder        []string
)

func nativeLibcOrder() []string {
	libcOrderOnce.Do(func() {
		if matches, err := filepath.Glob("/lib/ld-musl-*"); err == nil && len(matches) > 0 {
			libcOrder = []string{"musl", "glibc"}
			return
		}
		libcOrder = []string{"glibc", "musl"}
	})
	return libcOrder
}

func nativeBunEntry(bunRoot string) *cachedNativeBun {
	nativeBunCacheMu.Lock()
	defer nativeBunCacheMu.Unlock()
	entry := nativeBunCache[bunRoot]
	if entry == nil {
		entry = &cachedNativeBun{}
		nativeBunCache[bunRoot] = entry
	}
	return entry
}

func resolveNativeBun(ctx context.Context, assignment protocol.Assignment, bunRoot string, environment []string) (string, error) {
	entry := nativeBunEntry(bunRoot)
	if cached := entry.path.Load(); cached != nil {
		return *cached, nil
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if cached := entry.path.Load(); cached != nil {
		return *cached, nil
	}
	probeContext, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var diagnostics []string
	for _, libc := range nativeLibcOrder() {
		bun := filepath.Join(bunRoot, libc, "bun")
		// Execute the shipped binary against the Project's own loader/libc.
		// Merely finding a loader or running Project-selected ldd does not prove
		// the packaged Bun ABI works. Never install a loader or select PATH's bun.
		var stderr bytes.Buffer
		probe := exec.CommandContext(probeContext, bun, "--version")
		probe.Dir = assignment.WorkspaceFolder
		probe.Env = environment
		probe.Stdout = io.Discard
		probe.Stderr = procutil.NewCappedWriter(&stderr, maxProbeStderrBytes)
		procutil.PrepareAssignedProcess(probe)
		probe.Cancel = func() error { procutil.StopAssignedProcess(probe); return nil }
		err := probe.Start()
		if err == nil {
			err = probe.Wait()
		}
		if probeContext.Err() != nil {
			return "", probeContext.Err()
		}
		if err != nil {
			if msg := strings.TrimSpace(stderr.String()); msg != "" {
				diagnostics = append(diagnostics, libc+": "+msg)
			}
			continue
		}
		resolved := bun
		entry.path.Store(&resolved)
		return bun, nil
	}
	if len(diagnostics) > 0 {
		fmt.Fprintf(os.Stderr, "kabiro native language bun probe failed: %s\n", strings.Join(diagnostics, "; "))
	}
	return "", errors.New("native language tools require a runnable packaged glibc or musl Bun")
}

func nativeLanguageCommand(ctx context.Context, assignment protocol.Assignment, toolsRoot, bunRoot, language string) (*exec.Cmd, error) {
	script := ""
	switch language {
	case "typescript":
		script = "typescript-language-server/lib/cli.mjs"
	case "python":
		script = "pyright/langserver.index.js"
	default:
		return nil, errors.New("unsupported native language")
	}
	script = filepath.Join(toolsRoot, "node_modules", script)
	if info, err := os.Stat(script); err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("native language server is not packaged")
	}
	environment := languageEnvironment(procutil.AssignedEnvironment(os.Environ(), assignment.RuntimeEnvironment))
	bun, err := resolveNativeBun(ctx, assignment, bunRoot, environment)
	if err != nil {
		return nil, err
	}
	command := exec.CommandContext(ctx, bun, "--config=/dev/null", "--no-env-file", "--no-install", script, "--stdio")
	command.Dir = assignment.WorkspaceFolder
	command.Env = environment
	command.Stderr = procutil.NewCappedWriter(os.Stderr, maxLanguageStderrBytes)
	procutil.PrepareAssignedProcess(command)
	return command, nil
}
