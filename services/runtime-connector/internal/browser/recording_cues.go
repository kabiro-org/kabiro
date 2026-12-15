package browser

import (
	"encoding/json"
	"math"
	"sort"
	"strings"
)

const (
	recordingDesktopWidth  = 1280
	recordingDesktopHeight = 720
	recordingMaxCues       = 256
	recordingMaxDiffCues   = 192
	recordingMaxLabelMap   = 512
	recordingDiffStride    = 4
	recordingDiffThreshold = 18
	recordingMinDiffRatio  = 0.0008
	recordingDiffMergeMS   = 180
)

type RecordingRegion struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type RecordingCue struct {
	TimeMS       int64            `json:"tMs"`
	Kind         string           `json:"kind"`
	Region       *RecordingRegion `json:"region,omitempty"`
	Label        string           `json:"label,omitempty"`
	ChangedRatio float64          `json:"changedRatio,omitempty"`
}

var cueLabelRoles = map[string]struct{}{
	"button": {}, "link": {}, "textbox": {}, "searchbox": {}, "combobox": {},
	"checkbox": {}, "radio": {}, "switch": {}, "tab": {}, "menuitem": {},
	"menuitemcheckbox": {}, "menuitemradio": {}, "option": {}, "slider": {},
	"spinbutton": {}, "treeitem": {}, "heading": {},
}

func round4(v float64) float64 {
	return math.Round(v*10000) / 10000
}

func validFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func normalizeDesktopRegion(x, y, w, h float64) *RecordingRegion {
	if !validFinite(x) || !validFinite(y) || !validFinite(w) || !validFinite(h) || w <= 0 || h <= 0 {
		return nil
	}
	// Reject rects that lie completely outside the 1280x720 recorded desktop.
	if x+w <= 0 || x >= recordingDesktopWidth || y+h <= 0 || y >= recordingDesktopHeight {
		return nil
	}
	left := max(0.0, min(float64(recordingDesktopWidth-1), x))
	top := max(0.0, min(float64(recordingDesktopHeight-1), y))
	right := max(left+1, min(float64(recordingDesktopWidth), x+w))
	bottom := max(top+1, min(float64(recordingDesktopHeight), y+h))
	nx := round4(left / recordingDesktopWidth)
	ny := round4(top / recordingDesktopHeight)
	nw := round4((right - left) / recordingDesktopWidth)
	nh := round4((bottom - top) / recordingDesktopHeight)
	if nx+nw > 1 {
		nw = round4(1 - nx)
	}
	if ny+nh > 1 {
		nh = round4(1 - ny)
	}
	if nw <= 0 || nh <= 0 {
		return nil
	}
	return &RecordingRegion{X: nx, Y: ny, Width: nw, Height: nh}
}

func unionRecordingRegions(a, b *RecordingRegion) *RecordingRegion {
	if a == nil {
		return b
	}
	if b == nil {
		return a
	}
	left := min(a.X, b.X)
	top := min(a.Y, b.Y)
	right := min(1.0, max(a.X+a.Width, b.X+b.Width))
	bottom := min(1.0, max(a.Y+a.Height, b.Y+b.Height))
	return &RecordingRegion{
		X:      round4(left),
		Y:      round4(top),
		Width:  round4(max(0.0001, right-left)),
		Height: round4(max(0.0001, bottom-top)),
	}
}

// diffYUV420Frame compares the luminance (Y) planes of two raw yuv420p frames
// on a coarse stride and returns the desktop-normalized changed bounding box
// and changed pixel ratio. Runs in <0.1ms for 1280x720 with zero allocations.
func diffYUV420Frame(prev, curr []byte, width, height int) (*RecordingRegion, float64) {
	planeSize := width * height
	if width < recordingDiffStride || height < recordingDiffStride || len(prev) < planeSize || len(curr) < planeSize {
		return nil, 0
	}
	minX, minY := width, height
	maxX, maxY := -1, -1
	changed, total := 0, 0
	for y := 0; y < height; y += recordingDiffStride {
		row := y * width
		for x := 0; x < width; x += recordingDiffStride {
			total++
			delta := int(curr[row+x]) - int(prev[row+x])
			if delta < 0 {
				delta = -delta
			}
			if delta >= recordingDiffThreshold {
				changed++
				if x < minX {
					minX = x
				}
				if x > maxX {
					maxX = x
				}
				if y < minY {
					minY = y
				}
				if y > maxY {
					maxY = y
				}
			}
		}
	}
	if changed == 0 || total == 0 {
		return nil, 0
	}
	ratio := float64(changed) / float64(total)
	if ratio < recordingMinDiffRatio {
		return nil, 0
	}
	w := float64(min(width, maxX+recordingDiffStride) - minX)
	h := float64(min(height, maxY+recordingDiffStride) - minY)
	region := &RecordingRegion{
		X:      round4(float64(minX) / float64(width)),
		Y:      round4(float64(minY) / float64(height)),
		Width:  round4(w / float64(width)),
		Height: round4(h / float64(height)),
	}
	if region.X+region.Width > 1 {
		region.Width = round4(1 - region.X)
	}
	if region.Y+region.Height > 1 {
		region.Height = round4(1 - region.Y)
	}
	if region.Width <= 0 || region.Height <= 0 {
		return nil, 0
	}
	return region, round4(ratio)
}

