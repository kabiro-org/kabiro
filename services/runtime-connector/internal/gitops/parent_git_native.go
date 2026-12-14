package gitops

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// Network credentials never enter a process that reads Project Git config,
// attributes, filters or hooks. Only this Parent-private ephemeral bare
// repository receives them. It is not retained Source and contains no Project
// configuration.
func nativeRemoteRepository(ctx context.Context) (string, func(), error) {
	directory, err := os.MkdirTemp("", "kabiro-native-remote-*")
	if err != nil {
		return "", nil, errors.New("private native Git directory is unavailable")
	}
	cleanup := func() { _ = os.RemoveAll(directory) }
	if err := HardenedGitCommand(ctx, "", nil, "init", "--bare", "--", directory).Run(); err != nil {
		cleanup()
		return "", nil, errors.New("private native Git repository could not be initialized")
	}
	if err := HardenedGitCommand(ctx, directory, nil, "config", "http.followRedirects", "false").Run(); err != nil {
		cleanup()
		return "", nil, errors.New("private native Git destination fence could not be configured")
	}
	return directory, cleanup, nil
}

func nativeTransferCommand(ctx context.Context, directory string, isWorkspace bool, args ...string) *exec.Cmd {
	if isWorkspace {
		return WorkspaceGitCommand(ctx, directory, args...)
	}
	return HardenedGitCommand(ctx, directory, nil, args...)
}

func hasNativeCommit(ctx context.Context, directory string, isWorkspace bool, sha string) bool {
	return nativeTransferCommand(ctx, directory, isWorkspace, "cat-file", "-e", sha+"^{commit}").Run() == nil
}

// Transfer one exact commit and its reachable objects, never config, refs,
// credentials or working files. The process touching Source runs as its normal
// development user. The Parent only interprets pack data in its private repo.
func transferNativeCommit(ctx context.Context, workspace, private, sha string, intoSource bool) error {
	if !protocol.ValidCommitSHA(sha) {
		return errors.New("native Git transfer requires an exact commit")
	}
	src, srcIsWorkspace, dst, dstIsWorkspace := workspace, true, private, false
	if intoSource {
		src, srcIsWorkspace, dst, dstIsWorkspace = private, false, workspace, true
	}
	if hasNativeCommit(ctx, dst, dstIsWorkspace, sha) {
		return nil
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pack := nativeTransferCommand(ctx, src, srcIsWorkspace, "pack-objects", "--stdout", "--revs")
	index := nativeTransferCommand(ctx, dst, dstIsWorkspace, "index-pack", "--stdin", "--strict")
	pack.Stdin = strings.NewReader(sha + "\n")
	reader, writer, err := os.Pipe()
	if err != nil {
		return errors.New("native Git transfer pipe is unavailable")
	}
	defer reader.Close()
	defer writer.Close()
	pack.Stdout, index.Stdin = writer, reader
	if err := index.Start(); err != nil {
		return errors.New("native Git object import could not start")
	}
	if err := pack.Start(); err != nil {
		_ = writer.Close()
		cancel()
		_ = index.Wait()
		return errors.New("native Git object export could not start")
	}
	_ = reader.Close()
	_ = writer.Close()
	exported := pack.Wait()
	if exported != nil {
		cancel()
	}
	if imported := index.Wait(); exported != nil || imported != nil {
		return errors.New("native Git object transfer was not confirmed")
	}
	return nil
}

func fetchNativeIntegration(ctx context.Context, workspace string, message protocol.Message) error {
	private, cleanup, err := nativeRemoteRepository(ctx)
	if err != nil {
		return err
	}
	defer cleanup()
	environment, cleanCredentials, err := commitGitEnvironment(message)
	if err != nil {
		return errors.New("private native Git credentials are unavailable")
	}
	defer cleanCredentials()
	fetch := HardenedGitCommand(ctx, private, []string{"-c", "http.followRedirects=false"}, "fetch", "--no-tags", "--", message.RepositoryURL, message.MergeParentSHA)
	fetch.Env = environment
	if err := fetch.Run(); err != nil {
		return errors.New("integration source could not be fetched")
	}
	return transferNativeCommit(ctx, workspace, private, message.MergeParentSHA, true)
}

func lsRemoteSHA(ctx context.Context, private string, environment []string, destination, ref string) (string, error) {
	remote, err := hardenedGitOutputWithEnv(ctx, private, environment, "ls-remote", "--", destination, ref)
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

func pushNativeCommit(ctx context.Context, workspace string, message protocol.Message) (string, error) {
	private, cleanup, err := nativeRemoteRepository(ctx)
	if err != nil {
		return "", err
	}
	defer cleanup()
	if err := transferNativeCommit(ctx, workspace, private, message.CommitSHA, false); err != nil {
		return "", err
	}
	if err := HardenedGitCommand(ctx, private, nil, "update-ref", "HEAD", message.CommitSHA).Run(); err != nil {
		return "", errors.New("private native Git commit could not be selected")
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
	if err := HardenedGitCommand(ctx, private, nil, "merge-base", "--is-ancestor", message.ExpectedSHA, message.CommitSHA).Run(); err != nil {
		remoteSHA, lsErr := lsRemoteSHA(ctx, private, environment, destination, ref)
		if lsErr != nil {
			return "", errors.New("remote branch could not be observed")
		}
		if remoteSHA == message.CommitSHA {
			return remoteSHA, nil
		}
		return "", errors.New("remote branch no longer matches the push intent")
	}
	out, pushErr := hardenedGitOutputWithEnv(
		ctx, private, environment,
		"push", "--porcelain", "--force-with-lease="+ref+":"+message.ExpectedSHA, "--", destination, message.CommitSHA+":"+ref,
	)
	if pushErr == nil && porcelainPushConfirmed(out, ref) {
		return message.CommitSHA, nil
	}
	// On push failure or unconfirmed porcelain output, observe the remote ref once
	// to distinguish idempotent push recovery, concurrent remote drift, or transport errors.
	remoteSHA, lsErr := lsRemoteSHA(ctx, private, environment, destination, ref)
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
