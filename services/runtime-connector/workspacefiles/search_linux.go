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

func globMatches(pattern, name string) bool {
	if !strings.Contains(pattern, "/") {
		matched, _ := path.Match(pattern, path.Base(name))
		return matched
	}
	patterns, names := strings.Split(pattern, "/"), strings.Split(name, "/")
	dp := make([]bool, len(names)+1)
	dp[0] = true
	for _, seg := range patterns {
		if seg == "**" {
			for j := 1; j <= len(names); j++ {
				dp[j] = dp[j] || dp[j-1]
			}
			continue
		}
		for j := len(names); j >= 1; j-- {
			matched, _ := path.Match(seg, names[j-1])
			dp[j] = dp[j-1] && matched
		}
		dp[0] = false
	}
	return dp[len(names)]
}

func matchesAny(patterns []string, name string) bool {
	for _, pattern := range patterns {
		if globMatches(pattern, name) {
			return true
		}
	}
	return false
}

func wordRune(value rune) bool {
	return unicode.IsLetter(value) || unicode.IsDigit(value) || value == '_'
}

func wholeWordBytes(line []byte, start, end int) bool {
	previous, _ := utf8.DecodeLastRune(line[:start])
	next, _ := utf8.DecodeRune(line[end:])
	return (start == 0 || !wordRune(previous)) && (end == len(line) || !wordRune(next))
}

func scanSearchContent(content []byte, matcher *regexp.Regexp, wholeWord bool, maxMatches int) ([]SearchMatch, bool) {
	if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
		return nil, false
	}
	var found []SearchMatch
	truncated := false
	for row, rest := 0, content; ; row++ {
		nl := bytes.IndexByte(rest, '\n')
		line := rest
		if nl >= 0 {
			line, rest = rest[:nl], rest[nl+1:]
		}
		if len(line) > maxSearchLineBytes {
			truncated = true
		} else if len(line) > 0 {
			var lineText string
			for _, span := range matcher.FindAllIndex(line, -1) {
				if span[0] == span[1] || (wholeWord && !wholeWordBytes(line, span[0], span[1])) {
					continue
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
		if nl < 0 {
			break
		}
	}
	return found, truncated
}

func (source *Source) Search(ctx context.Context, input Search) (SearchResult, error) {
	result := SearchResult{Results: make([]SearchFile, 0)}
	if len(input.Query) == 0 || len(input.Query) > 256 || len(input.Include)+len(input.Exclude) > 16 {
		return result, ErrPath
	}
	for _, list := range [][]string{input.Include, input.Exclude} {
		for _, pattern := range list {
			if len(pattern) > 256 || strings.ContainsRune(pattern, 0) {
				return result, ErrPath
			}
			if _, err := path.Match(pattern, ""); err != nil {
				return result, ErrPath
			}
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

	var visited, scanned, matches int
	stopped := false

	var visit func(string, int) error
	visit = func(directory string, depth int) error {
		if stopped {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if visited >= maxSearchVisited || depth > 64 {
			result.Truncated = true
			return nil
		}
		entries, err := source.List(directory)
		if err != nil {
			return err
		}
		slices.SortFunc(entries, func(a, b Metadata) int { return cmp.Compare(a.Name, b.Name) })
		for _, entry := range entries {
			if stopped {
				return nil
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if visited >= maxSearchVisited {
				result.Truncated = true
				return nil
			}
			visited++
			name := path.Join(directory, entry.Name)
			if excludedWatchPath(name) || matchesAny(input.Exclude, name) {
				continue
			}
			if entry.Kind == "directory" {
				if err := visit(name, depth+1); err != nil && !errors.Is(err, unix.ENOENT) {
					return err
				}
				continue
			}
			if len(input.Include) > 0 && !matchesAny(input.Include, name) {
				continue
			}
			if scanned >= maxSearchScannedBytes || matches >= limit {
				result.Truncated, stopped = true, true
				return nil
			}
			content, err := source.readFileBytes(name)
			if errors.Is(err, ErrTooLarge) {
				result.Truncated = true
				continue
			}
			if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.EISDIR) || errors.Is(err, ErrPath) {
				continue
			}
			if err != nil {
				return err
			}
			scanned += len(content)
			found, truncated := scanSearchContent(content, matcher, input.WholeWord, limit-matches)
			if truncated {
				result.Truncated = true
			}
			if len(found) == 0 {
				continue
			}
			result.Results = append(result.Results, SearchFile{Path: name, Matches: found})
			matches += len(found)
			if matches >= limit {
				result.Truncated, stopped = true, true
				return nil
			}
		}
		return nil
	}

	if err := visit("", 0); err != nil {
		return result, err
	}
	return result, ctx.Err()
}

func (source *Source) Files(ctx context.Context) (FilesResult, error) {
	result := FilesResult{Files: make([]string, 0)}
	var visited int
	var visit func(string, int) error
	visit = func(directory string, depth int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if visited >= maxSearchVisited || len(result.Files) >= maxListedFiles || depth > 64 {
			result.Truncated = true
			return nil
		}
		entries, err := source.List(directory)
		if err != nil {
			return err
		}
		slices.SortFunc(entries, func(a, b Metadata) int { return cmp.Compare(a.Name, b.Name) })
		for _, entry := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			if visited >= maxSearchVisited || len(result.Files) >= maxListedFiles {
				result.Truncated = true
				return nil
			}
			visited++
			if strings.HasPrefix(entry.Name, ".kabiro-save-") {
				continue
			}
			name := path.Join(directory, entry.Name)
			if excludedWatchPath(name) {
				continue
			}
			if entry.Kind == "directory" {
				if err := visit(name, depth+1); err != nil && !errors.Is(err, unix.ENOENT) && !errors.Is(err, unix.EACCES) {
					return err
				}
				continue
			}
			result.Files = append(result.Files, name)
		}
		return nil
	}
	if err := visit("", 0); err != nil {
		return result, err
	}
	return result, ctx.Err()
}
