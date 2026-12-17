package gitops

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
)

// Project users can write the repository's config, hooks, attributes and
// fsmonitor settings, so every Git process the privileged Parent starts uses
// this shared hardening. -c values override repository config for the same key.
var hardenedGitConfig = []string{
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.fsmonitor=false",
	"-c", "credential.helper=",
	"-c", "commit.gpgSign=false",
	"-c", "protocol.ext.allow=never",
}

// Only these inherited variables reach Parent Git. Everything else in the
// Connector's environment, including tokens and Runtime grants, stays out.
var gitEnvironmentAllowlist = []string{
	"PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
	"SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "CURL_CA_BUNDLE",
	"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
	"http_proxy", "https_proxy", "no_proxy", "all_proxy",
}

func HardenedGitEnvironment(extra ...string) []string {
	environment := []string{
		"HOME=/nonexistent",
		"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_ATTR_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0",
		"GIT_ALLOW_PROTOCOL=file:http:https",
	}
	for _, name := range gitEnvironmentAllowlist {
		if value, present := os.LookupEnv(name); present {
			environment = append(environment, name+"="+value)
		}
	}
	return append(environment, extra...)
}

func dropToDevUser(command *exec.Cmd) {
	if os.Geteuid() != 0 {
		return
	}
	if command.SysProcAttr == nil {
		command.SysProcAttr = &syscall.SysProcAttr{}
	}
	command.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}
}

func runGitOutput(command *exec.Cmd, subcommand string) (string, error) {
	output, err := command.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s failed: %w: %s", subcommand, err, strings.TrimSpace(string(output)))
	}
	return strings.TrimSpace(string(output)), nil
}

// HardenedGitCommand builds a Git process with hardened config and a scrubbed
// environment. An empty workspace runs outside any repository (clone).
func HardenedGitCommand(ctx context.Context, workspace string, config []string, arguments ...string) *exec.Cmd {
	base := append([]string{}, hardenedGitConfig...)
	if workspace != "" {
		base = append(base, "-c", "safe.directory="+workspace)
	}
	base = append(base, config...)
	if workspace != "" {
		base = append(base, "-C", workspace)
	}
	command := procutil.OwnedCommand(ctx, "git", append(base, arguments...)...)
	command.Env = HardenedGitEnvironment()
	return command
}

func GitOutput(ctx context.Context, workspace string, arguments ...string) (string, error) {
	return runGitOutput(WorkspaceGitCommand(ctx, workspace, arguments...), arguments[0])
}

// WorkspaceGitCommand runs Git against a Project workspace checkout as the
// development user (UID 1000 when running as root) so local commit/filter work
// never becomes root-owned or inherits network credentials.
func WorkspaceGitCommand(ctx context.Context, workspace string, arguments ...string) *exec.Cmd {
	command := HardenedGitCommand(ctx, workspace, nil, arguments...)
	dropToDevUser(command)
	return command
}

func hardenedGitOutputWithEnv(ctx context.Context, workspace string, config, environment []string, arguments ...string) (string, error) {
	command := HardenedGitCommand(ctx, workspace, config, arguments...)
	if environment != nil {
		command.Env = environment
	}
	return runGitOutput(command, arguments[0])
}

func fetchIntegration(ctx context.Context, workspace string, message protocol.Message) error {
	environment, cleanCredentials, err := commitGitEnvironment(message)
	if err != nil {
		return errors.New("integration credentials are unavailable")
	}
	defer cleanCredentials()
	if _, err := hardenedGitOutputWithEnv(
		ctx, workspace,
		[]string{"-c", "http.followRedirects=false", "-c", "transfer.unpackLimit=1"},
		environment,
		"fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "--", message.RepositoryURL, message.MergeParentSHA,
	); err != nil {
		return errors.New("integration source could not be fetched")
	}
	return nil
}

func lsRemoteSHA(ctx context.Context, workspace string, environment []string, destination, ref string) (string, error) {
	remote, err := hardenedGitOutputWithEnv(
		ctx, workspace, []string{"-c", "http.followRedirects=false"}, environment,
		"ls-remote", "--", destination, ref,
	)
	if err != nil {
		return "", err
	}
	if fields := strings.Fields(remote); len(fields) > 0 {
		return fields[0], nil
	}
	return "", nil
}

