package gitops

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/procutil"
	"kabiro.dev/services/runtime-connector/internal/protocol"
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
	ExpectedHead       string   `json:"expectedHead,omitempty"`
	Repository         string   `json:"repository,omitempty"`
	Message            string   `json:"message,omitempty"`
	Amend              bool     `json:"amend,omitempty"`
	AuthorName         string   `json:"authorName,omitempty"`
	AuthorEmail        string   `json:"authorEmail,omitempty"`
}

type PersonalGitFile struct {
	Path      string `json:"path"`
	Status    string `json:"status"`
	OldPath   string `json:"oldPath,omitempty"`
	Additions int    `json:"additions,omitempty"`
	Deletions int    `json:"deletions,omitempty"`
}

type PersonalGitCommit struct {
	SHA          string   `json:"sha"`
	Parents      []string `json:"parents,omitempty"`
	Refs         []string `json:"refs,omitempty"`
	Subject      string   `json:"subject"`
	Author       string   `json:"author"`
	RelativeDate string   `json:"relativeDate"`
}

type PorcelainStatus struct {
	Head, Branch  string
	Ahead, Behind int
	Files         []PersonalGitFile
}

type personalGitStatus struct {
	Head             string              `json:"head"`
	Branch           string              `json:"branch"`
	Ahead            int                 `json:"ahead,omitempty"`
	Behind           int                 `json:"behind,omitempty"`
	LocalOnlyCommits *int                `json:"localOnlyCommits,omitempty"`
	StashCount       int                 `json:"stashCount,omitempty"`
	Files            []PersonalGitFile   `json:"files"`
	Branches         []string            `json:"branches,omitempty"`
	BaseFiles        []PersonalGitFile   `json:"baseFiles,omitempty"`
	Commits          []PersonalGitCommit `json:"commits,omitempty"`
}

func workspaceGitOptions(workspace string, discardErr bool) (RunOptions, error) {
	metadata := filepath.Join(workspace, ".git")
	if info, err := os.Lstat(metadata); err != nil || !info.IsDir() {
		return RunOptions{}, errors.New("Workspace Git metadata is unavailable")
	}
	return RunOptions{
		Workspace: workspace,
		Config:    []string{"-c", "protocol.file.allow=never", "-c", "http.followRedirects=false", "--git-dir=" + metadata, "--work-tree=" + workspace},
		ExtraEnv:  []string{"GIT_REFLOG_ACTION=kabiro-personal-git"},
		MaxBytes:  256 << 10, MaxBytesErr: errPersonalGitTooLarge, DiscardErr: discardErr, NoTrim: true,
	}, nil
}

func ReadPorcelainStatus(ctx context.Context, workspace string) (PorcelainStatus, error) {
	status := PorcelainStatus{Files: []PersonalGitFile{}}
	opts, err := workspaceGitOptions(workspace, true)
	if err != nil {
		return status, err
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
		e := entries[i]
		if e == "" {
			continue
		}
		if strings.HasPrefix(e, "# ") {
			if oid, ok := strings.CutPrefix(e, "# branch.oid "); ok && oid != "(initial)" {
				status.Head = oid
			} else if br, ok := strings.CutPrefix(e, "# branch.head "); ok && br != "(detached)" {
				status.Branch = br
			} else if ab, ok := strings.CutPrefix(e, "# branch.ab "); ok {
				if parts := strings.Fields(ab); len(parts) == 2 {
					status.Ahead, _ = strconv.Atoi(strings.TrimPrefix(parts[0], "+"))
					status.Behind, _ = strconv.Atoi(strings.TrimPrefix(parts[1], "-"))
				}
			}
			continue
		}
		if len(status.Files) >= 1000 {
			return status, invalid
		}
		switch e[0] {
		case '1', '2', 'u':
			n := map[byte]int{'1': 9, '2': 10, 'u': 11}[e[0]]
			parts := strings.SplitN(e, " ", n)
			if len(parts) != n || len(parts[1]) != 2 || parts[n-1] == "" {
				return status, invalid
			}
			status.Files = append(status.Files, PersonalGitFile{Path: parts[n-1], Status: strings.ReplaceAll(parts[1], ".", " ")})
			if e[0] == '2' {
				i++
			}
		case '?':
			if len(e) < 3 || e[1] != ' ' {
				return status, invalid
			}
			status.Files = append(status.Files, PersonalGitFile{Path: e[2:], Status: "??"})
		case '!':
		default:
			return status, invalid
		}
	}
	if status.Head != "" && !protocol.ValidCommitSHA(status.Head) {
		return status, errors.New(failMsg)
	}
	if len(status.Files) > 0 {
		args := [][]string{{"diff", "--numstat", "-z", "HEAD"}}
		if status.Head == "" {
			args = [][]string{{"diff", "--numstat", "-z", "--cached"}, {"diff", "--numstat", "-z"}}
		}
		for _, argv := range args {
			if raw, err := Run(ctx, opts, argv...); err == nil {
				mergePersonalGitNumstat(status.Files, raw)
			}
		}
	}
	return status, nil
}

