package gitops

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var (
	hardenedGitConfig = []string{
		"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
		"-c", "credential.helper=", "-c", "commit.gpgSign=false", "-c", "protocol.ext.allow=never",
		"-c", "http.proxy=", "-c", "core.sshCommand=false", "-c", "diff.external=", "-c", "core.pager=cat",
	}
	gitEnvironmentAllowlist = []string{
		"PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
		"SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "CURL_CA_BUNDLE",
		"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
		"http_proxy", "https_proxy", "no_proxy", "all_proxy",
	}
)

type RunOptions struct {
	Workspace   string
	Config      []string
	Env         []string
	ExtraEnv    []string
	MaxBytes    int
	MaxBytesErr error
	SplitStderr bool
	DiscardErr  bool
	NoTrim      bool
}

func hardenedGitEnv(extra ...string) []string {
	env := []string{
		"HOME=/nonexistent", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_ATTR_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "GIT_ALLOW_PROTOCOL=file:http:https",
	}
	for _, name := range gitEnvironmentAllowlist {
		if val, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+val)
		}
	}
	return append(env, extra...)
}

func Command(ctx context.Context, opts RunOptions, args ...string) *exec.Cmd {
	base := append([]string{}, hardenedGitConfig...)
	if opts.Workspace != "" {
		base = append(base, "-c", "safe.directory="+opts.Workspace)
	}
	base = append(base, opts.Config...)
	if opts.Workspace != "" {
		base = append(base, "-C", opts.Workspace)
	}
	cmd := procutil.OwnedCommand(ctx, "git", append(base, args...)...)
	if opts.Env != nil {
		cmd.Env = opts.Env
	} else {
		cmd.Env = hardenedGitEnv(opts.ExtraEnv...)
	}
	return cmd
}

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

func GitOutput(ctx context.Context, workspace string, args ...string) (string, error) {
	return Run(ctx, RunOptions{Workspace: workspace}, args...)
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

func PrepareCommit(ctx context.Context, workspace string, msg protocol.Message) (string, error) {
	if !protocol.UUIDPattern.MatchString(msg.OperationID) || !protocol.ValidCommitSHA(msg.ExpectedSHA) || msg.CommitMessage == "" || msg.AuthorName == "" || msg.AuthorEmail == "" || strings.ContainsAny(msg.AuthorName+msg.AuthorEmail, "\r\n") {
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
		if bodyErr == nil && parentErr == nil && body == strings.TrimSpace(msg.CommitMessage+"\n\nKabiro-Operation: "+msg.OperationID) && parents == expectedParents {
			return head, nil
		}
		return "", errors.New("workspace HEAD no longer matches the commit intent")
	}
	if msg.Action == "git-prepare-integration" {
		if msg.MergeParentSHA == "" || !protocol.ValidRepositoryURL(msg.RepositoryURL) {
			return "", errors.New("integration intent or repository URL is invalid")
		}
		if status, err := git("status", "--porcelain"); err != nil || status != "" {
			return "", errors.New("integration requires a clean checkout")
		}
		if _, err := git("rev-parse", "--verify", "MERGE_HEAD"); err == nil {
			return "", errors.New("another integration is already in progress")
		}
		alias, remoteEnv := scopedRemote(msg.RepositoryURL)
		if _, err := Run(ctx, RunOptions{
			Workspace: workspace,
			Config:    []string{"-c", "protocol.file.allow=never", "-c", "http.followRedirects=false", "-c", "transfer.unpackLimit=1"},
			ExtraEnv:  remoteEnv,
		}, fetchNoWriteArgs(alias, msg.MergeParentSHA)...); err != nil {
			return "", errors.New("integration source could not be fetched")
		}
		if _, err := git("-c", "user.name="+msg.AuthorName, "-c", "user.email="+msg.AuthorEmail, "merge", "--no-ff", "--no-commit", msg.MergeParentSHA); err != nil {
			if unmerged, e := git("ls-files", "--unmerged"); e == nil && unmerged != "" {
				return "", errors.New("integration has conflicts")
			}
			return "", errors.New("integration outcome is unconfirmed")
		}
	}
	mergeHead, mergeErr := git("rev-parse", "--verify", "MERGE_HEAD")
	if msg.MergeParentSHA != "" && (mergeErr != nil || mergeHead != msg.MergeParentSHA) {
		return "", errors.New("workspace merge no longer matches the integration intent")
	}
	if msg.MergeParentSHA == "" && mergeErr == nil {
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

func scopedRemote(dest string) (string, []string) {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	alias := "http://kabiro-scoped-remote.invalid/" + hex.EncodeToString(raw[:])
	return alias, []string{
		"GIT_CONFIG_COUNT=2",
		"GIT_CONFIG_KEY_0=url." + dest + ".insteadOf",
		"GIT_CONFIG_VALUE_0=" + alias,
		"GIT_CONFIG_KEY_1=url." + dest + ".pushInsteadOf",
		"GIT_CONFIG_VALUE_1=" + alias,
	}
}

func PushCommit(ctx context.Context, workspace string, msg protocol.Message) (string, error) {
	if !ValidGitBranchName(msg.Branch) || !protocol.ValidCommitSHA(msg.ExpectedSHA) || !protocol.ValidCommitSHA(msg.CommitSHA) {
		return "", errors.New("push operation is incomplete")
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.GitRemoteTimeout)
	defer cancel()
	if head, err := GitOutput(ctx, workspace, "rev-parse", "HEAD"); err != nil || head != msg.CommitSHA {
		if err != nil {
			return "", err
		}
		return "", errors.New("workspace HEAD no longer matches the push intent")
	}
	if !protocol.ValidRepositoryURL(msg.RepositoryURL) {
		return "", errors.New("push destination is not an admitted repository URL")
	}
	ref, dest := "refs/heads/"+msg.Branch, msg.RepositoryURL
	alias, remoteEnv := scopedRemote(dest)
	runRemote := func(args ...string) (string, error) {
		return Run(ctx, RunOptions{
			Workspace: workspace,
			Config:    []string{"-c", "protocol.file.allow=never", "-c", "http.followRedirects=false"},
			ExtraEnv:  remoteEnv,
		}, args...)
	}
	observeRemote := func(pushErr error) (string, error) {
		remote, lsErr := runRemote("ls-remote", "--", alias, ref)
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
	if Command(ctx, RunOptions{Workspace: workspace}, "merge-base", "--is-ancestor", "--", msg.ExpectedSHA, msg.CommitSHA).Run() != nil {
		return observeRemote(nil)
	}
	out, pushErr := runRemote("push", "--porcelain", "--force-with-lease="+ref+":"+msg.ExpectedSHA, "--", alias, msg.CommitSHA+":"+ref)
	if pushErr == nil {
		target := ":" + ref + "\t"
		for line := range strings.SplitSeq(out, "\n") {
			if len(line) > 0 && strings.Contains(line, target) && strings.ContainsRune(" \t=*", rune(line[0])) {
				return msg.CommitSHA, nil
			}
		}
	}
	return observeRemote(pushErr)
}
