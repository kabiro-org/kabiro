package workspacefiles

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const (
	maxSearchVisited      = 10_000
	maxSearchScannedBytes = 32 << 20
	maxSearchLineBytes    = 8192
	maxListedFiles        = 5_000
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

var errStopWalk = errors.New("stop walk")

func compileGlobs(patterns []string) ([]*regexp.Regexp, error) {
	out := make([]*regexp.Regexp, 0, len(patterns))
	for _, pat := range patterns {
		if _, err := path.Match(pat, ""); len(pat) > 256 || strings.ContainsRune(pat, 0) || err != nil {
			return nil, ErrPath
		}
		var b strings.Builder
		if strings.Contains(pat, "/") {
			b.WriteByte('^')
		} else {
			b.WriteString(`(?:^|/)`)
		}
		for i := 0; i < len(pat); i++ {
			switch {
			case strings.HasPrefix(pat[i:], "**/"):
				b.WriteString(`(?:.*/)?`)
				i += 2
			case strings.HasPrefix(pat[i:], "**"):
				b.WriteString(`.*`)
				i++
			case pat[i] == '*':
				b.WriteString(`[^/]*`)
			case pat[i] == '?':
				b.WriteString(`[^/]`)
			default:
				b.WriteString(regexp.QuoteMeta(pat[i : i+1]))
			}
		}
		b.WriteByte('$')
		re, err := regexp.Compile(b.String())
		if err != nil {
			return nil, ErrPath
		}
		out = append(out, re)
	}
	return out, nil
}

func matchesGlobs(globs []*regexp.Regexp, name string) bool {
	return slices.ContainsFunc(globs, func(re *regexp.Regexp) bool { return re.MatchString(name) })
}

func (s *Source) walk(ctx context.Context, exclude []*regexp.Regexp, ignoreAccess bool, truncated *bool, onFile func(string) error) error {
	s.life.RLock()
	defer s.life.RUnlock()
	if s.root == nil {
		return os.ErrClosed
	}
	skip := func(d fs.DirEntry) error {
		if d != nil && d.IsDir() {
			return fs.SkipDir
		}
		return nil
	}
	ignorable := func(err error) bool {
		return errors.Is(err, os.ErrNotExist) || (ignoreAccess && errors.Is(err, os.ErrPermission))
	}
	visited := 0
	err := fs.WalkDir(s.root.FS(), ".", func(name string, d fs.DirEntry, wErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if name == "." {
			return wErr
		}
		if !validPath(name) || excludedWatchPath(name) || matchesGlobs(exclude, name) {
			return skip(d)
		}
		if wErr != nil {
			if ignorable(wErr) {
				return nil
			}
			return wErr
		}
		ok, err := s.checkDirEntry(d)
		if err != nil {
			if ignorable(err) {
				return nil
			}
			return err
		}
		if !ok {
			return skip(d)
		}
		if visited >= maxSearchVisited || strings.Count(name, "/") > 64 {
			*truncated = true
			return skip(d)
		}
		visited++
		if d.IsDir() {
			return nil
		}
		return onFile(name)
	})
	if err != nil && !errors.Is(err, errStopWalk) {
		return err
	}
	return ctx.Err()
}

func (s *Source) Search(ctx context.Context, in Search) (SearchResult, error) {
	res := SearchResult{Results: []SearchFile{}}
	if len(in.Query) == 0 || len(in.Query) > 256 || len(in.Include)+len(in.Exclude) > 16 {
		return res, ErrPath
	}
	include, err := compileGlobs(in.Include)
	var exclude []*regexp.Regexp
	if err == nil {
		exclude, err = compileGlobs(in.Exclude)
	}
	if err != nil {
		return res, err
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
	var scanned, matches int
	err = s.walk(ctx, exclude, false, &res.Truncated, func(name string) error {
		if len(include) > 0 && !matchesGlobs(include, name) {
			return nil
		}
		if scanned >= maxSearchScannedBytes || matches >= limit {
			res.Truncated = true
			return errStopWalk
		}
		content, _, err := s.readBytes(name)
		if errors.Is(err, ErrTooLarge) {
			res.Truncated = true
			return nil
		}
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EISDIR) || errors.Is(err, ErrPath) {
			return nil
		}
		if err != nil {
			return err
		}
		scanned += len(content)
		if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
			return nil
		}
		var found []SearchMatch
		row := 0
		for line := range bytes.SplitSeq(content, []byte{'\n'}) {
			row++
			if len(line) > maxSearchLineBytes {
				res.Truncated = true
				continue
			}
			var lineText string
			for _, sp := range matcher.FindAllIndex(line, -1) {
				if sp[0] == sp[1] {
					continue
				}
				if lineText == "" {
					lineText = string(line)
				}
				found = append(found, SearchMatch{Line: row, Character: utf8.RuneCount(line[:sp[0]]) + 1, Length: utf8.RuneCount(line[sp[0]:sp[1]]), LineText: lineText})
				if len(found)+matches >= limit {
					res.Truncated = true
					break
				}
			}
			if len(found)+matches >= limit {
				break
			}
		}
		if len(found) == 0 {
			return nil
		}
		res.Results = append(res.Results, SearchFile{Path: name, Matches: found})
		if matches += len(found); matches >= limit {
			res.Truncated = true
			return errStopWalk
		}
		return nil
	})
	return res, err
}

func (s *Source) Files(ctx context.Context) (FilesResult, error) {
	res := FilesResult{Files: []string{}}
	err := s.walk(ctx, nil, true, &res.Truncated, func(name string) error {
		if len(res.Files) >= maxListedFiles {
			res.Truncated = true
			return errStopWalk
		}
		res.Files = append(res.Files, name)
		return nil
	})
	return res, err
}
