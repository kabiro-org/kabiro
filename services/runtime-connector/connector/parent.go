package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"kabiro.dev/services/runtime-connector/internal/browser"
	"kabiro.dev/services/runtime-connector/internal/gitops"
	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/skills"
)

const (
	reviewProbeTimeout  = 30 * time.Second
	reviewProbeMaxBytes = 16 * 1024
)

func handleSourceOperation(ctx context.Context, a protocol.Assignment, msg protocol.Message) protocol.Message {
	resp := protocol.Message{Type: "operation-response", OperationID: msg.OperationID, Action: msg.Action}
	if msg.OperationID == "" {
		resp.Error = "operation identity is required"
		return resp
	}
	var err error
	switch msg.Action {
	case "workspace-git":
		resp.Data, err = gitops.PersonalGit(ctx, a, msg)
	case "skills-install":
		err = skills.InstallAdmittedSkills(ctx, a, msg.Data)
	case "git-prepare-commit", "git-prepare-integration":
		resp.CommitSHA, err = gitops.PrepareCommit(ctx, a.WorkspaceFolder, msg)
	case "git-push":
		resp.RemoteSHA, err = gitops.PushCommit(ctx, a.WorkspaceFolder, msg)
	case "browser-inspection":
		resp.Data, err = handleBrowserInspection(ctx, a, msg)
	case "review-probe":
		resp.Data, err = handleReviewProbe(ctx, a, msg)
	default:
		err = errors.New("unsupported operation")
	}
	resp.Error = protocol.ErrorText(err)
	return resp
}

func isReadOnlySourceOperation(msg protocol.Message) bool {
	if msg.Action == "browser-inspection" {
		return true
	}
	var probe struct{ Action string }
	return msg.Action == "workspace-git" && json.Unmarshal([]byte(msg.Data), &probe) == nil &&
		(probe.Action == "status" || probe.Action == "diff" || probe.Action == "show")
}

func handleBrowserInspection(ctx context.Context, a protocol.Assignment, msg protocol.Message) (string, error) {
	scope, app, err := browser.DecodeInspectionRequest(msg, a)
	if err != nil {
		return "", err
	}
	bounded, cancel := context.WithTimeout(ctx, procutil.BrowserCallTimeout)
	defer cancel()
	if !slices.ContainsFunc(a.Channels, func(ch protocol.Channel) bool { return ch.Kind == "app" && ch.Name == app }) {
		return "", errors.New("browser App is not declared in this Workspace")
	}
	status, err := gitops.ReadPorcelainStatus(bounded, a.WorkspaceFolder)
	if err != nil {
		return "", errors.New("browser checkout modification state is unavailable")
	}
	data, err := json.Marshal(&browser.InspectionContext{
		SessionID: scope.SessionID, TurnID: scope.TurnID, AttemptID: a.RuntimeAttemptID,
		App: app, HeadCommit: status.Head, WorkingTreeModified: len(status.Files) > 0, ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
	})
	return string(data), err
}

type boundedBuffer struct {
	buf       bytes.Buffer
	truncated bool
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	rem := reviewProbeMaxBytes - b.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = b.buf.Write(p[:rem])
			b.truncated = true
		} else {
			_, _ = b.buf.Write(p)
		}
	} else if len(p) > 0 {
		b.truncated = true
	}
	return len(p), nil
}

func sanitizedProbeEnv() []string {
	env := []string{"HOME=/tmp", "CI=1", "GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1"}
	for _, name := range []string{"PATH", "TMPDIR", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"} {
		if value, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+value)
		}
	}
	return env
}

func linkProbeDependencies(workspaceDir, probeDir string) {
	for _, name := range []string{"node_modules", ".venv", "venv", "vendor"} {
		src := filepath.Join(workspaceDir, name)
		dst := filepath.Join(probeDir, name)
		if info, err := os.Stat(src); err != nil || !info.IsDir() {
			continue
		}
		if _, err := os.Lstat(dst); err == nil {
			continue
		}
		_ = os.Symlink(src, dst)
	}
}

