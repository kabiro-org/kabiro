package gitops

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
	"kabiro.dev/services/runtime-connector/internal/trust"
)

var hardenedGitConfig = []string{
	"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
	"-c", "credential.helper=", "-c", "commit.gpgSign=false", "-c", "protocol.ext.allow=never",
}

var gitEnvironmentAllowlist = []string{
	"PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
	"SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "CURL_CA_BUNDLE",
	"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
	"http_proxy", "https_proxy", "no_proxy", "all_proxy",
}

// RunOptions configures a hardened Git invocation via Run or Command.
type RunOptions struct {
	Workspace   string
	Config      []string
	Env         []string
	ExtraEnv    []string
	UID, GID    int  // when > 0 (or DevUser), drops credentials if running as root
	DevUser     bool // shorthand for UID/GID 1000
	MaxBytes    int  // > 0 caps output via a strict bounded buffer
	MaxBytesErr error
	SplitStderr bool // captures stdout only (exec.Cmd.Output semantics)
	DiscardErr  bool // discards stderr (requires SplitStderr or MaxBytes)
	NoTrim      bool
}

func hardenedGitEnv(droppingToNonRoot bool, extra ...string) []string {
	env := []string{
		"HOME=/nonexistent", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_ATTR_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "GIT_ALLOW_PROTOCOL=file:http:https",
	}
	privateTrust := filepath.Join(trust.BootstrapStateDirectory, "trust.pem")
	for _, name := range gitEnvironmentAllowlist {
		if val, ok := os.LookupEnv(name); ok {
			if droppingToNonRoot && (name == "GIT_SSL_CAINFO" || name == "SSL_CERT_FILE") && val == privateTrust {
				if _, err := os.Stat(trust.ProjectTrustFile); err == nil {
					val = trust.ProjectTrustFile
				}
			}
			env = append(env, name+"="+val)
		}
	}
	return append(env, extra...)
}

// Command builds a hardened Git process with scrubbed environment and optional privilege drop.
func Command(ctx context.Context, opts RunOptions, args ...string) *exec.Cmd {
	uid, gid := opts.UID, opts.GID
	if opts.DevUser {
		uid, gid = 1000, 1000
	}
	base := append([]string{}, hardenedGitConfig...)
	if opts.Workspace != "" {
		base = append(base, "-c", "safe.directory="+opts.Workspace)
	}
	base = append(base, opts.Config...)
	if opts.Workspace != "" {
		base = append(base, "-C", opts.Workspace)
	}
	cmd := procutil.OwnedCommand(ctx, "git", append(base, args...)...)
	dropping := false
	if os.Geteuid() == 0 && uid > 0 && gid > 0 {
		if cmd.SysProcAttr == nil {
			cmd.SysProcAttr = &syscall.SysProcAttr{}
		}
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{}}
		dropping = true
	}
	if opts.Env != nil {
		cmd.Env = opts.Env
	} else {
		cmd.Env = hardenedGitEnv(dropping, opts.ExtraEnv...)
	}
	return cmd
}

// Run executes a hardened Git command and returns its output.
func Run(ctx context.Context, opts RunOptions, args ...string) (string, error) {
	cmd := Command(ctx, opts, args...)
	var out string
	var err error
	switch {
	case opts.MaxBytes > 0:
		limitErr := opts.MaxBytesErr
		if limitErr == nil {
			limitErr = errors.New("git output exceeds its bound")
		}
		buf := procutil.NewStrictBoundedBuffer(opts.MaxBytes, limitErr)
		cmd.Stdout, cmd.Stderr = buf, buf
		if opts.DiscardErr {
			cmd.Stderr = io.Discard
		}
		err, out = cmd.Run(), buf.String()
		if buf.Truncated() {
			return out, limitErr
		}
	case opts.SplitStderr:
		raw, e := cmd.Output()
		out, err = string(raw), e
	default:
		raw, e := cmd.CombinedOutput()
		out, err = string(raw), e
	}
	if !opts.NoTrim {
		out = strings.TrimSpace(out)
	}
	if err != nil {
		if opts.SplitStderr || opts.MaxBytes > 0 {
			return out, err
		}
		sub := ""
		if len(args) > 0 {
			sub = args[0]
		}
		return "", fmt.Errorf("git %s failed: %w: %s", sub, err, out)
	}
	return out, nil
}

