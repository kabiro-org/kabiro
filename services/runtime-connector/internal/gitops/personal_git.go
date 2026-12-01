package gitops

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"github.com/kabiro-org/kabiro/services/runtime-connector/internal/procutil"
	"github.com/kabiro-org/kabiro/services/runtime-connector/internal/protocol"
	"github.com/kabiro-org/kabiro/services/runtime-connector/internal/repositoryurl"
)

type personalGitRequest struct {
	Action             string `json:"action"`
	Branch             string `json:"branch"`
	Path               string `json:"path,omitempty"`
	Scope              string `json:"scope,omitempty"`
	Ref                string `json:"ref,omitempty"`
	BaseSha            string `json:"baseSha,omitempty"`
	TargetBranch       string `json:"targetBranch,omitempty"`
	AllowDefaultBranch bool   `json:"allowDefaultBranch,omitempty"`
	StashIndex         string `json:"stashIndex,omitempty"`
	ExpectedHead       string `json:"expectedHead,omitempty"`
	Repository         string `json:"repository,omitempty"`
	Message            string `json:"message,omitempty"`
	AuthorName         string `json:"authorName,omitempty"`
	AuthorEmail        string `json:"authorEmail,omitempty"`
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

var personalGitOperation = regexp.MustCompile(`^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$`)
var personalGitSHA = regexp.MustCompile(`^[a-f0-9]{40}(?:[a-f0-9]{24})?$`)

type gitOutputBuffer struct {
	bytes.Buffer
	exceeded bool
}

func (buffer *gitOutputBuffer) Write(data []byte) (int, error) {
	if buffer.Len()+len(data) > 256<<10 {
		buffer.exceeded = true
		return 0, errors.New("Git output exceeds 256 KiB; narrow the selected diff")
	}
	return buffer.Buffer.Write(data)
}

// Git belongs to the user's execution Sandbox, not the privileged Source
// service or the IDE backend. Project filters can never run as the parent.
func PersonalGitCommand(ctx context.Context, workspace string, args ...string) (string, error) {
	metadata := filepath.Join(workspace, ".git")
	info, err := os.Lstat(metadata)
	if err != nil || !info.IsDir() {
		return "", errors.New("Workspace Git metadata is unavailable")
	}
	base := []string{"-c", "safe.directory=" + workspace, "-c", "core.hooksPath=/dev/null",
		"-c", "core.fsmonitor=false", "-c", "credential.helper=", "-c", "commit.gpgSign=false",
		"-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never",
		"--git-dir=" + metadata, "--work-tree=" + workspace, "-C", workspace}
	command := procutil.OwnedCommand(ctx, "git", append(base, args...)...)
	command.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp",
		"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0",
		"GIT_REFLOG_ACTION=factory-personal-git"}
	if os.Geteuid() == 0 {
		if command.SysProcAttr == nil {
			command.SysProcAttr = &syscall.SysProcAttr{}
		}
		command.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000}
	}
	var output gitOutputBuffer
	command.Stdout, command.Stderr = &output, &output
	if err := command.Run(); err != nil {
		if output.exceeded {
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

func readPersonalGitStatus(ctx context.Context, workspace string) (personalGitStatus, error) {
	status := personalGitStatus{Files: []personalGitFile{}}
	head, err := PersonalGitCommand(ctx, workspace, "rev-parse", "--verify", "HEAD")
	if err != nil {
		return status, err
	}
	status.Head = strings.TrimSpace(head)
	branch, err := PersonalGitCommand(ctx, workspace, "symbolic-ref", "--quiet", "--short", "HEAD")
	if err == nil {
		status.Branch = strings.TrimSpace(branch)
	}
	raw, err := PersonalGitCommand(ctx, workspace, "status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return status, err
	}
	entries := strings.Split(raw, "\x00")
	for index := 0; index < len(entries); index++ {
		entry := entries[index]
		if entry == "" {
			continue
		}
		if len(entry) < 4 || len(status.Files) >= 1000 {
			return status, errors.New("Git status is too large or invalid")
		}
		status.Files = append(status.Files, personalGitFile{Path: entry[3:], Status: entry[:2]})
		if strings.ContainsAny(entry[:2], "RC") {
			index++ // -z emits the original rename/copy path as the next field.
		}
	}
	return status, nil
}

func validGitRelativePath(path string) bool {
	return path != "" &&
		!filepath.IsAbs(path) &&
		filepath.Clean(path) == path &&
		path != ".." &&
		!strings.HasPrefix(path, "../") &&
		strings.Split(path, "/")[0] != ".git"
}

func enrichPersonalGitStatus(ctx context.Context, workspace string, status *personalGitStatus, baseSha string) {
	if rawBranches, err := PersonalGitCommand(ctx, workspace, "for-each-ref", "--format=%(refname:short)", "refs/heads"); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(rawBranches), "\n") {
			if name := strings.TrimSpace(line); name != "" {
				status.Branches = append(status.Branches, name)
			}
		}
	}
	if baseSha != "" && personalGitSHA.MatchString(baseSha) {
		if rawBase, err := PersonalGitCommand(ctx, workspace, "diff", "--name-status", "-z", baseSha, "HEAD"); err == nil {
			parts := strings.Split(rawBase, "\x00")
			for i := 0; i+1 < len(parts) && len(status.BaseFiles) < 1000; {
				code := parts[i]
				if code == "" {
					i++
					continue
				}
				letter := string(code[0])
				if letter == "R" || letter == "C" {
					if i+2 < len(parts) {
						status.BaseFiles = append(status.BaseFiles, personalGitFile{Path: parts[i+2], Status: letter + " "})
					}
					i += 3
				} else {
					status.BaseFiles = append(status.BaseFiles, personalGitFile{Path: parts[i+1], Status: letter + " "})
					i += 2
				}
			}
		}
	}
	if rawLog, err := PersonalGitCommand(ctx, workspace, "log", "-n", "15", "--format=%H%x1f%s%x1f%an%x1f%cr"); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(rawLog), "\n") {
			if line == "" {
				continue
			}
			fields := strings.SplitN(line, "\x1f", 4)
			if len(fields) == 4 && personalGitSHA.MatchString(fields[0]) {
				status.Commits = append(status.Commits, personalGitCommit{
					SHA:          fields[0],
					Subject:      fields[1],
					Author:       fields[2],
					RelativeDate: fields[3],
				})
			}
		}
	}
	if rawStash, err := PersonalGitCommand(ctx, workspace, "stash", "list", "-n", "10", "--format=%gd%x1f%gs"); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(rawStash), "\n") {
			if line == "" {
				continue
			}
			fields := strings.SplitN(line, "\x1f", 2)
			if len(fields) == 2 {
				status.Stashes = append(status.Stashes, personalGitStash{
					Index:   fields[0],
					Message: fields[1],
				})
			}
		}
	}
}