func porcelainPushConfirmed(output, ref string) bool {
	target := ":" + ref + "\t"
	for _, line := range strings.Split(output, "\n") {
		if len(line) == 0 || !strings.Contains(line, target) {
			continue
		}
		switch line[0] {
		case ' ', '\t', '=', '*':
			return true
		}
	}
	return false
}

func PrepareCommit(ctx context.Context, workspace string, message protocol.Message) (string, error) {
	if message.OperationID == "" || message.ExpectedSHA == "" || message.CommitMessage == "" || message.AuthorName == "" || message.AuthorEmail == "" {
		return "", errors.New("commit operation is incomplete")
	}
	timeout := procutil.GitOperationTimeout
	if message.Action == "git-prepare-integration" {
		timeout = procutil.GitRemoteTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	head, err := GitOutput(ctx, workspace, "rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	commitMessage := message.CommitMessage + "\n\nKabiro-Operation: " + message.OperationID
	expectedParents := message.ExpectedSHA
	if message.MergeParentSHA != "" {
		if !protocol.ValidCommitSHA(message.MergeParentSHA) || message.MergeParentSHA == message.ExpectedSHA {
			return "", errors.New("integration parent is invalid")
		}
		expectedParents += " " + message.MergeParentSHA
	}
	if head != message.ExpectedSHA {
		body, bodyErr := GitOutput(ctx, workspace, "show", "-s", "--format=%B", "HEAD")
		parents, parentErr := GitOutput(ctx, workspace, "show", "-s", "--format=%P", "HEAD")
		if bodyErr == nil && parentErr == nil && body == strings.TrimSpace(commitMessage) && parents == expectedParents {
			return head, nil
		}
		return "", errors.New("workspace HEAD no longer matches the commit intent")
	}
	if message.Action == "git-prepare-integration" {
		if message.MergeParentSHA == "" || message.RepositoryURL == "" {
			return "", errors.New("integration intent is incomplete")
		}
		if !repositoryurl.Valid(message.RepositoryURL) {
			return "", errors.New("integration source is not an admitted repository URL")
		}
		status, err := GitOutput(ctx, workspace, "status", "--porcelain")
		if err != nil || status != "" {
			return "", errors.New("integration requires a clean checkout")
		}
		if _, err := GitOutput(ctx, workspace, "rev-parse", "--verify", "MERGE_HEAD"); err == nil {
			return "", errors.New("another integration is already in progress")
		}
		if err := fetchIntegration(ctx, workspace, message); err != nil {
			return "", err
		}
		_, mergeError := GitOutput(ctx, workspace,
			"-c", "user.name="+message.AuthorName, "-c", "user.email="+message.AuthorEmail,
			"merge", "--no-ff", "--no-commit", message.MergeParentSHA)
		if mergeError != nil {
			unmerged, observationErr := GitOutput(ctx, workspace, "ls-files", "--unmerged")
			if observationErr == nil && unmerged != "" {
				return "", errors.New("integration has conflicts")
			}
			return "", errors.New("integration outcome is unconfirmed")
		}
	}
	mergeHead, mergeErr := GitOutput(ctx, workspace, "rev-parse", "--verify", "MERGE_HEAD")
	if message.MergeParentSHA != "" {
		if mergeErr != nil || mergeHead != message.MergeParentSHA {
			return "", errors.New("workspace merge no longer matches the integration intent")
		}
	} else if mergeErr == nil {
		return "", errors.New("an ordinary commit cannot accept an unadmitted merge")
	}
	status, err := GitOutput(ctx, workspace, "status", "--porcelain")
	if err != nil {
		return "", err
	}
	if status == "" && message.MergeParentSHA == "" {
		return "", errors.New("workspace has no changes to commit")
	}
	if _, err := GitOutput(ctx, workspace, "add", "-A"); err != nil {
		return "", err
	}
	if _, err := runGitOutput(WorkspaceGitCommand(
		ctx, workspace,
		"-c", "user.name="+message.AuthorName, "-c", "user.email="+message.AuthorEmail,
		"commit", "--cleanup=verbatim", "-m", commitMessage,
	), "commit"); err != nil {
		return "", err
	}
	return GitOutput(ctx, workspace, "rev-parse", "HEAD")
}

func commitGitEnvironment(message protocol.Message) ([]string, func(), error) {
	environment := HardenedGitEnvironment()
	if message.Username == "" && message.Password == "" {
		return environment, func() {}, nil
	}
	askpass, err := os.CreateTemp("", "kabiro-git-askpass-*")
	if err != nil {
		return nil, nil, err
	}
	path := askpass.Name()
	cleanup := func() { os.Remove(path) }
	if _, err := askpass.WriteString("#!/bin/sh\ncase \"$1\" in *Username*) printf %s \"$KABIRO_GIT_USERNAME\";; *) printf %s \"$KABIRO_GIT_PASSWORD\";; esac\n"); err != nil {
		askpass.Close()
		cleanup()
		return nil, nil, err
	}
	if err := askpass.Close(); err != nil {
		cleanup()
		return nil, nil, err
	}
	if err := os.Chmod(path, 0700); err != nil {
		cleanup()
		return nil, nil, err
	}
	return append(environment, "GIT_ASKPASS="+path, "KABIRO_GIT_USERNAME="+message.Username, "KABIRO_GIT_PASSWORD="+message.Password), cleanup, nil
}

func PushCommit(ctx context.Context, workspace string, message protocol.Message) (string, error) {
	if message.Branch == "" || message.ExpectedSHA == "" || message.CommitSHA == "" {
		return "", errors.New("push operation is incomplete")
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.GitRemoteTimeout)
	defer cancel()
	head, err := GitOutput(ctx, workspace, "rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	if head != message.CommitSHA {
		return "", errors.New("workspace HEAD no longer matches the push intent")
	}
	if !repositoryurl.Valid(message.RepositoryURL) {
		return "", errors.New("push destination is not an admitted repository URL")
	}
	environment, cleanupCreds, err := commitGitEnvironment(message)
	if err != nil {
		return "", err
	}
	defer cleanupCreds()
	ref := "refs/heads/" + message.Branch
	destination := message.RepositoryURL
	// Verify fast-forward ancestry locally before using --force-with-lease so the
	// lease acts strictly as an atomic remote CAS and never force-pushes history.
	if err := WorkspaceGitCommand(ctx, workspace, "merge-base", "--is-ancestor", message.ExpectedSHA, message.CommitSHA).Run(); err != nil {
		remoteSHA, lsErr := lsRemoteSHA(ctx, workspace, environment, destination, ref)
		if lsErr != nil {
			return "", errors.New("remote branch could not be observed")
		}
		if remoteSHA == message.CommitSHA {
			return remoteSHA, nil
		}
		return "", errors.New("remote branch no longer matches the push intent")
	}
	out, pushErr := hardenedGitOutputWithEnv(
		ctx, workspace, []string{"-c", "http.followRedirects=false"}, environment,
		"push", "--porcelain", "--force-with-lease="+ref+":"+message.ExpectedSHA, "--", destination, message.CommitSHA+":"+ref,
	)
	if pushErr == nil && porcelainPushConfirmed(out, ref) {
		return message.CommitSHA, nil
	}
	// On push failure or unconfirmed porcelain output, observe the remote ref once
	// to distinguish idempotent push recovery, concurrent remote drift, or transport errors.
	remoteSHA, lsErr := lsRemoteSHA(ctx, workspace, environment, destination, ref)
	if lsErr != nil {
		return "", errors.New("remote branch could not be observed")
	}
	if remoteSHA == message.CommitSHA {
		return remoteSHA, nil
	}
	if remoteSHA != message.ExpectedSHA {
		return "", errors.New("remote branch no longer matches the push intent")
	}
	if pushErr != nil {
		return "", pushErr
	}
	return "", errors.New("pushed commit was not observed on the remote branch")
}
