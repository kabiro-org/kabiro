package processes

import (
	"encoding/json"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// completeTailLines drops a potentially truncated leading line from a rolling
// tail so partial credentials at the cut point are never published.
func completeTailLines(data []byte) string {
	text := string(data)
	if len(data) < processRecentLimitBytes {
		return text
	}
	if _, after, ok := strings.Cut(text, "\n"); ok {
		return after
	}
	return ""
}

var (
	diagnosticCredentials    = regexp.MustCompile(`(?i)(https?://)[^\s/@]+@`)
	diagnosticAuthorization  = regexp.MustCompile(`(?i)(authorization["']?\s*:\s*["']?(?:bearer|basic)\s+)[^\s"']+`)
	diagnosticToken          = regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{16,})\b`)
	diagnosticAssignment     = regexp.MustCompile(`(?i)\b[A-Z_]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[A-Z_]*=(?:"[^"]*"|'[^']*'|[^\s;]+)`)
	diagnosticTerminalEscape = regexp.MustCompile(`(?:\x1b\[|\x{009b})[0-?]*[ -/]*[@-~]`)
	diagnosticHTTPFailure    = regexp.MustCompile(`(?i)\bHTTP[ /][45][0-9]{2}\b`)
	diagnosticJSONCredential = regexp.MustCompile(`(?i)("[^"\\]*(?:token|password|secret|credential|api[_-]?key|cookie|authorization)[^"\\]*"\s*:\s*")((?:\\.|[^"\\])*)(")`)
	diagnosticFailureTokens  = []string{"error", "failed", "failure", "curl: (", "not found", "denied", "not permitted"}
)

func failureDiagnosticLines(text string) []string {
	var failures []string
	text = diagnosticTerminalEscape.ReplaceAllString(text, "")
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r", "\n"), "\n") {
		lower := strings.ToLower(line)
		if diagnosticHTTPFailure.MatchString(line) ||
			slices.ContainsFunc(diagnosticFailureTokens, func(tok string) bool { return strings.Contains(lower, tok) }) {
			failures = append(failures, line)
		}
	}
	return failures
}

func ProcessFailureDiagnostic(output string, assignment protocol.Assignment) string {
	lines := failureDiagnosticLines(output)
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	slices.Reverse(lines)
	return RedactRuntimeDiagnostic(strings.Join(lines, " "), assignment)
}

func RedactRuntimeDiagnostic(text string, assignment protocol.Assignment) string {
	return compactRuntimeDiagnostic(maskRuntimeDiagnostic(text, assignment))
}

func maskRuntimeDiagnostic(text string, assignment protocol.Assignment) string {
	text = diagnosticTerminalEscape.ReplaceAllString(text, "")
	values := slices.Collect(maps.Values(assignment.RuntimeEnvironment))
	for _, process := range assignment.Processes {
		values = slices.AppendSeq(values, maps.Values(process.Env))
	}
	for _, value := range slices.Clone(values) {
		if strings.ContainsAny(value, "\r\n") {
			values = append(values, strings.FieldsFunc(value, func(r rune) bool { return r == '\r' || r == '\n' })...)
		}
	}
	slices.SortFunc(values, func(a, b string) int { return len(b) - len(a) })
	for _, value := range values {
		if len(value) < 6 {
			continue
		}
		encoded, _ := json.Marshal(value)
		for _, form := range []string{value, url.QueryEscape(value), url.PathEscape(value), string(encoded[1 : len(encoded)-1])} {
			text = strings.ReplaceAll(text, form, "[REDACTED]")
		}
	}
	text = diagnosticCredentials.ReplaceAllString(text, "${1}[REDACTED]@")
	text = diagnosticAuthorization.ReplaceAllString(text, "${1}[REDACTED]")
	text = diagnosticToken.ReplaceAllString(text, "[REDACTED]")
	text = diagnosticJSONCredential.ReplaceAllString(text, "${1}[REDACTED]${3}")
	return diagnosticAssignment.ReplaceAllStringFunc(text, func(value string) string {
		name, _, _ := strings.Cut(value, "=")
		return name + "=[REDACTED]"
	})
}

func compactRuntimeDiagnostic(text string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text)
	text = strings.Join(strings.Fields(text), " ")
	if len(text) > 1024 {
		text = text[:1021]
		for !utf8.ValidString(text) {
			text = text[:len(text)-1]
		}
		text += "..."
	}
	return text
}