func mergePersonalGitNumstat(files []PersonalGitFile, raw string) {
	byPath := make(map[string]int, len(files))
	for i, file := range files {
		byPath[file.Path] = i
	}
	entries := strings.Split(raw, "\x00")
	for i := 0; i < len(entries); i++ {
		parts := strings.SplitN(entries[i], "\t", 3)
		if len(parts) != 3 {
			continue
		}
		path := parts[2]
		if path == "" { // Renames carry separate old and new NUL-delimited paths.
			if i+2 >= len(entries) {
				break
			}
			path = entries[i+2]
			i += 2
		}
		additions, addErr := strconv.Atoi(parts[0])
		deletions, delErr := strconv.Atoi(parts[1])
		if index, ok := byPath[path]; ok && addErr == nil && delErr == nil && additions >= 0 && deletions >= 0 {
			files[index].Additions += additions
			files[index].Deletions += deletions
		}
	}
}

func runPersonalGit(ctx context.Context, workspace string, args ...string) (string, error) {
	opts, err := workspaceGitOptions(workspace, false)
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

func ValidGitBranchName(branch string) bool {
	if branch == "" || branch == "@" || strings.HasPrefix(branch, "-") || strings.HasPrefix(branch, "/") ||
		strings.HasSuffix(branch, "/") || strings.HasSuffix(branch, ".") || strings.Contains(branch, "//") ||
		strings.Contains(branch, "..") || strings.Contains(branch, "@{") || strings.ContainsAny(branch, " ~^:?*[\\") {
		return false
	}
	for i := range len(branch) {
		if branch[i] < 0x20 || branch[i] == 0x7f {
			return false
		}
	}
	for c := range strings.SplitSeq(branch, "/") {
		if c == "" || strings.HasPrefix(c, ".") || strings.HasSuffix(c, ".lock") {
			return false
		}
	}
	return true
}

func validGitRelativePath(p string) bool {
	return p != "" && p != "." && !filepath.IsAbs(p) && filepath.Clean(p) == p &&
		p != ".." && !strings.HasPrefix(p, "../") && strings.Split(p, "/")[0] != ".git"
}

func collectRequestPaths(p string, paths []string) ([]string, bool) {
	if len(paths) > 1000 {
		return nil, false
	}
	seen, out := make(map[string]struct{}, len(paths)+1), make([]string, 0, len(paths)+1)
	for _, item := range append([]string{p}, paths...) {
		if item == "" {
			continue
		}
		if !validGitRelativePath(item) {
			return nil, false
		}
		if _, ok := seen[item]; !ok {
			seen[item] = struct{}{}
			out = append(out, item)
		}
	}
	return out, true
}

func isUntracked(files []PersonalGitFile, p string) bool {
	return slices.ContainsFunc(files, func(f PersonalGitFile) bool { return f.Path == p && f.Status == "??" })
}

func parseNameStatusZ(raw string, limit int, includeOldPath bool) []PersonalGitFile {
	files, parts := []PersonalGitFile{}, strings.Split(raw, "\x00")
	for i := 0; i+1 < len(parts) && len(files) < limit; {
		if parts[i] == "" {
			i++
			continue
		}
		letter := string(parts[i][0])
		if (letter == "R" || letter == "C") && i+2 < len(parts) {
			entry := PersonalGitFile{Path: parts[i+2], Status: letter + " "}
			if includeOldPath {
				entry.OldPath = parts[i+1]
			}
			files, i = append(files, entry), i+3
		} else {
			files, i = append(files, PersonalGitFile{Path: parts[i+1], Status: letter + " "}), i+2
		}
	}
	return files
}

func enrichPersonalGitStatus(ctx context.Context, workspace string, status *personalGitStatus, baseSha string) {
	var wg sync.WaitGroup
	wg.Go(func() {
		if raw, err := runPersonalGit(ctx, workspace, "for-each-ref", "--format=%(refname:short)", "refs/heads"); err == nil {
			for line := range strings.SplitSeq(strings.TrimSpace(raw), "\n") {
				if name := strings.TrimSpace(line); name != "" && len(status.Branches) < 500 {
					status.Branches = append(status.Branches, name)
				}
			}
		}
	})
	wg.Go(func() {
		raw, err := runPersonalGit(ctx, workspace, "log", "-n", "25", "--topo-order", "--format=%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%cr")
		if err != nil {
			return
		}
		for line := range strings.SplitSeq(strings.TrimSpace(raw), "\n") {
			parts := strings.SplitN(line, "\x1f", 6)
			if len(parts) != 6 || !protocol.ValidCommitSHA(parts[0]) {
				continue
			}
			var parents, refs []string
			for p := range strings.FieldsSeq(parts[1]) {
				if protocol.ValidCommitSHA(p) && len(parents) < 16 {
					parents = append(parents, p)
				}
			}
			for r := range strings.SplitSeq(parts[2], ",") {
				if clean := strings.TrimSpace(r); clean != "" && len(refs) < 16 {
					refs = append(refs, clean)
				}
			}
			status.Commits = append(status.Commits, PersonalGitCommit{SHA: parts[0], Parents: parents, Refs: refs, Subject: parts[3], Author: parts[4], RelativeDate: parts[5]})
		}
	})
	wg.Go(func() {
		if raw, err := runPersonalGit(ctx, workspace, "stash", "list", "--format=%gd"); err == nil && strings.TrimSpace(raw) != "" {
			status.StashCount = strings.Count(strings.TrimSpace(raw), "\n") + 1
		}
	})
	if protocol.ValidCommitSHA(baseSha) {
		wg.Go(func() {
			if raw, err := runPersonalGit(ctx, workspace, "diff", "--name-status", "-z", baseSha, "HEAD"); err == nil {
				status.BaseFiles = parseNameStatusZ(raw, 1000, false)
			}
		})
	}
	wg.Wait()
}

func marshalJSONString(v any) (string, error) { b, err := json.Marshal(v); return string(b), err }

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
	ws := assignment.WorkspaceFolder
	git := func(args ...string) (string, error) { return runPersonalGit(ctx, ws, args...) }
	readStatus := func() (personalGitStatus, error) {
		p, err := ReadPorcelainStatus(ctx, ws)
		return personalGitStatus{Head: p.Head, Branch: p.Branch, Ahead: p.Ahead, Behind: p.Behind, Files: p.Files}, err
	}
	if input.Action == "status" {
		var (
			wg        sync.WaitGroup
			porcelain personalGitStatus
			statusErr error
			localOnly *int
			enriched  personalGitStatus
		)
		wg.Go(func() { porcelain, statusErr = readStatus() })
		wg.Go(func() {
			if refs, rErr := git("for-each-ref", "--count=1", "refs/remotes/"); rErr == nil && strings.TrimSpace(refs) != "" {
				if out, cErr := git("rev-list", "--count", "--branches", "HEAD", "--not", "--remotes"); cErr == nil {
					if n, pErr := strconv.Atoi(strings.TrimSpace(out)); pErr == nil && n >= 0 {
						localOnly = &n
					}
				}
			}
		})
		if !input.SkipEnrich {
			wg.Go(func() { enrichPersonalGitStatus(ctx, ws, &enriched, input.BaseSha) })
		}
		wg.Wait()
		if statusErr != nil {
			return "", statusErr
		}
		porcelain.LocalOnlyCommits = localOnly
		porcelain.Branches = enriched.Branches
		porcelain.Commits = enriched.Commits
		porcelain.StashCount = enriched.StashCount
		porcelain.BaseFiles = enriched.BaseFiles
		return marshalJSONString(porcelain)
	}
	var status personalGitStatus
	if input.Action != "show" && input.Action != "commit-files" && input.Action != "stage" && input.Action != "unstage" &&
		!(input.Action == "diff" && (input.Scope == "staged" || input.Scope == "base")) {
		if status, err = readStatus(); err != nil {
			return "", err
		}
	}
	headMatches := protocol.ValidCommitSHA(input.ExpectedHead) && status.Head == input.ExpectedHead
	switch input.Action {
	case "commit-files":
		if !protocol.ValidCommitSHA(input.Ref) {
			return "", errors.New("Invalid Git revision")
		}
		parent := ""
		if pRaw, pErr := git("rev-parse", "--verify", input.Ref+"^"); pErr == nil && protocol.ValidCommitSHA(strings.TrimSpace(pRaw)) {
			parent = strings.TrimSpace(pRaw)
		}
		raw, err := git("diff-tree", "-m", "--first-parent", "-M", "--no-commit-id", "--name-status", "-r", "--root", "-z", input.Ref)
		if err != nil {
			return "", err
		}
		return marshalJSONString(map[string]any{"sha": input.Ref, "parent": parent, "files": parseNameStatusZ(raw, 500, true)})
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
			if errors.Is(showErr, errPersonalGitTooLarge) {
				return "", showErr
			}
			content = ""
		}
		return marshalJSONString(map[string]any{"content": content, "exists": showErr == nil})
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
		return marshalJSONString(map[string]string{"diff": diff})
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
		targets, ok := collectRequestPaths(input.Path, input.Paths)
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before discarding")
		}
		if !ok || len(targets) == 0 {
			return "", errors.New("Select one Project file to discard")
		}
		var untracked, tracked []string
		for _, t := range targets {
			if isUntracked(status.Files, t) {
				untracked = append(untracked, t)
			} else {
				tracked = append(tracked, t)
			}
		}
		if len(untracked) > 0 {
			if _, err := git(append([]string{"clean", "-f", "--"}, untracked...)...); err != nil {
				return "", errors.New("Could not remove untracked file")
			}
		}
		if len(tracked) > 0 {
			if _, err := git(append([]string{"checkout", "--"}, tracked...)...); err != nil {
				return "", err
			}
		}
	case "branch-create", "branch-switch":
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before switching branches")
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
	case "commit", "fetch", "pull", "push":
		if !headMatches || status.Branch == "" {
			return "", errors.New("Workspace HEAD changed or is detached. Refresh Git status before continuing")
		}
		switch input.Action {
		case "commit":
			if len(strings.TrimSpace(input.Message)) == 0 || utf8.RuneCountInString(input.Message) > 2000 ||
				len(input.AuthorName) == 0 || len(input.AuthorName) > 200 ||
				len(input.AuthorEmail) == 0 || len(input.AuthorEmail) > 254 {
				return "", errors.New("Commit requires a message and the authenticated author")
			}
			if len(status.Files) == 0 && !input.Amend {
				return "", errors.New("There are no saved changes to commit")
			}
			hasStaged := slices.ContainsFunc(status.Files, func(f PersonalGitFile) bool { return len(f.Status) == 2 && f.Status[0] != ' ' && f.Status[0] != '?' })
			if !input.Amend && len(status.Files) > 0 && !hasStaged {
				if _, err := git("add", "-A", "--", "."); err != nil {
					return "", err
				}
			}
			args := commitArgs(input.AuthorName, input.AuthorEmail, input.Message, message.OperationID)
			if input.Amend {
				args = append(args, "--amend")
			}
			if _, err := git(args...); err != nil {
				return "", err
			}
		case "push":
			if !protocol.ValidRepositoryURL(input.Repository) {
				return "", errors.New("Push requires its Kabiro-scoped repository access")
			}
			if status.Branch == input.Branch && !input.AllowDefaultBranch {
				return "", errors.New("Direct push to the default branch requires confirmation or a new branch")
			}
			opts, optErr := workspaceGitOptions(ws, false)
			if optErr != nil {
				return "", optErr
			}
			alias, remoteEnv := scopedRemote(input.Repository)
			opts.ExtraEnv = append(opts.ExtraEnv, remoteEnv...)
			if _, err := Run(ctx, opts, "push", "--", alias, "HEAD:refs/heads/"+status.Branch); err != nil {
				return "", errors.New("Git push failed. Fetch and pull remote changes or check branch protection")
			}
			_, _ = git("update-ref", "refs/remotes/origin/"+status.Branch, status.Head)
		default:
			if !protocol.ValidRepositoryURL(input.Repository) {
				return "", errors.New("Fetch requires its Kabiro-scoped repository access")
			}
			if input.Action == "pull" && len(status.Files) != 0 {
				return "", errors.New("Commit your saved changes before pulling. No files were stashed or reset")
			}
			opts, optErr := workspaceGitOptions(ws, false)
			if optErr != nil {
				return "", optErr
			}
			alias, remoteEnv := scopedRemote(input.Repository)
			opts.ExtraEnv = append(opts.ExtraEnv, remoteEnv...)
			refspec := "+refs/heads/" + status.Branch + ":refs/remotes/origin/" + status.Branch
			if _, err := Run(ctx, opts, fetchNoWriteArgs(alias, refspec)...); err != nil {
				return "", err
			}
			if input.Action == "pull" {
				if _, err := git("merge", "--ff-only", "--no-edit", "refs/remotes/origin/"+status.Branch); err != nil {
					return "", errors.New("Cannot fast-forward. Your commits are retained; merge the fetched branch explicitly in the terminal")
				}
			}
		}
	case "stash-push":
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before stashing")
		}
		if len(status.Files) == 0 {
			return "", errors.New("There are no changes to stash")
		}
		if _, err := git("stash", "push", "-u", "-m", "kabiro-ide-stash"); err != nil {
			return "", errors.New("Could not stash working tree changes")
		}
	case "stash-pop":
		if !headMatches {
			return "", errors.New("Workspace HEAD changed. Refresh Git status before applying stash")
		}
		if _, err := git("stash", "pop"); err != nil {
			return "", errors.New("Could not pop latest stash. Resolve any conflicts first")
		}
	default:
		return "", errors.New("Unsupported Workspace Git action")
	}
	var (
		wg        sync.WaitGroup
		postErr   error
		postState personalGitStatus
		enriched  personalGitStatus
	)
	wg.Go(func() { postState, postErr = readStatus() })
	if !input.SkipEnrich {
		wg.Go(func() { enrichPersonalGitStatus(ctx, ws, &enriched, input.BaseSha) })
	}
	wg.Wait()
	if postErr != nil {
		return "", postErr
	}
	postState.Branches = enriched.Branches
	postState.Commits = enriched.Commits
	postState.StashCount = enriched.StashCount
	postState.BaseFiles = enriched.BaseFiles
	return marshalJSONString(postState)
}
