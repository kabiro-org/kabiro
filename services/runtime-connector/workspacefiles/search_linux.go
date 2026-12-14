package workspacefiles

import (
	"bytes"
	"context"
	"errors"
	"path"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const (
	maxSearchVisited      = 10_000
	maxSearchScannedBytes = 32 << 20
	maxSearchLineBytes    = 8192
	maxSearchWorkers      = 8
	searchBatchSize       = 64
)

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

type searchOutcome struct {
	bytes     int
	matches   []SearchMatch
	truncated bool
	tooLarge  bool
	skipped   bool
	err       error
}

func globMatches(pattern, name string) bool {
	if !strings.Contains(pattern, "/") {
		matched, _ := path.Match(pattern, path.Base(name))
		return matched
	}
	patterns, names := strings.Split(pattern, "/"), strings.Split(name, "/")
	memo := make(map[[2]int]bool)
	var match func(int, int) bool
	match = func(p, n int) bool {
		key := [2]int{p, n}
		if cached, ok := memo[key]; ok {
			return cached
		}
		var result bool
		switch {
		case p == len(patterns):
			result = n == len(names)
		case patterns[p] == "**":
			result = match(p+1, n) || (n < len(names) && match(p, n+1))
		case n < len(names):
			matched, _ := path.Match(patterns[p], names[n])
			result = matched && match(p+1, n+1)
		}
		memo[key] = result
		return result
	}
	return match(0, 0)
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

func hasOverlongLine(content []byte) bool {
	rest := content
	for {
		nl := bytes.IndexByte(rest, '\n')
		if nl < 0 {
			return len(rest) > maxSearchLineBytes
		}
		if nl > maxSearchLineBytes {
			return true
		}
		rest = rest[nl+1:]
	}
}

func scanSearchContent(content, needle []byte, needleRunes int, matcher *regexp.Regexp, wholeWord bool, maxMatches int) ([]SearchMatch, bool) {
	if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 {
		return nil, false
	}
	if matcher == nil && len(content) <= maxSearchLineBytes && !bytes.Contains(content, needle) {
		return nil, false
	}
	if !utf8.Valid(content) {
		return nil, false
	}
	if matcher == nil && !bytes.Contains(content, needle) {
		return nil, hasOverlongLine(content)
	}
	var found []SearchMatch
	truncated := false
	rest := content
	for row := 0; ; row++ {
		nl := bytes.IndexByte(rest, '\n')
		var line []byte
		if nl >= 0 {
			line = rest[:nl]
			rest = rest[nl+1:]
		} else {
			line = rest
		}
		if len(line) > maxSearchLineBytes {
			truncated = true
		} else if len(line) > 0 {
			var lineText string
			recordMatch := func(start, end, length int) bool {
				if wholeWord && !wholeWordBytes(line, start, end) {
					return false
				}
				if lineText == "" {
					lineText = string(line)
				}
				found = append(found, SearchMatch{
					Line: row + 1, Character: utf8.RuneCount(line[:start]) + 1,
					Length: length, LineText: lineText,
				})
				return len(found) >= maxMatches
			}
			if matcher == nil {
				for pos := 0; pos <= len(line)-len(needle); {
					idx := bytes.Index(line[pos:], needle)
					if idx < 0 {
						break
					}
					start, end := pos+idx, pos+idx+len(needle)
					pos = end
					if recordMatch(start, end, needleRunes) {
						return found, true
					}
				}
			} else {
				for _, span := range matcher.FindAllIndex(line, -1) {
					if span[0] != span[1] && recordMatch(span[0], span[1], utf8.RuneCount(line[span[0]:span[1]])) {
						return found, true
					}
				}
			}
		}
		if nl < 0 {
			break
		}
	}
	return found, truncated
}

func (source *Source) scanSearchFile(ctx context.Context, name string, needle []byte, needleRunes int, matcher *regexp.Regexp, wholeWord bool, maxMatches int) searchOutcome {
	if err := ctx.Err(); err != nil {
		return searchOutcome{err: err}
	}
	content, err := source.readRaw(name)
	if errors.Is(err, ErrTooLarge) {
		return searchOutcome{tooLarge: true}
	}
	if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || errors.Is(err, ErrPath) {
		return searchOutcome{skipped: true}
	}
	if err != nil {
		return searchOutcome{err: err}
	}
	matches, truncated := scanSearchContent(content, needle, needleRunes, matcher, wholeWord, maxMatches)
	return searchOutcome{bytes: len(content), matches: matches, truncated: truncated}
}

func (source *Source) Search(ctx context.Context, input Search) (SearchResult, error) {
	result := SearchResult{Results: make([]SearchFile, 0)}
	if len(input.Query) == 0 || len(input.Query) > 256 || len(input.Include)+len(input.Exclude) > 16 {
		return result, ErrPath
	}
	for _, pattern := range append(append([]string{}, input.Include...), input.Exclude...) {
		if len(pattern) > 256 || strings.ContainsRune(pattern, 0) {
			return result, ErrPath
		}
		if _, err := path.Match(pattern, ""); err != nil {
			return result, ErrPath
		}
	}
	var (
		needle      []byte
		needleRunes int
		matcher     *regexp.Regexp
	)
	if !input.Regex && input.MatchCase {
		needle = []byte(input.Query)
		needleRunes = utf8.RuneCount(needle)
	} else {
		query := input.Query
		if !input.Regex {
			query = regexp.QuoteMeta(query)
		}
		if !input.MatchCase {
			query = "(?i)" + query
		}
		var err error
		matcher, err = regexp.Compile(query)
		if err != nil {
			return result, ErrPath
		}
	}
	limit := input.MaxResults
	if limit <= 0 || limit > 500 {
		limit = 500
	}
	var (
		visited    int
		candidates []string
	)
	var visit func(string, int) error
	visit = func(directory string, depth int) error {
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
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
		for _, entry := range entries {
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
			if entry.Size > MaxFileBytes {
				result.Truncated = true
				continue
			}
			candidates = append(candidates, name)
		}
		return nil
	}
	if err := visit("", 0); err != nil {
		return result, err
	}
	sort.Strings(candidates)
	workers := min(maxSearchWorkers, max(runtime.GOMAXPROCS(0), 1))
	var scanned, matches int
	for start := 0; start < len(candidates); start += searchBatchSize {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if scanned >= maxSearchScannedBytes || matches >= limit {
			result.Truncated = true
			break
		}
		batch := candidates[start:min(len(candidates), start+searchBatchSize)]
		outcomes := make([]searchOutcome, len(batch))
		remainingLimit := limit - matches
		if len(batch) == 1 || workers == 1 {
			for i, name := range batch {
				outcomes[i] = source.scanSearchFile(ctx, name, needle, needleRunes, matcher, input.WholeWord, remainingLimit)
			}
		} else {
			var next atomic.Int64
			var wg sync.WaitGroup
			poolSize := min(workers, len(batch))
			wg.Add(poolSize)
			for range poolSize {
				go func() {
					defer wg.Done()
					for {
						idx := int(next.Add(1) - 1)
						if idx >= len(batch) {
							return
						}
						outcomes[idx] = source.scanSearchFile(ctx, batch[idx], needle, needleRunes, matcher, input.WholeWord, remainingLimit)
					}
				}()
			}
			wg.Wait()
		}
		for i, outcome := range outcomes {
			if outcome.err != nil {
				return result, outcome.err
			}
			if outcome.skipped {
				continue
			}
			if outcome.tooLarge {
				result.Truncated = true
				continue
			}
			if scanned >= maxSearchScannedBytes || matches >= limit {
				result.Truncated = true
				return result, nil
			}
			scanned += outcome.bytes
			if outcome.truncated {
				result.Truncated = true
			}
			if len(outcome.matches) == 0 {
				continue
			}
			remaining := limit - matches
			found := outcome.matches
			if len(found) >= remaining {
				found = found[:remaining]
				result.Truncated = true
			}
			result.Results = append(result.Results, SearchFile{Path: batch[i], Matches: found})
			matches += len(found)
			if matches >= limit {
				return result, nil
			}
		}
	}
	return result, nil
}