func appendDiffCue(cues *[]RecordingCue, mergeWindowMS *int64, posMS int64, region *RecordingRegion, ratio float64) {
	if region == nil {
		return
	}
	window := int64(recordingDiffMergeMS)
	if mergeWindowMS != nil && *mergeWindowMS > window {
		window = *mergeWindowMS
	}
	list := *cues
	if n := len(list); n > 0 && posMS-list[n-1].TimeMS <= window {
		list[n-1].Region = unionRecordingRegions(list[n-1].Region, region)
		if ratio > list[n-1].ChangedRatio {
			list[n-1].ChangedRatio = ratio
		}
		return
	}
	// When full, coalesce adjacent pairs in-place and double the merge window so
	// later scenarios in long recordings still receive proof-pan diff cues.
	if len(list) >= recordingMaxDiffCues {
		thinned := list[:0]
		for i := 0; i < len(list); i += 2 {
			merged := list[i]
			if i+1 < len(list) {
				merged.Region = unionRecordingRegions(merged.Region, list[i+1].Region)
				if list[i+1].ChangedRatio > merged.ChangedRatio {
					merged.ChangedRatio = list[i+1].ChangedRatio
				}
			}
			thinned = append(thinned, merged)
		}
		*cues = thinned
		if mergeWindowMS != nil {
			*mergeWindowMS = window * 2
		}
	}
	*cues = append(*cues, RecordingCue{
		TimeMS:       posMS,
		Kind:         "diff",
		Region:       region,
		ChangedRatio: ratio,
	})
}

func sanitizeCueLabel(raw string) string {
	cleaned := strings.Join(strings.Fields(raw), " ")
	runes := []rune(cleaned)
	if len(runes) > 60 {
		cleaned = strings.TrimSpace(string(runes[:60]))
	}
	return cleaned
}

// extractSnapshotLabels indexes uid -> accessible name from chrome-devtools-mcp
// take_snapshot text output (e.g. `uid=1_12 button "Save"`), reading only the
// first quoted accessible name right after the role — never `value="..."`.
func extractSnapshotLabels(raw json.RawMessage) map[string]string {
	var envelope struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(raw, &envelope) != nil {
		return nil
	}
	labels := make(map[string]string)
	for _, item := range envelope.Content {
		if item.Type != "text" || item.Text == "" {
			continue
		}
		for _, line := range strings.Split(item.Text, "\n") {
			if len(labels) >= recordingMaxLabelMap {
				return labels
			}
			trimmed := strings.TrimSpace(line)
			rest, ok := strings.CutPrefix(trimmed, "uid=")
			if !ok {
				continue
			}
			uid, afterUID, ok := strings.Cut(rest, " ")
			if !ok || !browserUIDPattern.MatchString(uid) {
				continue
			}
			role, afterRole, ok := strings.Cut(strings.TrimLeft(afterUID, " "), " ")
			if !ok {
				continue
			}
			if _, allowed := cueLabelRoles[strings.ToLower(role)]; !allowed {
				continue
			}
			afterRole = strings.TrimLeft(afterRole, " ")
			if !strings.HasPrefix(afterRole, `"`) {
				continue
			}
			endQuote := 1
			for endQuote < len(afterRole) {
				if afterRole[endQuote] == '"' && afterRole[endQuote-1] != '\\' {
					break
				}
				endQuote++
			}
			if endQuote >= len(afterRole) {
				continue
			}
			if label := sanitizeCueLabel(strings.ReplaceAll(afterRole[1:endQuote], `\"`, `"`)); label != "" {
				labels[uid] = label
			}
		}
	}
	return labels
}

func (worker *nativeBrowserWorker) activeRecordingPosMS() *int64 {
	if worker.recordingStarted.IsZero() || !worker.recordingEnded.IsZero() || worker.desktopRecorder == nil {
		return nil
	}
	if pos, ok := worker.desktopRecorder.PositionMS(); ok {
		return &pos
	}
	return nil
}