func hasStagedChanges(files []personalGitFile) bool {
	for _, file := range files {
		if len(file.Status) == 2 && file.Status[0] != ' ' && file.Status[0] != '?' {
			return true
		}
	}
	return false
}

func PersonalGit(ctx context.Context, assignment protocol.Assignment, message protocol.Message) (string, error) {
	if !assignment.PreserveWorkspace || !personalGitOperation.MatchString(message.OperationID) {
		return "", errors.New("Git requires an assigned retained Workspace and operation identity")
	}
	var input personalGitRequest
	decoder := json.NewDecoder(strings.NewReader(message.Data))
	decoder.DisallowUnknownFields()
	if len(message.Data) > 8192 || decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
		return "", errors.New("Invalid Workspace Git request")
	}
	ctx, cancel := context.WithTimeout(ctx, procutil.GitOperationTimeout)
	defer cancel()
	git := func(args ...string) (string, error) {
		return PersonalGitCommand(ctx, assignment.WorkspaceFolder, args...)
	}
	if _, err := git("check-ref-format", "refs/heads/"+input.Branch); err != nil {
		return "", errors.New("Invalid Project default branch")
	}
	status, err := readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
	if err != nil {
		return "", err
	}
	switch input.Action {
	case "status":
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	case "show":
		if !validGitRelativePath(input.Path) {
			return "", errors.New("Select one Project file to inspect")
		}
		ref := input.Ref
		if ref == "" {
			ref = "HEAD"
		}
		validRef := ref == "HEAD" || ref == ":0:" || personalGitSHA.MatchString(ref)
		if !validRef {
			return "", errors.New("Invalid Git revision")
		}
		spec := ref + ":" + input.Path
		if ref == ":0:" {
			spec = ":0:" + input.Path
		}
		content, showErr := git("show", spec)
		exists := showErr == nil
		if !exists {
			content = ""
		}
		encoded, err := json.Marshal(map[string]any{"content": content, "exists": exists})
		return string(encoded), err
	case "diff":
		if !validGitRelativePath(input.Path) {
			return "", errors.New("Select one Project file for its diff")
		}
		var diff string
		switch input.Scope {
		case "staged":
			diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--cached", "--", input.Path)
		case "unstaged":
			diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--", input.Path)
			for _, file := range status.Files {
				if file.Path == input.Path && file.Status == "??" {
					diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", input.Path)
					break
				}
			}
		case "base":
			if !personalGitSHA.MatchString(input.BaseSha) {
				return "", errors.New("Base revision is required for branch diff")
			}
			diff, err = git("diff", "--no-ext-diff", "--no-textconv", input.BaseSha, "HEAD", "--", input.Path)
		default:
			diff, err = git("diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", input.Path)
			for _, file := range status.Files {
				if file.Path == input.Path && file.Status == "??" {
					diff, err = git("diff", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", input.Path)
					break
				}
			}
		}
		if err != nil {
			return "", err
		}
		encoded, err := json.Marshal(map[string]string{"diff": diff})
		return string(encoded), err
	case "stage":
		if input.Path != "" {
			if !validGitRelativePath(input.Path) {
				return "", errors.New("Select one Project file to stage")
			}
			if _, err := git("add", "--", input.Path); err != nil {
				return "", err
			}
		} else {
			if _, err := git("add", "-A", "--", "."); err != nil {
				return "", err
			}
		}
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	case "unstage":
		if input.Path != "" {
			if !validGitRelativePath(input.Path) {
				return "", errors.New("Select one Project file to unstage")
			}
			if _, err := git("reset", "HEAD", "--", input.Path); err != nil {
				return "", err
			}
		} else {
			if _, err := git("reset", "HEAD"); err != nil {
				return "", err
			}
		}
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	case "discard":
		if !personalGitSHA.MatchString(input.ExpectedHead) || status.Head != input.ExpectedHead {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before discarding")
		}
		if !validGitRelativePath(input.Path) {
			return "", errors.New("Select one Project file to discard")
		}
		untracked := false
		for _, file := range status.Files {
			if file.Path == input.Path && file.Status == "??" {
				untracked = true
				break
			}
		}
		if untracked {
			if err := os.Remove(filepath.Join(assignment.WorkspaceFolder, input.Path)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", errors.New("Could not remove untracked file")
			}
		} else {
			if _, err := git("checkout", "HEAD", "--", input.Path); err != nil {
				return "", err
			}
		}
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	case "branch-create", "branch-switch":
		if !personalGitSHA.MatchString(input.ExpectedHead) || status.Head != input.ExpectedHead {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before switching branches")
		}
		if input.TargetBranch == "" {
			return "", errors.New("Enter a branch name")
		}
		if _, err := git("check-ref-format", "refs/heads/"+input.TargetBranch); err != nil {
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
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	case "stash-push", "stash-pop":
		if !personalGitSHA.MatchString(input.ExpectedHead) || status.Head != input.ExpectedHead {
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
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	case "commit", "fetch", "pull", "push":
		if !personalGitSHA.MatchString(input.ExpectedHead) || status.Head != input.ExpectedHead || status.Branch == "" {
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
				"commit", "--cleanup=verbatim", "-m", input.Message+"\n\nFactory-Operation: "+message.OperationID); err != nil {
				return "", err
			}
		} else if input.Action == "push" {
			if !repositoryurl.Valid(input.Repository) {
				return "", errors.New("Push requires its Factory-scoped repository access")
			}
			if status.Branch == input.Branch && !input.AllowDefaultBranch {
				return "", errors.New("Direct push to the default branch requires confirmation or a new branch")
			}
			if _, err := git("push", "--", input.Repository, "HEAD:refs/heads/"+status.Branch); err != nil {
				return "", errors.New("Git push failed. Fetch and pull remote changes or check branch protection")
			}
		} else {
			if !repositoryurl.Valid(input.Repository) {
				return "", errors.New("Fetch requires its Factory-scoped repository access")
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
		status, err = readPersonalGitStatus(ctx, assignment.WorkspaceFolder)
		if err != nil {
			return "", err
		}
		enrichPersonalGitStatus(ctx, assignment.WorkspaceFolder, &status, input.BaseSha)
	default:
		return "", errors.New("Unsupported Workspace Git action")
	}
	encoded, err := json.Marshal(status)
	return string(encoded), err
}
