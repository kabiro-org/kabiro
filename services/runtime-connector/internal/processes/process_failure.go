package processes

import (
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

// Keep only an ephemeral tail, not an unbounded process transcript.
type processOutputTail struct {
	data      []byte
	truncated bool
}

func (output *processOutputTail) String() string {
	text := string(output.data)
	if output.truncated {
		// Never publish a partial leading line, which could split a secret.
		if index := strings.IndexByte(text, '\n'); index >= 0 {
			return text[index+1:]
		}
		return ""
	}
	return text
}

var diagnosticCredentials = regexp.MustCompile(`(?i)(https?://)[^\s/@]+@`)
var diagnosticAuthorization = regexp.MustCompile(`(?i)(authorization["']?\s*:\s*["']?(?:bearer|basic)\s+)[^\s"']+`)
var diagnosticToken = regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{16,})\b`)
var diagnosticAssignment = regexp.MustCompile(`(?i)\b[A-Z_]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[A-Z_]*=(?:"[^"]*"|'[^']*'|[^\s;]+)`)
var diagnosticTerminalEscape = regexp.MustCompile(`(?:\x1b\[|\x{009b})[0-?]*[ -/]*[@-~]`)
var diagnosticHTTPFailure = regexp.MustCompile(`(?i)\bHTTP[ /][45][0-9]{2}\b`)
var diagnosticJSONCredential = regexp.MustCompile(`(?i)("[^"\\]*(?:token|password|secret|credential|api[_-]?key|cookie|authorization)[^"\\]*"\s*:\s*")((?:\\.|[^"\\])*)(")`)

func failureDiagnosticLines(text string) []string {
	var failures []string
	text = diagnosticTerminalEscape.ReplaceAllString(text, "")
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r", "\n"), "\n") {
		lower := strings.ToLower(line)
		if strings.Contains(lower, "error") || strings.Contains(lower, "failed") ||
			strings.Contains(lower, "failure") || strings.Contains(lower, "curl: (") ||
			diagnosticHTTPFailure.MatchString(line) ||
			strings.Contains(lower, "not found") || strings.Contains(lower, "denied") ||
			strings.Contains(lower, "not permitted") {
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
	var values []string
	for _, value := range assignment.RuntimeEnvironment {
		values = append(values, value)
	}
	for _, process := range assignment.Processes {
		for _, value := range process.Env {
			values = append(values, value)
		}
	}
	for _, value := range slices.Clone(values) {
		if strings.ContainsAny(value, "\r\n") {
			values = append(values, strings.FieldsFunc(value, func(r rune) bool {
				return r == '\r' || r == '\n'
			})...)
		}
	}
	slices.SortFunc(values, func(a, b string) int { return len(b) - len(a) })
	for _, value := range values {
		if value == "" {
			continue
		}
		encoded, _ := json.Marshal(value)
		jsonValue := string(encoded[1 : len(encoded)-1])
		for _, form := range []string{value, url.QueryEscape(value), url.PathEscape(value), jsonValue} {
			text = strings.ReplaceAll(text, form, "[REDACTED]")
		}
	}
	text = diagnosticCredentials.ReplaceAllString(text, "${1}[REDACTED]@")
	text = diagnosticAuthorization.ReplaceAllString(text, "${1}[REDACTED]")
	text = diagnosticToken.ReplaceAllString(text, "[REDACTED]")
	text = diagnosticJSONCredential.ReplaceAllString(text, "${1}[REDACTED]${3}")
	text = diagnosticAssignment.ReplaceAllStringFunc(text, func(value string) string {
		return strings.SplitN(value, "=", 2)[0] + "=[REDACTED]"
	})
	return text
}

func compactRuntimeDiagnostic(text string) string {
	text = strings.Map(func(value rune) rune {
		if unicode.IsControl(value) {
			return ' '
		}
		return value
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