func (worker *nativeBrowserWorker) appendRecordingCue(cue RecordingCue) {
	if len(worker.recordingCues) >= recordingMaxCues {
		return
	}
	cue.Label = sanitizeCueLabel(cue.Label)
	worker.recordingCues = append(worker.recordingCues, cue)
}

func (worker *nativeBrowserWorker) recordBrowserObservationCues(callName string, dispatch browserToolDispatch, raw json.RawMessage, posMS *int64) {
	if callName == "browser_snapshot" {
		if parsed := extractSnapshotLabels(raw); len(parsed) > 0 {
			worker.snapshotLabels = parsed
		}
		return
	}
	if callName == "browser_open" {
		worker.snapshotLabels = nil
	}
	if posMS == nil {
		return
	}
	switch callName {
	case "browser_open":
		worker.appendRecordingCue(RecordingCue{TimeMS: *posMS, Kind: "navigate", Label: worker.pagePath})
	case "browser_click", "browser_fill":
		kind := "click"
		if callName == "browser_fill" {
			kind = "fill"
		}
		label := ""
		if uid, ok := dispatch.Arguments["uid"].(string); ok {
			label = worker.snapshotLabels[uid]
		}
		worker.appendRecordingCue(RecordingCue{TimeMS: *posMS, Kind: kind, Label: label})
	case "browser_press_key":
		if key, ok := dispatch.Arguments["key"].(string); ok && key != "" {
			worker.appendRecordingCue(RecordingCue{TimeMS: *posMS, Kind: "key", Label: key})
		}
	case "browser_resize":
		if w, okW := dispatch.Arguments["width"].(int); okW {
			if h, okH := dispatch.Arguments["height"].(int); okH {
				if region := normalizeDesktopRegion(0, 80, float64(w), float64(h)); region != nil {
					worker.appendRecordingCue(RecordingCue{TimeMS: *posMS, Kind: "viewport", Region: region})
				}
			}
		}
	}
}

func (worker *nativeBrowserWorker) recordDesktopActionCue(callName string, raw json.RawMessage, posMS int64) {
	switch callName {
	case "desktop_click":
		var a struct {
			X *int `json:"x"`
			Y *int `json:"y"`
		}
		var region *RecordingRegion
		if json.Unmarshal(raw, &a) == nil && a.X != nil && a.Y != nil {
			region = normalizeDesktopRegion(float64(*a.X)-32, float64(*a.Y)-20, 64, 40)
		}
		worker.appendRecordingCue(RecordingCue{TimeMS: posMS, Kind: "click", Region: region})
	case "desktop_type":
		worker.appendRecordingCue(RecordingCue{TimeMS: posMS, Kind: "fill"})
	case "desktop_press_key":
		var a struct {
			Key string `json:"key"`
		}
		if json.Unmarshal(raw, &a) == nil && a.Key != "" {
			worker.appendRecordingCue(RecordingCue{TimeMS: posMS, Kind: "key", Label: a.Key})
		}
	}
}

func mergeRecordingCues(actionCues, diffCues []RecordingCue, durationMs int64) []RecordingCue {
	if len(actionCues) == 0 && len(diffCues) == 0 {
		return nil
	}
	clamp := func(t int64) int64 {
		if t < 0 {
			return 0
		}
		if durationMs > 0 && t > durationMs {
			return durationMs
		}
		return t
	}
	merged := make([]RecordingCue, 0, min(recordingMaxCues, len(actionCues)+len(diffCues)))
	for _, cue := range actionCues {
		if len(merged) >= recordingMaxCues {
			break
		}
		cue.TimeMS = clamp(cue.TimeMS)
		merged = append(merged, cue)
	}
	remaining := recordingMaxCues - len(merged)
	if remaining > 0 && len(diffCues) > 0 {
		step := 1
		if len(diffCues) > remaining {
			step = (len(diffCues) + remaining - 1) / remaining
		}
		for i := 0; i < len(diffCues) && len(merged) < recordingMaxCues; i += step {
			cue := diffCues[i]
			cue.TimeMS = clamp(cue.TimeMS)
			merged = append(merged, cue)
		}
	}
	sort.SliceStable(merged, func(i, j int) bool {
		if merged[i].TimeMS != merged[j].TimeMS {
			return merged[i].TimeMS < merged[j].TimeMS
		}
		if (merged[i].Kind == "diff") != (merged[j].Kind == "diff") {
			return merged[i].Kind != "diff"
		}
		return false
	})
	return merged
}
