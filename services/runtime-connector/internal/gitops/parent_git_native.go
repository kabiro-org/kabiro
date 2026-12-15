package gitops

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var (
	nativeCacheLocksMu sync.Mutex
	nativeCacheLocks   = map[string]*sync.Mutex{}
)

func nativeCacheRoot() string {
	return filepath.Join(os.TempDir(), fmt.Sprintf("kabiro-native-remote-cache-%d", os.Geteuid()))
}

func nativeRemoteCacheDir(workspace string) string {
	sum := sha256.Sum256([]byte(filepath.Clean(workspace)))
	return filepath.Join(nativeCacheRoot(), hex.EncodeToString(sum[:16]))
}

func lockNativeCache(key string) func() {
	nativeCacheLocksMu.Lock()
	mu := nativeCacheLocks[key]
	if mu == nil {
		mu = &sync.Mutex{}
		nativeCacheLocks[key] = mu
	}
	nativeCacheLocksMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

func ensurePrivateCacheRoot(root string) error {
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("private native Git cache root is unsafe")
	}
	return os.Chmod(root, 0700)
}

func initNativeBareRepo(ctx context.Context, directory string) error {
	if err := HardenedGitCommand(ctx, "", nil, "init", "--bare", "--", directory).Run(); err != nil {
		return errors.New("private native Git repository could not be initialized")
	}
	if err := HardenedGitCommand(ctx, directory, nil, "config", "http.followRedirects", "false").Run(); err != nil {
		return errors.New("private native Git destination fence could not be configured")
	}
	return nil
}

func isHealthyNativeBareRepo(directory string) bool {
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	for _, name := range []string{"HEAD", "objects", "refs"} {
		if _, err := os.Lstat(filepath.Join(directory, name)); err != nil {
			return false
		}
	}
	cfg, err := os.ReadFile(filepath.Join(directory, "config"))
	if err != nil {
		return false
	}
	text := strings.ToLower(string(cfg))
	return strings.Contains(text, "bare = true") &&
		strings.Contains(text, "followredirects = false") &&
		!strings.Contains(text, "[remote ") &&
		!strings.Contains(text, "[credential") &&
		!strings.Contains(text, "[url ")
}

// Network credentials never enter a process that reads Project Git config,
// attributes, filters or hooks. Only this Parent-private bare repository
// receives them. It is not retained Source and contains no Project config or
// stored credentials.
func nativeRemoteRepository(ctx context.Context) (string, func(), error) {
	directory, err := os.MkdirTemp("", "kabiro-native-remote-*")
	if err != nil {
		return "", nil, errors.New("private native Git directory is unavailable")
	}
	cleanup := func() { _ = os.RemoveAll(directory) }
	if err := initNativeBareRepo(ctx, directory); err != nil {
		cleanup()
		return "", nil, err
	}
	return directory, cleanup, nil
}

// acquireNativeRemoteCache returns a per-workspace Parent-private bare object
// cache serialized by workspace path so repeated pushes/fetches reuse objects
// and negotiate deltas without ever storing credentials or Project Git config.
func acquireNativeRemoteCache(ctx context.Context, workspace string) (string, func(), error) {
	root := nativeCacheRoot()
	if err := ensurePrivateCacheRoot(root); err != nil {
		return "", nil, errors.New("private native Git directory is unavailable")
	}
	dir := nativeRemoteCacheDir(workspace)
	unlock := lockNativeCache(dir)
	if isHealthyNativeBareRepo(dir) {
		return dir, unlock, nil
	}
	_ = os.RemoveAll(dir)
	if err := os.MkdirAll(dir, 0700); err != nil {
		unlock()
		return "", nil, errors.New("private native Git directory is unavailable")
	}
	if err := initNativeBareRepo(ctx, dir); err != nil {
		_ = os.RemoveAll(dir)
		unlock()
		return "", nil, err
	}
	return dir, unlock, nil
}

