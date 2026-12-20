package gitops

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
)

var errPersonalGitTooLarge = errors.New("Git output exceeds 256 KiB. Inspect the selected file in the terminal")

type personalGitRequest struct {
	Action             string   `json:"action"`
	Branch             string   `json:"branch"`
	Path               string   `json:"path,omitempty"`
	Paths              []string `json:"paths,omitempty"`
	Scope              string   `json:"scope,omitempty"`
	Ref                string   `json:"ref,omitempty"`
	BaseSha            string   `json:"baseSha,omitempty"`
	TargetBranch       string   `json:"targetBranch,omitempty"`
	AllowDefaultBranch bool     `json:"allowDefaultBranch,omitempty"`
	SkipEnrich         bool     `json:"skipEnrich,omitempty"`
	StashIndex         string   `json:"stashIndex,omitempty"`
	ExpectedHead       string   `json:"expectedHead,omitempty"`
	Repository         string   `json:"repository,omitempty"`
	Message            string   `json:"message,omitempty"`
	AuthorName         string   `json:"authorName,omitempty"`
	AuthorEmail        string   `json:"authorEmail,omitempty"`
}

type PersonalGitFile struct {
	Path   string `json:"path"`
	Status string `json:"status"`
}

// PorcelainStatus is the parsed output of `git status --porcelain=v2 --branch -z`.
type PorcelainStatus struct {
	Head   string
	Branch string
	Files  []PersonalGitFile
}

type personalGitCommit struct {
	SHA          string `json:"sha"`
	Subject      string `json:"subject"`
	Author       string `json:"author"`
	RelativeDate string `json:"relativeDate"`
}

type personalGitStash struct {
	Index   string `json:"index"`
	Message string `json:"message"`
}

type personalGitStatus struct {
	Head      string              `json:"head"`
	Branch    string              `json:"branch"`
	Files     []PersonalGitFile   `json:"files"`
	Branches  []string            `json:"branches,omitempty"`
	BaseFiles []PersonalGitFile   `json:"baseFiles,omitempty"`
	Commits   []personalGitCommit `json:"commits,omitempty"`
	Stashes   []personalGitStash  `json:"stashes,omitempty"`
}

func personalGitOptions(workspace string, discardErr bool) (RunOptions, error) {
	metadata := filepath.Join(workspace, ".git")
	if info, err := os.Lstat(metadata); err != nil || !info.IsDir() {
		return RunOptions{}, errors.New("Workspace Git metadata is unavailable")
	}
	return RunOptions{
		Workspace:   workspace,
		Config:      []string{"-c", "protocol.file.allow=never", "--git-dir=" + metadata, "--work-tree=" + workspace},
		ExtraEnv:    []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "GIT_REFLOG_ACTION=kabiro-personal-git"},
		DevUser:     true,
		MaxBytes:    256 << 10,
		MaxBytesErr: errPersonalGitTooLarge,
		DiscardErr:  discardErr,
		NoTrim:      true,
	}, nil
}

// ReadPorcelainStatus runs hardened `git --no-optional-locks status --porcelain=v2 --branch -z`.
func ReadPorcelainStatus(ctx context.Context, workspace string, devUser bool) (PorcelainStatus, error) {
	status := PorcelainStatus{Files: []PersonalGitFile{}}
	opts := RunOptions{
		Workspace: workspace, Config: []string{"-c", "protocol.file.allow=never"},
		MaxBytes: 256 << 10, MaxBytesErr: errPersonalGitTooLarge, DiscardErr: true, NoTrim: true,
	}
	if devUser {
		var err error
		if opts, err = personalGitOptions(workspace, true); err != nil {
			return status, err
		}
	}
	const failMsg = "Git command failed. Check the working tree, branch and repository access"
	raw, err := Run(ctx, opts, "--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all")
	if err != nil {
		if errors.Is(err, errPersonalGitTooLarge) {
			return status, err
		}
		return status, errors.New(failMsg)
	}
	invalid := errors.New("Git status is too large or invalid")
	entries := strings.Split(raw, "\x00")
	for i := 0; i < len(entries); i++ {
		entry := entries[i]
		if entry == "" {
			continue
		}
		if strings.HasPrefix(entry, "# ") {
			if oid, ok := strings.CutPrefix(entry, "# branch.oid "); ok {
				if oid == "(initial)" {
					return status, errors.New(failMsg)
				}
				status.Head = oid
			} else if branch, ok := strings.CutPrefix(entry, "# branch.head "); ok && branch != "(detached)" {
				status.Branch = branch
			}
			continue
		}
		if len(status.Files) >= 1000 {
			return status, invalid
		}
		switch entry[0] {
		case '1', '2', 'u':
			n := map[byte]int{'1': 9, '2': 10, 'u': 11}[entry[0]]
			parts := strings.SplitN(entry, " ", n)
			if len(parts) != n || len(parts[1]) != 2 || parts[n-1] == "" {
				return status, invalid
			}
			status.Files = append(status.Files, PersonalGitFile{Path: parts[n-1], Status: strings.ReplaceAll(parts[1], ".", " ")})
			if entry[0] == '2' {
				i++ // -z emits the original rename/copy path next.
			}
		case '?':
			if len(entry) < 3 || entry[1] != ' ' {
				return status, invalid
			}
			status.Files = append(status.Files, PersonalGitFile{Path: entry[2:], Status: "??"})
		case '!':
		default:
			return status, invalid
		}
	}
	if !protocol.ValidCommitSHA(status.Head) {
		return status, errors.New(failMsg)
	}
	return status, nil
}

