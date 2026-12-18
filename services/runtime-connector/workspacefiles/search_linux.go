package workspacefiles

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode"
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

func matchSegments(pats, segs []string) bool {
	dp := make([]bool, len(segs)+1)
	dp[0] = true
	for _, pat := range pats {
		next := make([]bool, len(segs)+1)
		if pat == "**" {
			matched := false
			for j := 0; j <= len(segs); j++ {
				matched = matched || dp[j]
				next[j] = matched
			}
		} else {
			for j := 0; j < len(segs); j++ {
				if dp[j] {
					if ok, _ := path.Match(pat, segs[j]); ok {
						next[j+1] = true
					}
				}
			}
		}
		dp = next
	}
	return dp[len(segs)]
}

func matchesAny(patterns []string, name string) bool {
	for _, pat := range patterns {
		if !strings.Contains(pat, "/") {
			if ok, _ := path.Match(pat, path.Base(name)); ok {
				return true
			}
		} else if matchSegments(strings.Split(pat, "/"), strings.Split(name, "/")) {
			return true
		}
	}
	return false
}

func wordRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' }

func scanSearchContent(content []byte, matcher *regexp.Regexp, wholeWord bool, maxMatches int) ([]SearchMatch, bool) {
	if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
		return nil, false
	}
	var found []SearchMatch
	truncated := false
	row := -1
	for line := range bytes.SplitSeq(content, []byte{'\n'}) {
		row++
		if len(line) > maxSearchLineBytes {
			truncated = true
			continue
		}
		var lineText string
		for _, span := range matcher.FindAllIndex(line, -1) {
			if span[0] == span[1] {
				continue
			}
			if wholeWord {
				prev, _ := utf8.DecodeLastRune(line[:span[0]])
				next, _ := utf8.DecodeRune(line[span[1]:])
				if (span[0] > 0 && wordRune(prev)) || (span[1] < len(line) && wordRune(next)) {
					continue
				}
			}
			if lineText == "" {
				lineText = string(line)
			}
			found = append(found, SearchMatch{
				Line: row + 1, Character: utf8.RuneCount(line[:span[0]]) + 1,
				Length: utf8.RuneCount(line[span[0]:span[1]]), LineText: lineText,
			})
			if len(found) >= maxMatches {
				return found, true
			}
		}
	}
	return found, truncated
}

var errStopWalk = errors.New("stop walk")

func (source *Source) walk(ctx context.Context, exclude []string, ignoreAccess bool, truncated *bool, onFile func(string) error) error {
	visited := 0
	var visit func(string, int) error
	visit = func(dir string, depth int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if visited >= maxSearchVisited || depth > 64 {
			*truncated = true
			return nil
		}
		entries, err := source.List(dir)
		if err != nil {
			return err
		}
		slices.SortFunc(entries, func(a, b Metadata) int { return cmp.Compare(a.Name, b.Name) })
		for _, entry := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			if visited >= maxSearchVisited {
				*truncated = true
				return nil
			}
			visited++
			name := path.Join(dir, entry.Name)
			if excludedWatchPath(name) || matchesAny(exclude, name) {
				continue
			}
			if entry.Kind == "directory" {
				if err := visit(name, depth+1); err != nil {
					if errors.Is(err, unix.ENOENT) || (ignoreAccess && errors.Is(err, unix.EACCES)) {
						continue
					}
					return err
				}
				continue
			}
			if err := onFile(name); err != nil {
				return err
			}
		}
		return nil
	}
	if err := visit("", 0); err != nil && !errors.Is(err, errStopWalk) {
		return err
	}
	return ctx.Err()
}

func (source *Source) Search(ctx context.Context, input Search) (SearchResult, error) {
	result := SearchResult{Results: make([]SearchFile, 0)}
	if len(input.Query) == 0 || len(input.Query) > 256 || len(input.Include)+len(input.Exclude) > 16 {
		return result, ErrPath
	}
	for _, pat := range append(slices.Clone(input.Include), input.Exclude...) {
		if len(pat) > 256 || strings.ContainsRune(pat, 0) {
			return result, ErrPath
		}
		if _, err := path.Match(pat, ""); err != nil {
			return result, ErrPath
		}
	}
	query := input.Query
	if !input.Regex {
		query = regexp.QuoteMeta(query)
	}
	if !input.MatchCase {
		query = "(?i)" + query
	}
	matcher, err := regexp.Compile(query)
	if err != nil {
		return result, ErrPath
	}
	limit := input.MaxResults
	if limit <= 0 || limit > 500 {
		limit = 500
	}
	var scanned, matches int
	err = source.walk(ctx, input.Exclude, false, &result.Truncated, func(name string) error {
		if len(input.Include) > 0 && !matchesAny(input.Include, name) {
			return nil
		}
		if scanned >= maxSearchScannedBytes || matches >= limit {
			result.Truncated = true
			return errStopWalk
		}
		content, err := source.readFileBytes(name)
		if errors.Is(err, ErrTooLarge) {
			result.Truncated = true
			return nil
		}
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.EISDIR) || errors.Is(err, ErrPath) {
			return nil
		}
		if err != nil {
			return err
		}
		scanned += len(content)
		found, trunc := scanSearchContent(content, matcher, input.WholeWord, limit-matches)
		if trunc {
			result.Truncated = true
		}
		if len(found) == 0 {
			return nil
		}
		result.Results = append(result.Results, SearchFile{Path: name, Matches: found})
		matches += len(found)
		if matches >= limit {
			result.Truncated = true
			return errStopWalk
		}
		return nil
	})
	return result, err
}

func (source *Source) Files(ctx context.Context) (FilesResult, error) {
	result := FilesResult{Files: make([]string, 0)}
	err := source.walk(ctx, nil, true, &result.Truncated, func(name string) error {
		if len(result.Files) >= maxListedFiles {
			result.Truncated = true
			return errStopWalk
		}
		result.Files = append(result.Files, name)
		return nil
	})
	return result, err
}
