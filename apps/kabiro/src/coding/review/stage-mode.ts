import type { VisualReview } from "#domain/conversation/visual-review";

export type ReviewStagePresentation =
  | "live-vnc"
  | "video"
  | "terminal"
  | "live-progress"
  | "preview"
  | "collapsed";

export function resolveReviewStagePresentation(input: {
  recording: VisualReview["recording"] | undefined;
  scenarios: VisualReview["scenarios"];
  hasLivePreview: boolean;
}): ReviewStagePresentation {
  const { recording, scenarios, hasLivePreview } = input;
  if (recording?.state === "recording" && recording.liveVncSessionId) {
    return "live-vnc";
  }
  if (recording?.state === "complete") {
    return recording.format === "terminal" ? "terminal" : "video";
  }
  if (
    recording?.state === "intended" ||
    recording?.state === "recording" ||
    scenarios.some((scenario) => scenario.status === null)
  ) {
    return "live-progress";
  }
  if (!recording && hasLivePreview) {
    return "preview";
  }
  return "collapsed";
}

export function defaultReviewStageTab(
  presentation: ReviewStagePresentation,
  hasLivePreview: boolean,
): "recording" | "preview" {
  if (presentation === "preview" && hasLivePreview) return "preview";
  return "recording";
}