func PersonalGitCommand(ctx context.Context, workspace string, args ...string) (string, error) {
	opts, err := personalGitOptions(workspace, false)
	if err != nil {
		return "", err
	}
	out, err := Run(ctx, opts, args...)
	if err != nil {
		if errors.Is(err, errPersonalGitTooLarge) {
			return "", err
		}
		var exited *exec.ExitError
		if len(args) > 0 && args[0] == "diff" && errors.As(err, &exited) && exited.ExitCode() == 1 && slices.Contains(args, "--no-index") {
			return out, nil
		}
		return "", errors.New("Git command failed. Check the working tree, branch and repository access")
	}
	return out, nil
}

func readPersonalGitStatus(ctx context.Context, workspace string) (personalGitStatus, error) {
	p, err := ReadPorcelainStatus(ctx, workspace, true)
	return personalGitStatus{Head: p.Head, Branch: p.Branch, Files: p.Files}, err
}

// ValidGitBranchName enforces git-check-ref-format(1) rules for refs/heads/<branch>.
func ValidGitBranchName(branch string) bool {
	if branch == "" || branch == "@" || strings.HasPrefix(branch, "-") ||
		strings.HasPrefix(branch, "/") || strings.HasSuffix(branch, "/") || strings.HasSuffix(branch, ".") ||
		strings.Contains(branch, "//") || strings.Contains(branch, "..") || strings.Contains(branch, "@{") ||
		strings.ContainsAny(branch, " ~^:?*[\\") {
		return false
	}
	for i := range len(branch) {
		if branch[i] < 0x20 || branch[i] == 0x7f {
			return false
		}
	}
	for _, c := range strings.Split(branch, "/") {
		if c == "" || strings.HasPrefix(c, ".") || strings.HasSuffix(c, ".lock") {
			return false
		}
	}
	return true
}

func validGitRelativePath(path string) bool {
	return path != "" && !filepath.IsAbs(path) && filepath.Clean(path) == path &&
		path != ".." && !strings.HasPrefix(path, "../") && strings.Split(path, "/")[0] != ".git"
}

func collectRequestPaths(path string, paths []string) ([]string, bool) {
	if len(paths) > 1000 {
		return nil, false
	}
	seen := make(map[string]struct{}, len(paths)+1)
	out := make([]string, 0, len(paths)+1)
	for _, p := range append([]string{path}, paths...) {
		if p == "" {
			continue
		}
		if !validGitRelativePath(p) {
			return nil, false
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	return out, true
}

func hasStagedChanges(files []PersonalGitFile) bool {
	return slices.ContainsFunc(files, func(f PersonalGitFile) bool {
		return len(f.Status) == 2 && f.Status[0] != ' ' && f.Status[0] != '?'
	})
}

func isUntracked(files []PersonalGitFile, p string) bool {
	return slices.ContainsFunc(files, func(f PersonalGitFile) bool { return f.Path == p && f.Status == "??" })
}

func enrichPersonalGitStatus(ctx context.Context, workspace string, status *personalGitStatus, baseSha string) {
	var wg sync.WaitGroup
	wg.Go(func() {
		if raw, err := PersonalGitCommand(ctx, workspace, "for-each-ref", "--format=%(refname:short)", "refs/heads"); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
				if name := strings.TrimSpace(line); name != "" {
					status.Branches = append(status.Branches, name)
				}
			}
		}
	})
	if protocol.ValidCommitSHA(baseSha) {
		wg.Go(func() {
			if raw, err := PersonalGitCommand(ctx, workspace, "diff", "--name-status", "-z", baseSha, "HEAD"); err == nil {
				parts := strings.Split(raw, "\x00")
				for i := 0; i+1 < len(parts) && len(status.BaseFiles) < 1000; {
					if parts[i] == "" {
						i++
						continue
					}
					letter := string(parts[i][0])
					if (letter == "R" || letter == "C") && i+2 < len(parts) {
						status.BaseFiles = append(status.BaseFiles, PersonalGitFile{Path: parts[i+2], Status: letter + " "})
						i += 3
					} else {
						status.BaseFiles = append(status.BaseFiles, PersonalGitFile{Path: parts[i+1], Status: letter + " "})
						i += 2
					}
				}
			}
		})
	}
	wg.Go(func() {
		if raw, err := PersonalGitCommand(ctx, workspace, "log", "-n", "15", "--format=%H%x1f%s%x1f%an%x1f%cr"); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
				if f := strings.SplitN(line, "\x1f", 4); len(f) == 4 && protocol.ValidCommitSHA(f[0]) {
					status.Commits = append(status.Commits, personalGitCommit{SHA: f[0], Subject: f[1], Author: f[2], RelativeDate: f[3]})
				}
			}
		}
	})
	wg.Go(func() {
		if raw, err := PersonalGitCommand(ctx, workspace, "stash", "list", "-n", "10", "--format=%gd%x1f%gs"); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
				if f := strings.SplitN(line, "\x1f", 2); len(f) == 2 {
					status.Stashes = append(status.Stashes, personalGitStash{Index: f[0], Message: f[1]})
				}
			}
		}
	})
	wg.Wait()
}

