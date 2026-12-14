package browser

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"

	"kabiro.dev/services/runtime-connector/internal/protocol"
)

var CommitPattern = regexp.MustCompile(`^[a-f0-9]{40}$`)

type InspectionContext struct {
	SessionID           string `json:"sessionId"`
	TurnID              string `json:"turnId"`
	AttemptID           string `json:"runtimeAttemptId"`
	Generation          uint64 `json:"generation"`
	App                 string `json:"app"`
	HeadCommit          string `json:"headCommit"`
	WorkingTreeModified bool   `json:"workingTreeModified"`
	ObservedAt          string `json:"observedAt"`
	RecordingTimeMS     *int64 `json:"recordingTimeMs,omitempty"`
	Page                string `json:"page,omitempty"`
}

// Read only upstream's structured page identity, never a URL quoted in App text.
func browserObservedPage(raw json.RawMessage, app string, pageID int) string {
	var result struct {
		Structured struct {
			Snapshot struct {
				Role string `json:"role"`
				URL  string `json:"url"`
			} `json:"snapshot"`
			Pages []struct {
				ID       int    `json:"id"`
				URL      string `json:"url"`
				Selected bool   `json:"selected"`
			} `json:"pages"`
			NavigatedToURL string `json:"navigatedToUrl"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &result) != nil {
		return ""
	}
	address := result.Structured.NavigatedToURL
	for _, page := range result.Structured.Pages {
		if page.ID == pageID && page.Selected {
			address = page.URL
		}
	}
	if result.Structured.Snapshot.Role == "RootWebArea" {
		address = result.Structured.Snapshot.URL
	}
	parsed, err := url.Parse(address)
	if err != nil || parsed.Scheme != "http" || parsed.Host != app+".kabiro.invalid" || parsed.User != nil {
		return ""
	}
	path := parsed.EscapedPath()
	if path == "" {
		path = "/"
	}
	if len(path) > 2048 {
		return ""
	}
	return path
}

// DecodeInspectionRequest decodes the private Parent operation carrying only the declared App.
func DecodeInspectionRequest(message protocol.Message, assignment protocol.Assignment) (RuntimeRequest, string, error) {
	if message.Type != "operation-request" || message.Action != "browser-inspection" ||
		assignment.RuntimeAttemptID == "" || assignment.Generation == 0 {
		return RuntimeRequest{}, "", errors.New("browser inspection requires its exact Parent operation")
	}
	scope, err := decodeBrowserRuntimeRequest(message, assignment)
	if err != nil {
		return scope, "", err
	}
	arguments, err := protocol.DecodeStrictJSON[struct {
		App string `json:"app"`
	}](bytes.NewReader(scope.Call.Arguments))
	if scope.Call.Name != "browser-inspection" || err != nil || !protocol.ChannelPattern.MatchString(arguments.App) {
		return scope, "", errors.New("browser inspection requires only its declared App")
	}
	for _, ch := range assignment.Channels {
		if ch.Kind == "app" && ch.Name == arguments.App {
			return scope, arguments.App, nil
		}
	}
	return scope, "", errors.New("browser App is not declared in this Workspace")
}
