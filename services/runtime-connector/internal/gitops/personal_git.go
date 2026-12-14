package gitops

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
	"kabiro.dev/services/runtime-connector/internal/repositoryurl"
)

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

type personalGitFile struct {
	Path   string `json:"path"`
	Status string `json:"status"`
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
	Files     []personalGitFile   `json:"files"`
	Branches  []string            `json:"branches,omitempty"`
	BaseFiles []personalGitFile   `json:"baseFiles,omitempty"`
	Commits   []personalGitCommit `json:"commits,omitempty"`
	Stashes   []personalGitStash  `json:"stashes,omitempty"`
}

// Git belongs to the user's execution Sandbox, not the privileged Source
// service or the IDE backend. Project filters can never run as the parent.
func PersonalGitCommand(ctx context.Context, workspace string, args ...string) (string, error) {
	metadata := filepath.Join(workspace, ".git")
	info, err := os.Lstat(metadata)
	if err != nil || !info.IsDir() {
		return "", errors.New("Workspace Git metadata is unavailable")
	}
	base := append([]string{}, hardenedGitConfig...)
	base = append(base, "-c", "safe.directory="+workspace, "-c", "protocol.file.allow=never",
		"--git-dir="+metadata, "--work-tree="+workspace, "-C", workspace)
	command := procutil.OwnedCommand(ctx, "git", append(base, args...)...)
	command.Env = HardenedGitEnvironment("PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "GIT_REFLOG_ACTION=kabiro-personal-git")
	dropToDevUser(command)
	output := procutil.NewStrictBoundedBuffer(256<<10, errors.New("Git output exceeds 256 KiB; narrow the selected diff"))
	command.Stdout, command.Stderr = output, output
	if err := command.Run(); err != nil {
		if output.Truncated() {
			return "", errors.New("Git output exceeds 256 KiB. Inspect the selected file in the terminal")
		}
		var exited *exec.ExitError
		if len(args) > 0 && args[0] == "diff" && errors.As(err, &exited) &&
			exited.ExitCode() == 1 && strings.Contains(strings.Join(args, "\x00"), "--no-index") {
			return output.String(), nil
		}
		// Git can echo a fetch URL. Never return its operation capability.
		return "", errors.New("Git command failed. Check the working tree, branch and repository access")
	}
	return output.String(), nil
}

func porcelainV2XY(xy string) string {
	x, y := xy[0], xy[1]
	if x == '.' {
		x = ' '
	}
	if y == '.' {
		y = ' '
	}
	return string([]byte{x, y})
}

func readPersonalGitStatus(ctx context.Context, workspace string) (personalGitStatus, error) {
	status := personalGitStatus{Files: []personalGitFile{}}
	raw, err := PersonalGitCommand(ctx, workspace, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all")
	if err != nil {
		return status, err
	}
	entries := strings.Split(raw, "\x00")
	for index := 0; index < len(entries); index++ {
		entry := entries[index]
		if entry == "" {
			continue
		}
		if strings.HasPrefix(entry, "# ") {
			if oid, ok := strings.CutPrefix(entry, "# branch.oid "); ok {
				if oid == "(initial)" {
					return status, errors.New("Git command failed. Check the working tree, branch and repository access")
				}
				status.Head = oid
			} else if branch, ok := strings.CutPrefix(entry, "# branch.head "); ok {
				if branch != "(detached)" {
					status.Branch = branch
				}
			}
			continue
		}
		if len(status.Files) >= 1000 {
			return status, errors.New("Git status is too large or invalid")
		}
		switch entry[0] {
		case '1':
			parts := strings.SplitN(entry, " ", 9)
			if len(parts) != 9 || len(parts[1]) != 2 || parts[8] == "" {
				return status, errors.New("Git status is too large or invalid")
			}
			status.Files = append(status.Files, personalGitFile{Path: parts[8], Status: porcelainV2XY(parts[1])})
		case '2':
			parts := strings.SplitN(entry, " ", 10)
			if len(parts) != 10 || len(parts[1]) != 2 || parts[9] == "" {
				return status, errors.New("Git status is too large or invalid")
			}
			status.Files = append(status.Files, personalGitFile{Path: parts[9], Status: porcelainV2XY(parts[1])})
			index++ // -z emits the original rename/copy path as the next NUL-delimited field.
		case 'u':
			parts := strings.SplitN(entry, " ", 11)
			if len(parts) != 11 || len(parts[1]) != 2 || parts[10] == "" {
				return status, errors.New("Git status is too large or invalid")
			}
			status.Files = append(status.Files, personalGitFile{Path: parts[10], Status: porcelainV2XY(parts[1])})
		case '?':
			if len(entry) < 3 || entry[1] != ' ' {
				return status, errors.New("Git status is too large or invalid")
			}
			status.Files = append(status.Files, personalGitFile{Path: entry[2:], Status: "??"})
		case '!':
			continue
		default:
			return status, errors.New("Git status is too large or invalid")
		}
	}
	if !protocol.ValidCommitSHA(status.Head) {
		return status, errors.New("Git command failed. Check the working tree, branch and repository access")
	}
	return status, nil
}

// ValidGitBranchName enforces git-check-ref-format(1) rules for refs/heads/<branch>
// (plus rejecting leading '-' to prevent option injection) in pure Go.
func ValidGitBranchName(branch string) bool {
	if branch == "" || branch == "@" || strings.HasPrefix(branch, "-") ||
		strings.HasPrefix(branch, "/") || strings.HasSuffix(branch, "/") || strings.HasSuffix(branch, ".") ||
		strings.Contains(branch, "//") || strings.Contains(branch, "..") || strings.Contains(branch, "@{") {
		return false
	}
	for i := 0; i < len(branch); i++ {
		c := branch[i]
		if c < 0x20 || c == 0x7f || c == ' ' || c == '~' || c == '^' || c == ':' || c == '?' || c == '*' || c == '[' || c == '\\' {
			return false
		}
	}
	for _, component := range strings.Split(branch, "/") {
		if component == "" || strings.HasPrefix(component, ".") || strings.HasSuffix(component, ".lock") {
			return false
		}
	}
	return true
}

func validGitRelativePath(path string) bool {
	return path != "" &&
		!filepath.IsAbs(path) &&
		filepath.Clean(path) == path &&
		path != ".." &&
		!strings.HasPrefix(path, "../") &&
		strings.Split(path, "/")[0] != ".git"
}

func collectRequestPaths(path string, paths []string) ([]string, bool) {
	if len(paths) > 1000 {
		return nil, false
	}
	total := len(paths)
	if path != "" {
		total++
	}
	if total == 0 {
		return nil, true
	}
	seen := make(map[string]struct{}, total)
	result := make([]string, 0, total)
	add := func(candidate string) bool {
		if !validGitRelativePath(candidate) {
			return false
		}
		if _, exists := seen[candidate]; exists {
			return true
		}
		seen[candidate] = struct{}{}
		result = append(result, candidate)
		return true
	}
	if path != "" && !add(path) {
		return nil, false
	}
	for _, candidate := range paths {
		if !add(candidate) {
			return nil, false
		}
	}
	return result, true
}

func isUntrackedFile(files []personalGitFile, path string) bool {
	for _, file := range files {
		if file.Path == path && file.Status == "??" {
			return true
		}
	}
	return false
}

func hasStagedChanges(files []personalGitFile) bool {
	for _, file := range files {
		if len(file.Status) == 2 && file.Status[0] != ' ' && file.Status[0] != '?' {
			return true
		}
	}
	return false
}

func matchesExpectedHead(expected, current string) bool {
	return protocol.ValidCommitSHA(expected) && current == expected
}

func enrichPersonalGitStatus(ctx context.Context, workspace string, status *personalGitStatus, baseSha string) {
	var (
		branches  []string
		baseFiles []personalGitFile
		commits   []personalGitCommit
		stashes   []personalGitStash
		wg        sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		if rawBranches, err := PersonalGitCommand(ctx, workspace, "for-each-ref", "--format=%(refname:short)", "refs/heads"); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(rawBranches), "\n") {
				if name := strings.TrimSpace(line); name != "" {
					branches = append(branches, name)
				}
			}
		}
	}()
	if baseSha != "" && protocol.ValidCommitSHA(baseSha) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if rawBase, err := PersonalGitCommand(ctx, workspace, "diff", "--name-status", "-z", baseSha, "HEAD"); err == nil {
				parts := strings.Split(rawBase, "\x00")
				for i := 0; i+1 < len(parts) && len(baseFiles) < 1000; {
					code := parts[i]
					if code == "" {
						i++
						continue
					}
					letter := string(code[0])
					if letter == "R" || letter == "C" {
						if i+2 < len(parts) {
							baseFiles = append(baseFiles, personalGitFile{Path: parts[i+2], Status: letter + " "})
						}
						i += 3
					} else {
						baseFiles = append(baseFiles, personalGitFile{Path: parts[i+1], Status: letter + " "})
						i += 2
					}
				}
			}
		}()
	}
	go func() {
		defer wg.Done()
		if rawLog, err := PersonalGitCommand(ctx, workspace, "log", "-n", "15", "--format=%H%x1f%s%x1f%an%x1f%cr"); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(rawLog), "\n") {
				if fields := strings.SplitN(line, "\x1f", 4); len(fields) == 4 && protocol.ValidCommitSHA(fields[0]) {
					commits = append(commits, personalGitCommit{
						SHA: fields[0], Subject: fields[1], Author: fields[2], RelativeDate: fields[3],
					})
				}
			}
		}
	}()
	go func() {
		defer wg.Done()
		if rawStash, err := PersonalGitCommand(ctx, workspace, "stash", "list", "-n", "10", "--format=%gd%x1f%gs"); err == nil {
			for _, line := range strings.Split(strings.TrimSpace(rawStash), "\n") {
				if fields := strings.SplitN(line, "\x1f", 2); len(fields) == 2 {
					stashes = append(stashes, personalGitStash{Index: fields[0], Message: fields[1]})
				}
			}
		}
	}()
	wg.Wait()
	status.Branches = branches
	status.BaseFiles = baseFiles
	status.Commits = commits
	status.Stashes = stashes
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
	needsInitialStatus := true
	switch input.Action {
	case "show", "stage", "unstage":
		needsInitialStatus = false
	case "diff":
		if input.Scope == "staged" || input.Scope == "base" {
			needsInitialStatus = false
		}
	}
	var status personalGitStatus
	if needsInitialStatus {
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
	}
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
		var diff string
		switch input.Scope {
		case "staged":
			diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--cached", "--", input.Path)
		case "base":
			if !protocol.ValidCommitSHA(input.BaseSha) {
				return "", errors.New("Base revision is required for branch diff")
			}
			diff, err = git("diff", "--no-ext-diff", "--no-textconv", input.BaseSha, "HEAD", "--", input.Path)
		default:
			if isUntrackedFile(status.Files, input.Path) {
				diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", input.Path)
			} else if input.Scope == "unstaged" {
				diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--", input.Path)
			} else {
				diff, err = git("diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", input.Path)
			}
		}
		if err != nil {
			return "", err
		}
		encoded, err := json.Marshal(map[string]string{"diff": diff})
		return string(encoded), err
	case "stage":
		targets, ok := collectRequestPaths(input.Path, input.Paths)
		if !ok {
			return "", errors.New("Select one Project file to stage")
		}
		if len(targets) > 0 {
			if _, err := git(append([]string{"add", "--"}, targets...)...); err != nil {
				return "", err
			}
		} else if _, err := git("add", "-A", "--", "."); err != nil {
			return "", err
		}
	case "unstage":
		targets, ok := collectRequestPaths(input.Path, input.Paths)
		if !ok {
			return "", errors.New("Select one Project file to unstage")
		}
		if len(targets) > 0 {
			if _, err := git(append([]string{"reset", "HEAD", "--"}, targets...)...); err != nil {
				return "", err
			}
		} else if _, err := git("reset", "HEAD"); err != nil {
			return "", err
		}
	case "discard":
		if !matchesExpectedHead(input.ExpectedHead, status.Head) {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before discarding")
		}
		targets, ok := collectRequestPaths(input.Path, input.Paths)
		if !ok || len(targets) == 0 {
			return "", errors.New("Select one Project file to discard")
		}
		untrackedSet := make(map[string]struct{}, len(status.Files))
		for _, file := range status.Files {
			if file.Status == "??" {
				untrackedSet[file.Path] = struct{}{}
			}
		}
		var untracked, tracked []string
		for _, target := range targets {
			if _, isUntracked := untrackedSet[target]; isUntracked {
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
		if !matchesExpectedHead(input.ExpectedHead, status.Head) {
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
		} else {
			if len(status.Files) != 0 {
				return "", errors.New("Commit or stash your changes before switching branches")
			}
			if _, err := git("checkout", input.TargetBranch); err != nil {
				return "", errors.New("Could not switch to branch")
			}
		}
	case "stash-push", "stash-pop":
		if !matchesExpectedHead(input.ExpectedHead, status.Head) {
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
		if !matchesExpectedHead(input.ExpectedHead, status.Head) || status.Branch == "" {
			return "", errors.New("Workspace HEAD changed or is detached. Refresh Git status before continuing")
		}
		if input.Action == "commit" {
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
			if _, err := git("-c", "user.name="+input.AuthorName, "-c", "user.email="+input.AuthorEmail,
				"commit", "--cleanup=verbatim", "-m", input.Message+"\n\nKabiro-Operation: "+message.OperationID); err != nil {
				return "", err
			}
		} else if input.Action == "push" {
			if !repositoryurl.Valid(input.Repository) {
				return "", errors.New("Push requires its Kabiro-scoped repository access")
			}
			if status.Branch == input.Branch && !input.AllowDefaultBranch {
				return "", errors.New("Direct push to the default branch requires confirmation or a new branch")
			}
			if _, err := git("push", "--", input.Repository, "HEAD:refs/heads/"+status.Branch); err != nil {
				return "", errors.New("Git push failed. Fetch and pull remote changes or check branch protection")
			}
		} else {
			if !repositoryurl.Valid(input.Repository) {
				return "", errors.New("Fetch requires its Kabiro-scoped repository access")
			}
			if input.Action == "pull" && len(status.Files) != 0 {
				return "", errors.New("Commit your saved changes before pulling. No files were stashed or reset")
			}
			targetBranch := status.Branch
			if targetBranch == "" {
				targetBranch = input.Branch
			}
			if _, err := git("fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "--", input.Repository,
				"+refs/heads/"+targetBranch+":refs/remotes/origin/"+targetBranch); err != nil {
				return "", err
			}
			if input.Action == "pull" {
				if _, err := git("merge", "--ff-only", "--no-edit", "refs/remotes/origin/"+targetBranch); err != nil {
					return "", errors.New("Cannot fast-forward. Your commits are retained; merge the fetched branch explicitly in the terminal")
				}
			}
		}
	default:
		return "", errors.New("Unsupported Workspace Git action")
	}
	if input.Action != "status" && input.Action != "push" {
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
	}
	if !input.SkipEnrich {
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	}
	encoded, err := json.Marshal(status)
	return string(encoded), err
}