func handleReviewProbe(ctx context.Context, a protocol.Assignment, msg protocol.Message) (string, error) {
	var req struct {
		Command   string `json:"command"`
		CommitSHA string `json:"commitSha"`
	}
	if err := json.Unmarshal([]byte(msg.Data), &req); err != nil {
		return "", errors.New("invalid review probe request")
	}
	req.Command = strings.TrimSpace(req.Command)
	req.CommitSHA = strings.TrimSpace(req.CommitSHA)
	if req.Command == "" || len(req.Command) > 500 || !protocol.ValidCommitSHA(req.CommitSHA) {
		return "", errors.New("review probe requires a bounded command and commitSha")
	}
	bounded, cancel := context.WithTimeout(ctx, reviewProbeTimeout)
	defer cancel()
	gitOptions := gitops.RunOptions{Workspace: a.WorkspaceFolder, Config: []string{"-c", "filter.*.smudge=", "-c", "filter.*.clean="}}
	// Git config keys do not support wildcards. Override every configured
	// driver, including process filters, before materializing the checkout.
	filters, filterErr := gitops.Run(bounded, gitops.RunOptions{Workspace: a.WorkspaceFolder, MaxBytes: 64 << 10}, "config", "--name-only", "--get-regexp", `^filter\..*\.(smudge|clean|process|required)$`)
	if filterErr != nil {
		var exitErr *exec.ExitError
		if !errors.As(filterErr, &exitErr) || exitErr.ExitCode() != 1 {
			return "", errors.New("review probe Git filters are unavailable")
		}
	}
	for key := range strings.SplitSeq(filters, "\n") {
		if key != "" {
			value := ""
			if strings.HasSuffix(key, ".required") {
				value = "false"
			}
			gitOptions.Config = append(gitOptions.Config, "-c", key+"="+value)
		}
	}
	gitOptions.MaxBytes = 1 << 20
	head, headErr := gitops.Run(bounded, gitOptions, "rev-parse", "HEAD")
	status, statusErr := gitops.Run(bounded, gitOptions, "status", "--porcelain", "--untracked-files=normal")
	if headErr != nil || statusErr != nil {
		return "", errors.New("review probe checkout state is unavailable")
	}
	if head != req.CommitSHA || status != "" {
		return "", errors.New("review probe requires a clean checkout matching the reviewed commit")
	}
	tmpRoot, err := os.MkdirTemp("", "kabiro-review-probe-*")
	if err != nil {
		return "", errors.New("could not allocate ephemeral probe sandbox")
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()
	probeDir := filepath.Join(tmpRoot, "work")
	addCmd := gitops.Command(bounded, gitOptions, "worktree", "add", "--detach", "--", probeDir, req.CommitSHA)
	if out, addErr := addCmd.CombinedOutput(); addErr != nil {
		return "", errors.New("could not materialize detached probe checkout: " + strings.TrimSpace(string(out)))
	}
	defer func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanupCancel()
		_ = gitops.Command(cleanupCtx, gitOptions, "worktree", "remove", "--force", "--", probeDir).Run()
	}()
	linkProbeDependencies(a.WorkspaceFolder, probeDir)

	var output boundedBuffer
	cmd := procutil.OwnedCommand(bounded, "sh", "-c", req.Command)
	// Review probes also run on the host, where assigned-process helpers
	// do not isolate groups. Own descendants there as well as in Linux Actors.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		return nil
	}
	cmd.Dir = probeDir
	cmd.Env = sanitizedProbeEnv()
	cmd.Stdout = &output
	cmd.Stderr = &output
	runErr := cmd.Run()
	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.Is(bounded.Err(), context.DeadlineExceeded) {
			exitCode = 124
			_, _ = output.Write([]byte("\n[review_probe timed out after 30s]"))
		} else if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return "", runErr
		}
	}
	text := output.buf.String()
	if output.truncated {
		text += "\n[Output truncated at 16 KiB]"
	}
	res, err := json.Marshal(struct {
		ExitCode int    `json:"exitCode"`
		Output   string `json:"output"`
	}{ExitCode: exitCode, Output: text})
	return string(res), err
}