func HardenedGitCommand(ctx context.Context, workspace string, config []string, args ...string) *exec.Cmd {
	return Command(ctx, RunOptions{Workspace: workspace, Config: config}, args...)
}

func GitOutput(ctx context.Context, workspace string, args ...string) (string, error) {
	return Run(ctx, RunOptions{Workspace: workspace, DevUser: true}, args...)
}

func commitArgs(authorName, authorEmail, message, operationID string) []string {
	return []string{
		"-c", "user.name=" + authorName, "-c", "user.email=" + authorEmail,
		"commit", "--cleanup=verbatim", "-m", message + "\n\nKabiro-Operation: " + operationID,
	}
}

func fetchNoWriteArgs(repoURL, refspec string) []string {
	return []string{"fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "--", repoURL, refspec}
}

func porcelainPushConfirmed(output, ref string) bool {
	target := ":" + ref + "\t"
	for _, line := range strings.Split(output, "\n") {
		if len(line) > 0 && strings.Contains(line, target) && strings.ContainsRune(" \t=*", rune(line[0])) {
			return true
		}
	}
	return false
}

func PrepareCommit(ctx context.Context, workspace string, msg protocol.Message) (string, error) {
	if msg.OperationID == "" || msg.ExpectedSHA == "" || msg.CommitMessage == "" || msg.AuthorName == "" || msg.AuthorEmail == "" {
		return "", errors.New("commit operation is incomplete")
	}
	timeout := procutil.GitOperationTimeout
	if msg.Action == "git-prepare-integration" {
		timeout = procutil.GitRemoteTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	git := func(args ...string) (string, error) { return GitOutput(ctx, workspace, args...) }
	head, err := git("rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	commitMessage := msg.CommitMessage + "\n\nKabiro-Operation: " + msg.OperationID
	expectedParents := msg.ExpectedSHA
	if msg.MergeParentSHA != "" {
		if !protocol.ValidCommitSHA(msg.MergeParentSHA) || msg.MergeParentSHA == msg.ExpectedSHA {
			return "", errors.New("integration parent is invalid")
		}
		expectedParents += " " + msg.MergeParentSHA
	}
	if head != msg.ExpectedSHA {
		body, bodyErr := git("show", "-s", "--format=%B", "HEAD")
		parents, parentErr := git("show", "-s", "--format=%P", "HEAD")
		if bodyErr == nil && parentErr == nil && body == strings.TrimSpace(commitMessage) && parents == expectedParents {
			return head, nil
		}
		return "", errors.New("workspace HEAD no longer matches the commit intent")
	}
	if msg.Action == "git-prepare-integration" {
		if msg.MergeParentSHA == "" || msg.RepositoryURL == "" {
			return "", errors.New("integration intent is incomplete")
		}
		if !repositoryurl.Valid(msg.RepositoryURL) {
			return "", errors.New("integration source is not an admitted repository URL")
		}
		if status, err := git("status", "--porcelain"); err != nil || status != "" {
			return "", errors.New("integration requires a clean checkout")
		}
		if _, err := git("rev-parse", "--verify", "MERGE_HEAD"); err == nil {
			return "", errors.New("another integration is already in progress")
		}
		env, cleanCreds, err := commitGitEnvironment(msg)
		if err != nil {
			return "", errors.New("integration credentials are unavailable")
		}
		defer cleanCreds()
		if _, err := Run(ctx, RunOptions{
			Workspace: workspace, Env: env,
			Config: []string{"-c", "http.followRedirects=false", "-c", "transfer.unpackLimit=1"},
		}, fetchNoWriteArgs(msg.RepositoryURL, msg.MergeParentSHA)...); err != nil {
			return "", errors.New("integration source could not be fetched")
		}
		if _, err := git("-c", "user.name="+msg.AuthorName, "-c", "user.email="+msg.AuthorEmail,
			"merge", "--no-ff", "--no-commit", msg.MergeParentSHA); err != nil {
			if unmerged, e := git("ls-files", "--unmerged"); e == nil && unmerged != "" {
				return "", errors.New("integration has conflicts")
			}
			return "", errors.New("integration outcome is unconfirmed")
		}
	}
	mergeHead, mergeErr := git("rev-parse", "--verify", "MERGE_HEAD")
	if msg.MergeParentSHA != "" {
		if mergeErr != nil || mergeHead != msg.MergeParentSHA {
			return "", errors.New("workspace merge no longer matches the integration intent")
		}
	} else if mergeErr == nil {
		return "", errors.New("an ordinary commit cannot accept an unadmitted merge")
	}
	if status, err := git("status", "--porcelain"); err != nil {
		return "", err
	} else if status == "" && msg.MergeParentSHA == "" {
		return "", errors.New("workspace has no changes to commit")
	}
	if _, err := git("add", "-A"); err != nil {
		return "", err
	}
	if _, err := git(commitArgs(msg.AuthorName, msg.AuthorEmail, msg.CommitMessage, msg.OperationID)...); err != nil {
		return "", err
	}
	return git("rev-parse", "HEAD")
}

func commitGitEnvironment(msg protocol.Message) ([]string, func(), error) {
	env := hardenedGitEnv(false)
	if msg.Username == "" && msg.Password == "" {
		return env, func() {}, nil
	}
	askpass, err := os.CreateTemp("", "kabiro-git-askpass-*")
	if err != nil {
		return nil, nil, err
	}
	path := askpass.Name()
	cleanup := func() { os.Remove(path) }
	_, wErr := askpass.WriteString("#!/bin/sh\ncase \"$1\" in *Username*) printf %s \"$KABIRO_GIT_USERNAME\";; *) printf %s \"$KABIRO_GIT_PASSWORD\";; esac\n")
	cErr := askpass.Close()
	if wErr != nil || cErr != nil || os.Chmod(path, 0700) != nil {
		cleanup()
		return nil, nil, errors.New("git askpass could not be prepared")
	}
	return append(env, "GIT_ASKPASS="+path, "KABIRO_GIT_USERNAME="+msg.Username, "KABIRO_GIT_PASSWORD="+msg.Password), cleanup, nil
}

func PushCommit(ctx context.Context, workspace string, msg protocol.Message) (string, error) {
	if msg.Branch == "" || msg.ExpectedSHA == "" || msg.CommitSHA == "" {
		return "", errors.New("push operation is incomplete")
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.GitRemoteTimeout)
	defer cancel()
	head, err := GitOutput(ctx, workspace, "rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	if head != msg.CommitSHA {
		return "", errors.New("workspace HEAD no longer matches the push intent")
	}
	if !repositoryurl.Valid(msg.RepositoryURL) {
		return "", errors.New("push destination is not an admitted repository URL")
	}
	env, cleanupCreds, err := commitGitEnvironment(msg)
	if err != nil {
		return "", err
	}
	defer cleanupCreds()
	ref, dest := "refs/heads/"+msg.Branch, msg.RepositoryURL
	runRemote := func(args ...string) (string, error) {
		return Run(ctx, RunOptions{Workspace: workspace, Config: []string{"-c", "http.followRedirects=false"}, Env: env}, args...)
	}
	observeRemote := func(pushErr error) (string, error) {
		remote, lsErr := runRemote("ls-remote", "--", dest, ref)
		if lsErr != nil {
			return "", errors.New("remote branch could not be observed")
		}
		var remoteSHA string
		if fields := strings.Fields(remote); len(fields) > 0 {
			remoteSHA = fields[0]
		}
		if remoteSHA == msg.CommitSHA {
			return remoteSHA, nil
		}
		if remoteSHA != msg.ExpectedSHA {
			return "", errors.New("remote branch no longer matches the push intent")
		}
		if pushErr == nil {
			return "", errors.New("pushed commit was not observed on the remote branch")
		}
		return "", pushErr
	}
	if Command(ctx, RunOptions{Workspace: workspace, DevUser: true}, "merge-base", "--is-ancestor", msg.ExpectedSHA, msg.CommitSHA).Run() != nil {
		return observeRemote(nil)
	}
	out, pushErr := runRemote("push", "--porcelain", "--force-with-lease="+ref+":"+msg.ExpectedSHA, "--", dest, msg.CommitSHA+":"+ref)
	if pushErr == nil && porcelainPushConfirmed(out, ref) {
		return msg.CommitSHA, nil
	}
	return observeRemote(pushErr)
}
