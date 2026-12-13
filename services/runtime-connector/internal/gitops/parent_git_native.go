package gitops

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// Network credentials never enter a process that reads Project Git config,
// attributes, filters or hooks. Only this new Parent-private bare repository
// receives them. It is not retained Source and contains no Project configuration.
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

// Transfer one exact commit and its reachable objects, never config, refs,
// credentials or working files. The process touching Source runs as its normal
// development user. The Parent only interprets pack data in its private repo.
func transferNativeCommit(ctx context.Context, workspace, private, sha string, intoSource bool) error {
	if !protocol.ValidCommitSHA(sha) {
		return errors.New("native Git transfer requires an exact commit")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pack := WorkspaceGitCommand(ctx, workspace, "pack-objects", "--stdout", "--revs")
	index := HardenedGitCommand(ctx, private, nil, "index-pack", "--stdin", "--strict")
	if intoSource {
		pack = HardenedGitCommand(ctx, private, nil, "pack-objects", "--stdout", "--revs")
		index = WorkspaceGitCommand(ctx, workspace, "index-pack", "--stdin", "--strict")
	}
	pack.Stdin = strings.NewReader(sha + "\n")
	reader, writer, err := os.Pipe()
	if err != nil {
		return errors.New("native Git transfer pipe is unavailable")
	}
	defer reader.Close()
	defer writer.Close()
	pack.Stdout = writer
	index.Stdin = reader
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
	imported := index.Wait()
	if exported != nil || imported != nil {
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
	fetch := HardenedGitCommand(ctx, private, nil, "fetch", "--no-tags", "--", message.RepositoryURL, message.MergeParentSHA)
	fetch.Env = environment
	if err := fetch.Run(); err != nil {
		return errors.New("integration source could not be fetched")
	}
	return transferNativeCommit(ctx, workspace, private, message.MergeParentSHA, true)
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
	remote, err := hardenedGitOutputWithEnv(ctx, private, environment, "ls-remote", "--", destination, ref)
	if err != nil {
		return "", errors.New("remote branch could not be observed")
	}
	remoteFields := strings.Fields(remote)
	remoteSHA := ""
	if len(remoteFields) > 0 {
		remoteSHA = remoteFields[0]
	}
	if remoteSHA == message.CommitSHA {
		return remoteSHA, nil
	}
	if remoteSHA != message.ExpectedSHA {
		return "", errors.New("remote branch no longer matches the push intent")
	}
	command := HardenedGitCommand(ctx, private, nil, "push", "--porcelain", "--", destination, message.CommitSHA+":"+ref)
	command.Env = environment
	if output, err := command.CombinedOutput(); err != nil {
		return "", fmt.Errorf("git push failed: %w: %s", err, strings.TrimSpace(string(output)))
	}
	remote, err = hardenedGitOutputWithEnv(ctx, private, environment, "ls-remote", "--", destination, ref)
	if err != nil {
		return "", err
	}
	remoteFields = strings.Fields(remote)
	if len(remoteFields) == 0 || remoteFields[0] != message.CommitSHA {
		return "", errors.New("pushed commit was not observed on the remote branch")
	}
	return remoteFields[0], nil
}
