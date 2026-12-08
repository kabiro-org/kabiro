package language

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// The native image volume exposes the entire tools image, not just /opt/kabiro.
// Its packaged libc variants stay read-only; there is no injected runtime/ tree.
const (
	NativeToolsRoot = "/opt/kabiro-tools" + ToolsRoot
	NativeBunRoot   = "/opt/kabiro-tools/opt/kabiro/opencode"
)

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
	probeContext, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for _, libc := range []string{"glibc", "musl"} {
		bun := filepath.Join(bunRoot, libc, "bun")
		// Execute the shipped binary against the Project's own loader/libc.
		// Merely finding a loader or running Project-selected ldd does not prove
		// the packaged Bun ABI works. Never install a loader or select PATH's bun.
		probe := exec.CommandContext(probeContext, bun, "--version")
		probe.Dir = assignment.WorkspaceFolder
		probe.Env = environment
		probe.Stdout, probe.Stderr = io.Discard, io.Discard
		procutil.PrepareAssignedProcess(probe)
		probe.Cancel = func() error { procutil.StopAssignedProcess(probe); return nil }
		err := assignment.StartNativeWriter(probe.Start)
		if err == nil {
			err = probe.Wait()
		}
		if probeContext.Err() != nil {
			return nil, probeContext.Err()
		}
		if err != nil {
			continue
		}
		command := exec.CommandContext(ctx, bun, script, "--stdio")
		command.Dir = assignment.WorkspaceFolder
		command.Env = environment
		command.Stderr = io.Discard
		procutil.PrepareAssignedProcess(command)
		return command, nil
	}
	return nil, errors.New("native language tools require a runnable packaged glibc or musl Bun")
}
