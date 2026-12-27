package workspacefiles

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/gitops"
)

type FilesResult struct {
	Files     []string `json:"files"`
	Truncated bool     `json:"truncated"`
}

type Search struct {
	Query      string   `json:"query"`
	Regex      bool     `json:"regex,omitempty"`
	MatchCase  bool     `json:"matchCase,omitempty"`
	WholeWord  bool     `json:"wholeWord,omitempty"`
	Include    []string `json:"include,omitempty"`
	Exclude    []string `json:"exclude,omitempty"`
	MaxResults int      `json:"maxResults,omitempty"`
}

type SearchMatch struct {
	Line      int    `json:"line"`
	Character int    `json:"character"`
	Length    int    `json:"length"`
	LineText  string `json:"lineText"`
}

type SearchFile struct {
	Path    string        `json:"path"`
	Matches []SearchMatch `json:"matches"`
}

type SearchResult struct {
	Results   []SearchFile `json:"results"`
	Truncated bool         `json:"truncated"`
}

func (s *Source) Search(ctx context.Context, in Search) (SearchResult, error) {
	res := SearchResult{Results: []SearchFile{}}
	if s.ctx.Err() != nil {
		return res, os.ErrClosed
	}
	if len(in.Query) == 0 || len(in.Query) > 256 || len(in.Include)+len(in.Exclude) > 16 {
		return res, ErrPath
	}
	q := in.Query
	if !in.Regex {
		q = regexp.QuoteMeta(q)
	}
	if in.WholeWord {
		q = `\b(?:` + q + `)\b`
	}
	if !in.MatchCase {
		q = "(?i)" + q
	}
	matcher, err := regexp.Compile(q)
	if err != nil {
		return res, ErrPath
	}
	limit := in.MaxResults
	if limit <= 0 || limit > 500 {
		limit = 500
	}
	args := []string{"grep", "-n", "-I", "-z", "--no-color", "--no-index"}
	if _, err := os.Lstat(filepath.Join(s.dir, ".git")); err == nil {
		args[5] = "--untracked"
	}
	grepQuery := in.Query
	if in.Regex {
		grepQuery = strings.NewReplacer(`\d`, "[0-9]", `\s`, "[[:space:]]", `\w`, "[[:alnum:]_]", `(?:`, "(").Replace(grepQuery)
	}
	for flag, on := range map[string]bool{"-i": !in.MatchCase, "-w": in.WholeWord, "-E": in.Regex, "-F": !in.Regex} {
		if on {
			args = append(args, flag)
		}
	}
	args = append(args, "-e", grepQuery, "--")
	if len(in.Include) == 0 {
		args = append(args, ".")
	}
	addGlobs := func(pats []string, prefix string) error {
		for _, pat := range pats {
			if _, err := path.Match(pat, ""); len(pat) > 256 || strings.ContainsRune(pat, 0) || err != nil {
				return ErrPath
			}
			if !strings.Contains(pat, "/") {
				pat = "**/" + pat
			}
			args = append(args, prefix+pat)
		}
		return nil
	}
	if err := errors.Join(addGlobs(in.Include, ":(glob)"), addGlobs(in.Exclude, ":(exclude,glob)")); err != nil {
		return res, ErrPath
	}
	for _, dir := range excludedDirNames {
		args = append(args, ":(exclude,glob)**/"+dir+"/**")
	}
	args = append(args, ":(exclude,glob)**/"+savePrefix+"*")

	searchCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := gitops.Command(searchCtx, gitops.RunOptions{Workspace: s.dir}, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return res, err
	}
	if err := cmd.Start(); err != nil {
		return res, err
	}
	byFile, matches := map[string]int{}, 0
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 16<<10), 1<<20)
	for sc.Scan() && !res.Truncated {
		nameB, rest, ok1 := bytes.Cut(sc.Bytes(), []byte{0})
		rowB, line, ok2 := bytes.Cut(rest, []byte{0})
		name, row, rErr := string(nameB), 0, error(nil)
		if ok1 && ok2 {
			row, rErr = strconv.Atoi(string(rowB))
		}
		if !ok1 || !ok2 || rErr != nil || !validPath(name) || excludedWatchPath(name) || !utf8.Valid(line) {
			continue
		}
		if len(line) > 8192 {
			res.Truncated = true
			cancel()
			break
		}
		lineText := string(line)
		for _, sp := range matcher.FindAllIndex(line, -1) {
			if sp[0] == sp[1] {
				continue
			}
			idx, ok := byFile[name]
			if !ok {
				idx = len(res.Results)
				byFile[name] = idx
				res.Results = append(res.Results, SearchFile{Path: name})
			}
			res.Results[idx].Matches = append(res.Results[idx].Matches, SearchMatch{
				Line: row, Character: utf8.RuneCount(line[:sp[0]]) + 1, Length: utf8.RuneCount(line[sp[0]:sp[1]]), LineText: lineText,
			})
			if matches++; matches >= limit {
				res.Truncated = true
				cancel()
				break
			}
		}
	}
	if sc.Err() != nil {
		res.Truncated = true
		cancel()
	}
	if res.Truncated {
		_ = stdout.Close()
	}
	waitErr := cmd.Wait()
	if res.Truncated || ctx.Err() != nil {
		return res, ctx.Err()
	}
	var exitErr *exec.ExitError
	if waitErr != nil && (!errors.As(waitErr, &exitErr) || exitErr.ExitCode() != 1) {
		return res, waitErr
	}
	return res, nil
}

func (s *Source) Files(ctx context.Context) (FilesResult, error) {
	res := FilesResult{Files: []string{}}
	if s.ctx.Err() != nil {
		return res, os.ErrClosed
	}
	visited, errStop := 0, errors.New("stop")
	err := fs.WalkDir(s.root.FS(), ".", func(name string, d fs.DirEntry, wErr error) error {
		if ctx.Err() != nil || name == "." {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return wErr
		}
		if wErr != nil {
			if errors.Is(wErr, os.ErrNotExist) || errors.Is(wErr, os.ErrPermission) {
				return nil
			}
			return wErr
		}
		if !validPath(name) || excludedWatchPath(name) || !isPlainEntry(d) || visited >= 10_000 || strings.Count(name, "/") > 64 {
			if visited >= 10_000 || strings.Count(name, "/") > 64 {
				res.Truncated = true
			}
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		visited++
		if d.IsDir() {
			return nil
		}
		if len(res.Files) >= 5_000 {
			res.Truncated = true
			return errStop
		}
		res.Files = append(res.Files, name)
		return nil
	})
	if err != nil && !errors.Is(err, errStop) {
		return res, err
	}
	return res, ctx.Err()
}
