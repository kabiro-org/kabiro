package language

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// The native image volume exposes the entire tools image, not just /opt/kabiro.
// Its packaged libc variants stay read-only; there is no injected runtime/ tree.
const (
	NativeToolsRoot        = "/opt/kabiro-tools" + ToolsRoot
	NativeBunRoot          = "/opt/kabiro-tools/opt/kabiro/opencode"
	maxLanguageStderrBytes = 8 << 10
)

var (
	libcOrderOnce sync.Once
	libcOrder     []string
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

func resolveNativeBun(bunRoot string) (string, error) {
	for _, libc := range nativeLibcOrder() {
		bun := filepath.Join(bunRoot, libc, "bun")
		if info, err := os.Stat(bun); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return bun, nil
		}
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
	bun, err := resolveNativeBun(bunRoot)
	if err != nil {
		return nil, err
	}
	command := exec.CommandContext(ctx, bun, "--config=/dev/null", "--no-env-file", "--no-install", script, "--stdio")
	command.Dir = assignment.WorkspaceFolder
	command.Env = languageEnvironment(procutil.AssignedEnvironment(os.Environ(), assignment.RuntimeEnvironment))
	command.Stderr = procutil.NewCappedWriter(os.Stderr, maxLanguageStderrBytes)
	procutil.PrepareAssignedProcess(command)
	return command, nil
}
