package workspacefiles

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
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

type searchDirEntry struct {
	name  string
	isDir bool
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

func scanSearchContent(content, needle []byte, needleRunes int, matcher *regexp.Regexp, wholeWord bool, maxMatches int) ([]SearchMatch, bool) {
	if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 || (matcher == nil && len(content) <= maxSearchLineBytes && !bytes.Contains(content, needle)) || !utf8.Valid(content) {
		return nil, false
	}
	noLiteralMatch := matcher == nil && !bytes.Contains(content, needle)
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
			if noLiteralMatch {
				return nil, true
			}
		} else if !noLiteralMatch && len(line) > 0 {
			var lineText string
			record := func(start, end, length int) bool {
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
					if record(start, end, needleRunes) {
						return found, true
					}
				}
			} else {
				for _, span := range matcher.FindAllIndex(line, -1) {
					if span[0] != span[1] && record(span[0], span[1], utf8.RuneCount(line[span[0]:span[1]])) {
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

func (source *Source) listSearchDir(directory string) ([]searchDirEntry, error) {
	source.life.RLock()
	defer source.life.RUnlock()
	file, stat, err := source.descriptor(directory)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if stat.Mode&unix.S_IFMT != unix.S_IFDIR {
		return nil, unix.ENOTDIR
	}
	entries, err := readDirBounded(file)
	if err != nil {
		return nil, err
	}
	result := make([]searchDirEntry, 0, len(entries))
	for _, entry := range entries {
		entryName := entry.Name()
		if !validEntryName(directory, entryName) {
			continue
		}
		typ := entry.Type()
		switch {
		case typ&fs.ModeSymlink != 0:
		case typ == fs.ModeDir:
			result = append(result, searchDirEntry{name: entryName, isDir: true})
		case typ == 0:
			result = append(result, searchDirEntry{name: entryName})
		default:
			if childStat, statErr := source.statEntryAt(file, entryName); statErr == nil {
				result = append(result, searchDirEntry{name: entryName, isDir: childStat.Mode&unix.S_IFMT == unix.S_IFDIR})
			}
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].name < result[j].name })
	return result, nil
}

func (source *Source) scanSearchFile(ctx context.Context, name string, needle []byte, needleRunes int, matcher *regexp.Regexp, wholeWord bool, maxMatches int) searchOutcome {
	if err := ctx.Err(); err != nil {
		return searchOutcome{err: err}
	}
	content, err := source.readRaw(name)
	if errors.Is(err, ErrTooLarge) {
		return searchOutcome{tooLarge: true}
	}
	if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.EISDIR) || errors.Is(err, ErrPath) {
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
		if matcher, err = regexp.Compile(query); err != nil {
			return result, ErrPath
		}
	}
	limit := input.MaxResults
	if limit <= 0 || limit > 500 {
		limit = 500
	}

	workers := min(maxSearchWorkers, max(runtime.GOMAXPROCS(0), 1))
	batch := make([]string, 0, searchBatchSize)
	var visited, scanned, matches int
	stopped := false

	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		outcomes := make([]searchOutcome, len(batch))
		var next atomic.Int64
		var wg sync.WaitGroup
		n := min(workers, len(batch))
		wg.Add(n)
		for range n {
			go func() {
				defer wg.Done()
				for {
					i := int(next.Add(1) - 1)
					if i >= len(batch) {
						return
					}
					outcomes[i] = source.scanSearchFile(ctx, batch[i], needle, needleRunes, matcher, input.WholeWord, limit)
				}
			}()
		}
		wg.Wait()
		for i, outcome := range outcomes {
			if outcome.err != nil {
				return outcome.err
			}
			if outcome.skipped {
				continue
			}
			if outcome.tooLarge {
				result.Truncated = true
				continue
			}
			if scanned >= maxSearchScannedBytes || matches >= limit {
				result.Truncated, stopped = true, true
				break
			}
			scanned += outcome.bytes
			if outcome.truncated {
				result.Truncated = true
			}
			if len(outcome.matches) == 0 {
				continue
			}
			found := outcome.matches
			if remaining := limit - matches; len(found) >= remaining {
				found, result.Truncated = found[:remaining], true
			}
			result.Results = append(result.Results, SearchFile{Path: batch[i], Matches: found})
			matches += len(found)
			if matches >= limit {
				stopped = true
				break
			}
		}
		batch = batch[:0]
		return nil
	}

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
		entries, err := source.listSearchDir(directory)
		if err != nil {
			return err
		}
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
			name := path.Join(directory, entry.name)
			if excludedWatchPath(name) || matchesAny(input.Exclude, name) {
				continue
			}
			if entry.isDir {
				if err := visit(name, depth+1); err != nil && !errors.Is(err, unix.ENOENT) {
					return err
				}
				continue
			}
			if len(input.Include) > 0 && !matchesAny(input.Include, name) {
				continue
			}
			batch = append(batch, name)
			if len(batch) >= searchBatchSize {
				if err := flush(); err != nil {
					return err
				}
			}
		}
		return nil
	}

	if err := visit("", 0); err != nil {
		return result, err
	}
	if !stopped {
		if err := flush(); err != nil {
			return result, err
		}
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	return result, nil
}