func PersonalGit(ctx context.Context, assignment protocol.Assignment, message protocol.Message) (string, error) {
	if !protocol.UUIDPattern.MatchString(message.OperationID) {
		return "", errors.New("Git requires an assigned retained Workspace and operation identity")
	}
	if len(message.Data) > 131072 {
		return "", errors.New("Invalid Workspace Git request")
	}
	input, err := protocol.DecodeStrictJSON[personalGitRequest](strings.NewReader(message.Data))
	if err != nil {
		return "", errors.New("Invalid Workspace Git request")
	}
	if !ValidGitBranchName(input.Branch) {
		return "", errors.New("Invalid Project default branch")
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.GitOperationTimeout)
	defer cancel()
	git := func(args ...string) (string, error) {
		return PersonalGitCommand(ctx, assignment.WorkspaceFolder, args...)
	}
	var status personalGitStatus
	if input.Action != "show" && input.Action != "stage" && input.Action != "unstage" &&
		!(input.Action == "diff" && (input.Scope == "staged" || input.Scope == "base")) {
		if status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder); err != nil {
			return "", err
		}
	}
	headMatches := protocol.ValidCommitSHA(input.ExpectedHead) && status.Head == input.ExpectedHead
	switch input.Action {
	case "status":
	case "show":
		if !validGitRelativePath(input.Path) {
			return "", errors.New("Select one Project file to inspect")
		}
		ref := input.Ref
		if ref == "" {
			ref = "HEAD"
		}
		if ref != "HEAD" && ref != ":0:" && !protocol.ValidCommitSHA(ref) {
			return "", errors.New("Invalid Git revision")
		}
		spec := ref + ":" + input.Path
		if ref == ":0:" {
			spec = ":0:" + input.Path
		}
		content, showErr := git("show", spec)
		if showErr != nil {
			content = ""
		}
		encoded, err := json.Marshal(map[string]any{"content": content, "exists": showErr == nil})
		return string(encoded), err
	case "diff":
		if !validGitRelativePath(input.Path) {
			return "", errors.New("Select one Project file for its diff")
		}
		args := []string{"diff", "--no-ext-diff", "--no-textconv"}
		switch input.Scope {
		case "staged":
			args = append(args, "--cached", "--", input.Path)
		case "base":
			if !protocol.ValidCommitSHA(input.BaseSha) {
				return "", errors.New("Base revision is required for branch diff")
			}
			args = append(args, input.BaseSha, "HEAD", "--", input.Path)
		default:
			if isUntracked(status.Files, input.Path) {
				args = append(args, "--no-index", "--", "/dev/null", input.Path)
			} else if input.Scope == "unstaged" {
				args = append(args, "--", input.Path)
			} else {
				args = append(args, "HEAD", "--", input.Path)
			}
		}
		diff, err := git(args...)
		if err != nil {
			return "", err
		}
		encoded, err := json.Marshal(map[string]string{"diff": diff})
		return string(encoded), err
	case "stage", "unstage":
		targets, ok := collectRequestPaths(input.Path, input.Paths)
		if !ok {
			return "", errors.New("Select one Project file to " + input.Action)
		}
		args := []string{"reset", "HEAD"}
		if input.Action == "stage" {
			args = []string{"add", "-A", "--", "."}
			if len(targets) > 0 {
				args = append([]string{"add", "--"}, targets...)
			}
		} else if len(targets) > 0 {
			args = append([]string{"reset", "HEAD", "--"}, targets...)
		}
		if _, err := git(args...); err != nil {
			return "", err
		}
	case "discard":
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before discarding")
		}
		targets, ok := collectRequestPaths(input.Path, input.Paths)
		if !ok || len(targets) == 0 {
			return "", errors.New("Select one Project file to discard")
		}
		var untracked, tracked []string
		for _, target := range targets {
			if isUntracked(status.Files, target) {
				untracked = append(untracked, target)
			} else {
				tracked = append(tracked, target)
			}
		}
		if len(untracked) > 0 {
			if _, err := git(append([]string{"clean", "-f", "--"}, untracked...)...); err != nil {
				return "", errors.New("Could not remove untracked file")
			}
		}
		if len(tracked) > 0 {
			if _, err := git(append([]string{"checkout", "HEAD", "--"}, tracked...)...); err != nil {
				return "", err
			}
		}
	case "branch-create", "branch-switch":
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before switching branches")
		}
		if input.TargetBranch == "" {
			return "", errors.New("Enter a branch name")
		}
		if !ValidGitBranchName(input.TargetBranch) {
			return "", errors.New("Invalid branch name")
		}
		if input.Action == "branch-create" {
			if _, err := git("checkout", "-b", input.TargetBranch); err != nil {
				return "", errors.New("Could not create branch. It may already exist")
			}
		} else if len(status.Files) != 0 {
			return "", errors.New("Commit or stash your changes before switching branches")
		} else if _, err := git("checkout", input.TargetBranch); err != nil {
			return "", errors.New("Could not switch to branch")
		}
	case "stash-push", "stash-pop":
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before continuing")
		}
		if input.Action == "stash-push" {
			if len(status.Files) == 0 {
				return "", errors.New("There are no changes to stash")
			}
			msg := strings.TrimSpace(input.Message)
			if msg == "" {
				msg = "Workspace stash"
			}
			if _, err := git("stash", "push", "-u", "-m", msg); err != nil {
				return "", err
			}
		} else {
			args := []string{"stash", "pop"}
			if strings.HasPrefix(input.StashIndex, "stash@{") && strings.HasSuffix(input.StashIndex, "}") {
				args = append(args, input.StashIndex)
			}
			if _, err := git(args...); err != nil {
				return "", errors.New("Could not apply stash cleanly. Inspect conflicts in the editor")
			}
		}
	case "commit", "fetch", "pull", "push":
		if !headMatches || status.Branch == "" {
			return "", errors.New("Workspace HEAD changed or is detached. Refresh Git status before continuing")
		}
		switch input.Action {
		case "commit":
			if len(strings.TrimSpace(input.Message)) == 0 || len(input.Message) > 240 ||
				len(input.AuthorName) == 0 || len(input.AuthorName) > 200 ||
				len(input.AuthorEmail) == 0 || len(input.AuthorEmail) > 254 {
				return "", errors.New("Commit requires a short message and the authenticated author")
			}
			if len(status.Files) == 0 {
				return "", errors.New("There are no saved changes to commit")
			}
			if !hasStagedChanges(status.Files) {
				if _, err := git("add", "-A", "--", "."); err != nil {
					return "", err
				}
			}
			if _, err := git(commitArgs(input.AuthorName, input.AuthorEmail, input.Message, message.OperationID)...); err != nil {
				return "", err
			}
		case "push":
			if !repositoryurl.Valid(input.Repository) {
				return "", errors.New("Push requires its Kabiro-scoped repository access")
			}
			if status.Branch == input.Branch && !input.AllowDefaultBranch {
				return "", errors.New("Direct push to the default branch requires confirmation or a new branch")
			}
			if _, err := git("push", "--", input.Repository, "HEAD:refs/heads/"+status.Branch); err != nil {
				return "", errors.New("Git push failed. Fetch and pull remote changes or check branch protection")
			}
		default:
			if !repositoryurl.Valid(input.Repository) {
				return "", errors.New("Fetch requires its Kabiro-scoped repository access")
			}
			if input.Action == "pull" && len(status.Files) != 0 {
				return "", errors.New("Commit your saved changes before pulling. No files were stashed or reset")
			}
			refspec := "+refs/heads/" + status.Branch + ":refs/remotes/origin/" + status.Branch
			if _, err := git(fetchNoWriteArgs(input.Repository, refspec)...); err != nil {
				return "", err
			}
			if input.Action == "pull" {
				if _, err := git("merge", "--ff-only", "--no-edit", "refs/remotes/origin/"+status.Branch); err != nil {
					return "", errors.New("Cannot fast-forward. Your commits are retained; merge the fetched branch explicitly in the terminal")
				}
			}
		}
	default:
		return "", errors.New("Unsupported Workspace Git action")
	}
	if input.Action != "status" && input.Action != "push" {
		if status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder); err != nil {
			return "", err
		}
	}
	if !input.SkipEnrich {
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	}
	encoded, err := json.Marshal(status)
	return string(encoded), err
}