func nativeCacheBranchRef(branch string) string {
	sum := sha256.Sum256([]byte(branch))
	return "refs/kabiro/b/" + hex.EncodeToString(sum[:8])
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

func isShallowNativeRepo(ctx context.Context, directory string, isWorkspace bool) bool {
	out, err := nativeTransferCommand(ctx, directory, isWorkspace, "rev-parse", "--is-shallow-repository").Output()
	return err != nil || strings.TrimSpace(string(out)) == "true"
}

func collectNativeBoundaryRevs(ctx context.Context, src string, srcIsWorkspace bool, dst string, dstIsWorkspace bool, targetSHA string, hints []string) []string {
	if isShallowNativeRepo(ctx, dst, dstIsWorkspace) {
		return nil
	}
	seen := map[string]struct{}{targetSHA: {}}
	candidates := make([]string, 0, 16)
	addCandidate := func(sha string) {
		if !protocol.ValidCommitSHA(sha) {
			return
		}
		if _, dup := seen[sha]; dup {
			return
		}
		seen[sha] = struct{}{}
		candidates = append(candidates, sha)
	}
	if out, err := nativeTransferCommand(ctx, dst, dstIsWorkspace, "for-each-ref", "--sort=-committerdate", "--count=64", "--format=%(objecttype) %(objectname)").Output(); err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			if sha, ok := strings.CutPrefix(strings.TrimSpace(line), "commit "); ok {
				addCandidate(sha)
			}
		}
	}
	if out, err := nativeTransferCommand(ctx, dst, dstIsWorkspace, "rev-parse", "--verify", "--quiet", "HEAD^{commit}").Output(); err == nil {
		addCandidate(strings.TrimSpace(string(out)))
	}
	for _, hint := range hints {
		if protocol.ValidCommitSHA(hint) {
			if _, dup := seen[hint]; !dup && hasNativeCommit(ctx, dst, dstIsWorkspace, hint) {
				addCandidate(hint)
			}
		}
	}
	if len(candidates) == 0 {
		return nil
	}
	check := nativeTransferCommand(ctx, src, srcIsWorkspace, "cat-file", "--batch-check=%(objecttype)")
	check.Stdin = strings.NewReader(strings.Join(candidates, "\n") + "\n")
	out, err := check.Output()
	if err != nil {
		return nil
	}
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	excludes := make([]string, 0, len(candidates))
	for i := 0; i < len(candidates) && i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) == "commit" {
			excludes = append(excludes, candidates[i])
		}
	}
	return excludes
}

func pipeNativePack(ctx context.Context, src string, srcIsWorkspace bool, dst string, dstIsWorkspace bool, revsInput string) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pack := nativeTransferCommand(ctx, src, srcIsWorkspace, "pack-objects", "--stdout", "--revs")
	index := nativeTransferCommand(ctx, dst, dstIsWorkspace, "index-pack", "--stdin", "--strict")
	pack.Stdin = strings.NewReader(revsInput)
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

// Transfer one exact commit and its reachable objects, never config, refs,
// credentials or working files. The process touching Source runs as its normal
// development user. The Parent only interprets pack data in its private repo.
func transferNativeCommit(ctx context.Context, workspace, private, sha string, intoSource bool) error {
	return transferNativeCommitWithHints(ctx, workspace, private, sha, intoSource)
}

func transferNativeCommitWithHints(ctx context.Context, workspace, private, sha string, intoSource bool, hints ...string) error {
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
	if excludes := collectNativeBoundaryRevs(ctx, src, srcIsWorkspace, dst, dstIsWorkspace, sha, hints); len(excludes) > 0 {
		var revs strings.Builder
		revs.WriteString(sha)
		revs.WriteByte('\n')
		for _, ex := range excludes {
			revs.WriteByte('^')
			revs.WriteString(ex)
			revs.WriteByte('\n')
		}
		if err := pipeNativePack(ctx, src, srcIsWorkspace, dst, dstIsWorkspace, revs.String()); err == nil {
			return nil
		}
	}
	return pipeNativePack(ctx, src, srcIsWorkspace, dst, dstIsWorkspace, sha+"\n")
}

func fetchNativeIntegration(ctx context.Context, workspace string, message protocol.Message) error {
	private, unlock, err := acquireNativeRemoteCache(ctx, workspace)
	if err != nil {
		return err
	}
	defer unlock()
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
	_ = HardenedGitCommand(ctx, private, nil, "update-ref", "refs/kabiro/fetch", message.MergeParentSHA).Run()
	return transferNativeCommitWithHints(ctx, workspace, private, message.MergeParentSHA, true, message.ExpectedSHA)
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
	private, unlock, err := acquireNativeRemoteCache(ctx, workspace)
	if err != nil {
		return "", err
	}
	defer unlock()
	if err := transferNativeCommitWithHints(ctx, workspace, private, message.CommitSHA, false, message.ExpectedSHA); err != nil {
		return "", err
	}
	if err := HardenedGitCommand(ctx, private, nil, "update-ref", "HEAD", message.CommitSHA).Run(); err != nil {
		return "", errors.New("private native Git commit could not be selected")
	}
	_ = HardenedGitCommand(ctx, private, nil, "update-ref", nativeCacheBranchRef(message.Branch), message.CommitSHA).Run()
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
