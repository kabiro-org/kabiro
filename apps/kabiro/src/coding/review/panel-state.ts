import { z } from "zod";
import {
  type CandidateReviewResult,
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
  type ReviewFeedback,
  reviewRegion,
  type VisualReview,
} from "#domain/review";

type Scenario = VisualReview["scenarios"][number];

export function reviewTime(seconds: number, precise = false) {
  const value = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor(value / 60) % 60;
  const time = `${String(minutes).padStart(hours ? 2 : 1, "0")}:${String(value % 60).padStart(2, "0")}`;
  const clock = hours ? `${hours}:${time}` : time;
  return precise
    ? `${clock}.${Math.floor(Math.max(0, Number.isFinite(seconds) ? seconds : 0) * 10) % 10}`
    : clock;
}

export function timedScenarios(scenarios: readonly Scenario[]) {
  return scenarios
    .filter((item) => item.observationKind !== "source" && item.hasRecordingPosition !== false)
    .toSorted((a, b) => a.startedMs - b.startedMs);
}

export function scenarioAt(scenarios: readonly Scenario[], seconds: number) {
  return timedScenarios(scenarios).findLast((item) => item.startedMs <= seconds * 1000);
}

export function adjacentScenario(
  scenarios: readonly Scenario[],
  seconds: number,
  direction: -1 | 1,
) {
  const chapters = timedScenarios(scenarios);
  const milliseconds = seconds * 1000;
  return direction === 1
    ? chapters.find((item) => item.startedMs > milliseconds + 50)
    : chapters.findLast((item) => item.startedMs < milliseconds - 50);
}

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

export const pendingCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("feedback"), input: feedbackCreateInput }),
  z.strictObject({ action: z.literal("update"), input: feedbackUpdateInput }),
  z.strictObject({ action: z.literal("send"), input: feedbackDispatchInput }),
]);

export type PendingReviewCommand = z.infer<typeof pendingCommand>;

export type PanelReviewCapture = {
  id: string;
  frame?: Blob;
  documentId?: string;
  selector?: string;
  context:
    | { source: "recording"; recordingId: string; timestampMs: number }
    | {
        source: "terminal";
        recordingId: string;
        timestampMs: number;
        excerpt?: string;
        scenarioId?: string;
      }
    | {
        source: "preview";
        attemptId: string;
        representation?: "original" | "dom-reconstruction";
      };
  page: string;
  element?: string;
  timestampMs?: number;
  region?: z.infer<typeof reviewRegion>;
};

export type RetainedReviewView = {
  body: string;
  kind: "comment" | "thread";
  capture?: PanelReviewCapture | undefined;
  time: number;
  recordingID?: string;
  scenario: string;
  composing: boolean;
  marking: boolean;
  position: { x: number; y: number };
  replies: Record<string, string>;
};

export type RestoredPendingCommand =
  | { status: "none" }
  | { status: "ok"; command: PendingReviewCommand }
  | { status: "corrupt" };

// Navigation state only. Preserve a draft and playhead when the Ticket view
// unmounts to show another Kabiro tab; it never admits work or changes provenance.
const MAX_RETAINED_REVIEW_VIEWS = 64;
const retainedReviewViews = new Map<string, RetainedReviewView>();

export function getRetainedReviewView(key: string): RetainedReviewView | undefined {
  const hit = retainedReviewViews.get(key);
  if (!hit) return undefined;
  retainedReviewViews.delete(key);
  retainedReviewViews.set(key, hit);
  return hit;
}

export function saveRetainedReviewView(key: string, value: RetainedReviewView): void {
  if (retainedReviewViews.has(key)) retainedReviewViews.delete(key);
  else if (retainedReviewViews.size >= MAX_RETAINED_REVIEW_VIEWS) {
    const oldest = retainedReviewViews.keys().next().value;
    if (oldest !== undefined) retainedReviewViews.delete(oldest);
  }
  retainedReviewViews.set(key, value);
}

export function reviewCommandKey(userID: string, changeID: string): string {
  return `kabiro:visual-review:${userID}:${changeID}:command`;
}

export function reviewViewKey(
  userID: string,
  changeID: string,
  compact: boolean,
  viewID: string | undefined,
): string {
  return `${userID}:${changeID}:${compact ? (viewID ?? "preview") : "ticket"}`;
}

export function restorePendingCommand(key: string): RestoredPendingCommand {
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return { status: "none" };
    return { status: "ok", command: pendingCommand.parse(JSON.parse(stored)) };
  } catch {
    return { status: "corrupt" };
  }
}

export function hasConflictingStoredCommand(
  key: string,
  current: PendingReviewCommand | undefined,
): boolean {
  const stored = sessionStorage.getItem(key);
  return Boolean(stored && (!current || stored !== JSON.stringify(current)));
}

export function matchesPendingCommand(
  current: PendingReviewCommand,
  action: string,
  input: unknown,
): boolean {
  return current.action === action && JSON.stringify(current.input) === JSON.stringify(input);
}

export function persistPendingCommand(key: string, command: PendingReviewCommand): void {
  sessionStorage.setItem(key, JSON.stringify(command));
}

export function clearPendingCommand(key: string): void {
  sessionStorage.removeItem(key);
}

export function countOpenThreads(feedback: readonly ReviewFeedback[]): number {
  return feedback.filter((item) => item.kind === "thread" && item.state !== "resolved").length;
}

export function composerSourceLabel(capture: PanelReviewCapture | undefined): string | undefined {
  if (!capture) return undefined;
  if (capture.context.source === "recording") {
    return `Video · ${reviewTime((capture.timestampMs ?? 0) / 1000, true)}`;
  }
  if (capture.context.source === "terminal") {
    return `Terminal · ${reviewTime((capture.timestampMs ?? 0) / 1000, true)}`;
  }
  return capture.element ?? capture.page;
}

export function buildFeedbackAnnotation(
  frozen: PanelReviewCapture,
  media: { id: string; page?: string | undefined } | undefined,
): Record<string, unknown> {
  if (frozen.context.source === "terminal") {
    return {
      source: "terminal",
      recordingId: frozen.context.recordingId,
      timestampMs: frozen.context.timestampMs,
      page: frozen.page,
      ...(frozen.context.excerpt ? { excerpt: frozen.context.excerpt } : {}),
      ...(frozen.context.scenarioId ? { scenarioId: frozen.context.scenarioId } : {}),
    };
  }
  return {
    source: frozen.context.source,
    ...(media ? { mediaId: media.id } : {}),
    page: media?.page ?? frozen.page,
    ...(frozen.context.source === "preview"
      ? {
          attemptId: frozen.context.attemptId,
          ...(frozen.documentId ? { documentId: frozen.documentId } : {}),
          ...(frozen.selector ? { selector: frozen.selector } : {}),
        }
      : {}),
    ...(frozen.region ? { region: frozen.region } : {}),
    ...(frozen.element ? { element: frozen.element } : {}),
    ...(frozen.timestampMs !== undefined ? { timestampMs: frozen.timestampMs } : {}),
  };
}

export function isFeedbackSeekable(item: ReviewFeedback, view: VisualReview | undefined): boolean {
  const annotation = item.annotation;
  return (
    (annotation?.source === "recording" || annotation?.source === "terminal") &&
    annotation.recordingId === view?.recording?.id &&
    view?.recording?.state === "complete"
  );
}

export function buildWebVttCaptions(
  scenarios: VisualReview["scenarios"],
  durationMs: number,
): string {
  const time = (milliseconds: number) => {
    const total = Math.max(0, Math.round(milliseconds));
    return `${String(Math.floor(total / 3_600_000)).padStart(2, "0")}:${String(Math.floor(total / 60_000) % 60).padStart(2, "0")}:${String(Math.floor(total / 1_000) % 60).padStart(2, "0")}.${String(total % 1_000).padStart(3, "0")}`;
  };
  const text = (input: string) =>
    input
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll("\n\n", "\n");
  const cues = timedScenarios(scenarios).map((scenario) => {
    const note =
      scenario.status === "failed" || scenario.status === "unverified"
        ? scenario.observed || scenario.expected || ""
        : "";
    const caption = [scenario.title, note ? note.slice(0, 120) : ""].filter(Boolean).join("\n");
    return `${time(scenario.startedMs)} --> ${time(Math.max(scenario.startedMs + 1, scenario.endedMs ?? durationMs))}\n${text(caption)}`;
  });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

export function shouldPreservePausedScenario(
  selected: VisualReview["scenarios"][number] | undefined,
  currentTimeSeconds: number,
): boolean {
  if (!selected) return false;
  return (
    selected.observationKind === "source" ||
    selected.hasRecordingPosition === false ||
    // Unchanged checks can share a compact frame. Keep the chosen paused
    // result at that boundary, rather than replacing it with the last one.
    Math.abs(selected.startedMs - currentTimeSeconds * 1000) <= 50
  );
}

export function calculateComposerPosition(
  outer: DOMRect | undefined,
  rect: DOMRect,
  x: number,
  y: number,
): { x: number; y: number } {
  return {
    x: Math.max(
      12,
      Math.min((outer?.width ?? 340) - 326, rect.x - (outer?.x ?? 0) + x * rect.width + 14),
    ),
    y: Math.max(
      12,
      rect.y - (outer?.y ?? 0) + Math.min(y * rect.height, Math.max(12, rect.height - 280)),
    ),
  };
}

export function calculateAddFeedbackPosition(surfaceWidth: number | undefined): {
  x: number;
  y: number;
} {
  return {
    x: Math.max(12, (surfaceWidth ?? 340) - 326),
    y: 12,
  };
}

export type ReviewPathCategory = "core" | "test" | "generated";

const GENERATED_PATTERNS = [
  /(?:^|\/)(?:package-lock\.json|bun\.lock|yarn\.lock|pnpm-lock\.yaml)$/i,
  /\.generated\.[a-z0-9]+$/i,
  /(?:^|\/)migrations\/\d{4}_[a-z0-9_]+\.sql$/i,
  /(?:^|\/)dist\//i,
  /\.min\.(?:js|css)$/i,
];

const TEST_PATTERNS = [
  /(?:^|\/)(?:test|tests|__tests__)\//i,
  /\.(?:test|spec)\.[a-z0-9]+$/i,
  /(?:^|\/)fixtures?\//i,
];

export function classifyReviewPath(path: string | undefined): ReviewPathCategory {
  if (!path) return "core";
  if (GENERATED_PATTERNS.some((pattern) => pattern.test(path))) return "generated";
  if (TEST_PATTERNS.some((pattern) => pattern.test(path))) return "test";
  return "core";
}

export interface ChangeGuideCriterion {
  readonly index: number;
  readonly text: string;
  readonly status: "passed" | "failed" | "unverified";
  readonly evidence?: string | undefined;
}

export interface ChangeGuideScopeSummary {
  readonly totalFiles: number;
  readonly coreFiles: number;
  readonly testFiles: number;
  readonly generatedFiles: number;
  readonly blockingCount: number;
  readonly advisoryCount: number;
}

export function buildCriteriaMatrix(
  acceptanceCriteria: readonly string[],
  reviewCriteria: CandidateReviewResult["criteria"] | undefined,
): ChangeGuideCriterion[] {
  const byNumber = new Map(
    (reviewCriteria ?? []).map((entry) => [entry.criterion, entry] as const),
  );
  if (acceptanceCriteria.length === 0 && reviewCriteria?.length) {
    return reviewCriteria.map((entry) => ({
      index: entry.criterion,
      text: `Criterion ${entry.criterion}`,
      status: entry.status,
      evidence: entry.evidence,
    }));
  }
  return acceptanceCriteria.map((text, idx) => {
    const num = idx + 1;
    const match = byNumber.get(num);
    return {
      index: num,
      text,
      status: match?.status ?? "unverified",
      evidence: match?.evidence,
    };
  });
}

export function summarizeFindingsScope(
  findings: CandidateReviewResult["findings"] | undefined,
): ChangeGuideScopeSummary {
  const list = findings ?? [];
  const corePaths = new Set<string>();
  const testPaths = new Set<string>();
  const generatedPaths = new Set<string>();
  let blockingCount = 0;
  let advisoryCount = 0;
  for (const finding of list) {
    if (finding.severity === "blocking") blockingCount++;
    else advisoryCount++;
    if (!finding.path) continue;
    const category = classifyReviewPath(finding.path);
    if (category === "core") corePaths.add(finding.path);
    else if (category === "test") testPaths.add(finding.path);
    else generatedPaths.add(finding.path);
  }
  return {
    totalFiles: corePaths.size + testPaths.size + generatedPaths.size,
    coreFiles: corePaths.size,
    testFiles: testPaths.size,
    generatedFiles: generatedPaths.size,
    blockingCount,
    advisoryCount,
  };
}

export type FindingFilter = "all" | "blocking" | "advisory" | "core";

export function filterReviewFindings(
  findings: CandidateReviewResult["findings"] | undefined,
  filter: FindingFilter,
): CandidateReviewResult["findings"] {
  const list = findings ?? [];
  if (filter === "all") return list;
  if (filter === "blocking") return list.filter((item) => item.severity === "blocking");
  if (filter === "advisory") return list.filter((item) => item.severity === "advisory");
  return list.filter((item) => classifyReviewPath(item.path) === "core");
}

export type PreviewBridgeMode = { kind: "idle" } | { kind: "connecting" } | { kind: "selecting" };

export type PreviewPopoverState =
  | { kind: "unmounted" }
  | { kind: "closed" }
  | { kind: "composer" }
  | { kind: "feedback"; feedbackID: string };

export type PreviewDocumentState =
  | { kind: "unloaded" }
  | { kind: "loaded"; documentID: string; page: string };

export type PreviewDraftState = {
  capture: PanelReviewCapture | undefined;
  dirty: boolean;
};

export type PreviewReviewData = {
  feedback: ReviewFeedback[];
  readOnly: boolean;
};

const readyInput = z.object({
  documentId: z.uuid(),
  page: z.string().startsWith("/").max(4096),
});

const selectionInput = z.object({
  type: z.literal("kabiro-review-selection"),
  selectionId: z.uuid(),
  documentId: z.uuid(),
  region: reviewRegion,
  page: z.string().startsWith("/").max(4096),
  element: z.string().max(1000).optional(),
  selector: z.string().max(1000).optional(),
});

export type PreviewSelectionPayload = z.infer<typeof selectionInput>;

export type PreviewBridgeEvent =
  | { type: "ready"; documentId: string; page: string }
  | { type: "cancel" }
  | { type: "open-feedback"; documentId: string; feedbackId: string }
  | { type: "context-image"; selectionId: string; documentId: string; frame: Blob }
  | { type: "selection"; payload: PreviewSelectionPayload };

export function isPopoverMounted(state: PreviewPopoverState): boolean {
  return state.kind !== "unmounted";
}

export function isPopoverOpen(state: PreviewPopoverState): boolean {
  return state.kind === "composer" || state.kind === "feedback";
}

export function activeFeedbackID(state: PreviewPopoverState): string | undefined {
  return state.kind === "feedback" ? state.feedbackID : undefined;
}

export function ensurePopoverMounted(state: PreviewPopoverState): PreviewPopoverState {
  return state.kind === "unmounted" ? { kind: "closed" } : state;
}

export function hasPreviewDraft(draft: PreviewDraftState): boolean {
  return draft.dirty || Boolean(draft.capture);
}

export function previewToggleLabel(mode: PreviewBridgeMode, draft: PreviewDraftState): string {
  if (mode.kind !== "idle") return "Done commenting";
  return hasPreviewDraft(draft) ? "Continue feedback" : "Comment";
}

export function previewHintMessage(mode: PreviewBridgeMode): string {
  return mode.kind === "selecting"
    ? "Hover an element and click. Tab and Enter also work. Esc exits."
    : "Opening comment mode…";
}

export function readPreviewTheme(element: Element) {
  const style = getComputedStyle(element);
  return {
    accent: style.getPropertyValue("--color-river-deep").trim(),
    foreground: style.getPropertyValue("--color-ink-inverse").trim(),
    fontFamily: style.getPropertyValue("--font-interface").trim(),
    fontSize: style.getPropertyValue("--text-sm").trim(),
  };
}

export function calculatePreviewPopoverPosition(
  rect: DOMRect | undefined,
  capture: PanelReviewCapture | undefined,
): { x: number; y: number } | undefined {
  if (!rect) return undefined;
  const point = capture?.region ? { x: capture.region.x, y: capture.region.y } : { x: 0.5, y: 0.2 };
  const x = rect.width * point.x;
  const y = rect.height * point.y;
  return {
    x: Math.max(12, Math.min(rect.width - 336, x + 330 < rect.width ? x + 14 : x - 330)),
    y: Math.max(12, Math.min(Math.max(12, rect.height - 310), y + 18)),
  };
}

export function createPreviewCapture(
  value: PreviewSelectionPayload,
  attemptID: string,
): PanelReviewCapture {
  return {
    id: value.selectionId,
    context: {
      source: "preview",
      attemptId: attemptID,
      representation: "dom-reconstruction",
    },
    page: value.page,
    documentId: value.documentId,
    region: value.region,
    ...(value.selector ? { selector: value.selector } : {}),
    ...(value.element ? { element: value.element } : {}),
  };
}

export function attachPreviewContextImage(
  draft: PreviewDraftState,
  selectionId: string,
  documentId: string,
  frame: Blob,
): PreviewDraftState {
  const current = draft.capture;
  if (!current || current.id !== selectionId || current.documentId !== documentId) return draft;
  return { ...draft, capture: { ...current, frame } };
}

export function buildPreviewPins(
  items: readonly ReviewFeedback[],
  attemptID: string,
  doc: PreviewDocumentState,
  active: boolean,
) {
  if (doc.kind !== "loaded" || !active) return [];
  return items.flatMap((item, index) => {
    const annotation = item.annotation;
    return annotation?.source === "preview" &&
      annotation.attemptId === attemptID &&
      annotation.documentId === doc.documentID &&
      annotation.page === doc.page &&
      annotation.selector
      ? [
          {
            id: item.id,
            selector: annotation.selector,
            label: String(index + 1),
            element: annotation.element ?? "",
          },
        ]
      : [];
  });
}

export function parsePreviewBridgeMessage(raw: unknown): PreviewBridgeEvent | null {
  if (!raw || typeof raw !== "object" || !("type" in raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data["type"] === "kabiro-review-ready") {
    const parsed = readyInput.safeParse(data);
    return parsed.success
      ? { type: "ready", documentId: parsed.data.documentId, page: parsed.data.page }
      : null;
  }
  if (data["type"] === "kabiro-review-cancel") return { type: "cancel" };
  if (data["type"] === "kabiro-review-open-feedback") {
    return typeof data["documentId"] === "string" && typeof data["feedbackId"] === "string"
      ? { type: "open-feedback", documentId: data["documentId"], feedbackId: data["feedbackId"] }
      : null;
  }
  if (data["type"] === "kabiro-review-context-image") {
    const image = data["image"];
    if (
      typeof data["selectionId"] !== "string" ||
      typeof data["documentId"] !== "string" ||
      typeof image !== "string" ||
      image.length > 2_800_000 ||
      !image.startsWith("data:image/jpeg;base64,")
    )
      return null;
    try {
      const bytes = Uint8Array.from(atob(image.slice(image.indexOf(",") + 1)), (value) =>
        value.charCodeAt(0),
      );
      if (bytes.byteLength > 2_097_152) return null;
      return {
        type: "context-image",
        selectionId: data["selectionId"],
        documentId: data["documentId"],
        frame: new Blob([bytes], { type: "image/jpeg" }),
      };
    } catch {
      /* The optional context image never blocks feedback. */
      return null;
    }
  }
  if (data["type"] === "kabiro-review-selection") {
    const parsed = selectionInput.safeParse(data);
    return parsed.success ? { type: "selection", payload: parsed.data } : null;
  }
  return null;
}

export type ComposerPosition = { x: number; y: number };

export type ReviewLoadState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "loaded"; view: VisualReview };

export type ComposerPhase =
  | { kind: "closed"; position: ComposerPosition; capture?: PanelReviewCapture | undefined }
  | { kind: "marking"; position: ComposerPosition; capture: PanelReviewCapture }
  | { kind: "open"; position: ComposerPosition; capture?: PanelReviewCapture | undefined };

export type ReviewCommandState =
  | { kind: "idle" }
  | { kind: "uploading" }
  | { kind: "submitting"; command: PendingReviewCommand }
  | { kind: "unconfirmed"; command: PendingReviewCommand };

export type ReviewDraftState = {
  body: string;
  kind: "comment" | "thread";
  replies: Record<string, string>;
};

export type ReviewBannerState = {
  error: string;
  notice: string;
};

export type RecordingMediaState =
  | { kind: "loading"; playhead: number; duration: number; ratio: number }
  | { kind: "ready"; paused: boolean; playhead: number; duration: number; ratio: number }
  | { kind: "failed"; playhead: number; duration: number; ratio: number };

export function initialDraftState(): ReviewDraftState {
  return { body: "", kind: "thread", replies: {} };
}

export function initialComposerPhase(compact: boolean): ComposerPhase {
  return { kind: compact ? "open" : "closed", position: { x: 12, y: 12 } };
}

export function restoreComposerPhase(retained: RetainedReviewView): ComposerPhase {
  if (retained.marking && retained.capture)
    return { kind: "marking", position: retained.position, capture: retained.capture };
  if (retained.composing)
    return { kind: "open", position: retained.position, capture: retained.capture };
  return { kind: "closed", position: retained.position, capture: retained.capture };
}

export function openComposerWithCapture(
  prev: ComposerPhase,
  capture: PanelReviewCapture,
): ComposerPhase {
  return { kind: "open", position: prev.position, capture };
}

export function startVideoMarking(prev: ComposerPhase, capture: PanelReviewCapture): ComposerPhase {
  return { kind: "marking", position: prev.position, capture };
}

// A cancelled selection keeps no captured frame; a stale one would otherwise seed the next composer.
export function cancelVideoMarking(prev: ComposerPhase): ComposerPhase {
  return prev.kind === "marking" ? { kind: "closed", position: prev.position } : prev;
}

export function selectVideoFramePoint(
  prev: ComposerPhase,
  x: number,
  y: number,
  position: ComposerPosition,
): ComposerPhase {
  return {
    kind: "open",
    position,
    capture: prev.capture
      ? { ...prev.capture, region: { x, y, width: 0.001, height: 0.001 } }
      : undefined,
  };
}

export function openComposerAt(
  prev: ComposerPhase,
  position: ComposerPosition,
  keepCapture: boolean,
): ComposerPhase {
  return { kind: "open", position, capture: keepCapture ? prev.capture : undefined };
}

export function openComposerKeepingPosition(prev: ComposerPhase): ComposerPhase {
  return { kind: "open", position: prev.position, capture: prev.capture };
}

export function dismissComposer(prev: ComposerPhase): ComposerPhase {
  return { kind: "closed", position: prev.position, capture: prev.capture };
}

export function cancelComposer(prev: ComposerPhase): ComposerPhase {
  return { kind: "closed", position: prev.position };
}

export function resetComposerAfterSave(prev: ComposerPhase, compact: boolean): ComposerPhase {
  return { kind: compact ? "open" : "closed", position: prev.position };
}

export function reviewViewOf(state: ReviewLoadState): VisualReview | undefined {
  return state.kind === "loaded" ? state.view : undefined;
}

export function markReviewLoadFailed(prev: ReviewLoadState): ReviewLoadState {
  return prev.kind === "loaded" ? prev : { kind: "failed" };
}

export function isCommandBusy(state: ReviewCommandState): boolean {
  return state.kind === "uploading" || state.kind === "submitting";
}

export function isCommandLocked(state: ReviewCommandState): boolean {
  return state.kind !== "idle";
}

export function isSendingRevision(state: ReviewCommandState): boolean {
  return state.kind === "submitting" && state.command.action === "send";
}

export function pendingRetryCommand(state: ReviewCommandState): PendingReviewCommand | undefined {
  return state.kind === "unconfirmed" || state.kind === "submitting" ? state.command : undefined;
}

export function initialMediaState(): RecordingMediaState {
  return { kind: "loading", playhead: 0, duration: 0, ratio: 16 / 9 };
}

export function resetMediaForRecording(prev: RecordingMediaState): RecordingMediaState {
  return { kind: "loading", playhead: prev.playhead, duration: 0, ratio: prev.ratio };
}

export function updateMediaMetadata(
  prev: RecordingMediaState,
  duration: number,
  ratio: number | undefined,
): RecordingMediaState {
  return { ...prev, duration, ratio: ratio ?? prev.ratio };
}

export function markMediaLoaded(
  prev: RecordingMediaState,
  playhead: number,
  duration: number,
  ratio: number | undefined,
): RecordingMediaState {
  return {
    kind: "ready",
    paused: prev.kind === "ready" ? prev.paused : true,
    playhead,
    duration,
    ratio: ratio ?? prev.ratio,
  };
}

export function setMediaPaused(prev: RecordingMediaState, paused: boolean): RecordingMediaState {
  return prev.kind === "ready" ? { ...prev, paused } : prev;
}

export function setMediaPlayhead(prev: RecordingMediaState, playhead: number): RecordingMediaState {
  return { ...prev, playhead };
}

export function markMediaFailed(prev: RecordingMediaState): RecordingMediaState {
  return { kind: "failed", playhead: prev.playhead, duration: prev.duration, ratio: prev.ratio };
}

export type ReviewSessionTracker = ReturnType<typeof createReviewSessionTracker>;

export function createReviewSessionTracker() {
  const state = {
    generation: 0,
    inFlight: false,
    readSequence: 0,
    pendingRead: undefined as Promise<void> | undefined,
    retry: undefined as PendingReviewCommand | undefined,
  };

  return {
    epoch: () => state.generation,
    isCurrent: (epoch: number) => epoch === state.generation,
    advanceScope() {
      const next = ++state.generation;
      state.pendingRead = undefined;
      state.retry = undefined;
      state.inFlight = false;
      return next;
    },
    invalidateScope() {
      state.generation++;
    },
    pending: () => state.retry,
    setPending(command: PendingReviewCommand | undefined) {
      state.retry = command;
    },
    isInFlight: () => state.inFlight,
    beginFlight() {
      if (state.inFlight) return false;
      state.inFlight = true;
      return true;
    },
    endFlight(epoch: number) {
      if (epoch === state.generation) state.inFlight = false;
    },
    runRead(
      fresh: boolean,
      fetchView: () => Promise<VisualReview>,
      onSuccess: (result: VisualReview) => void,
      onFail: () => void,
    ): Promise<void> {
      // A slow read must still be publishable when the next poll ticks. Commands
      // and explicit cross-view changes supersede reads begun before their save.
      if (state.pendingRead && !fresh) return state.pendingRead;
      const epoch = state.generation;
      const sequence = ++state.readSequence;
      const request = (async () => {
        let result: VisualReview;
        try {
          result = await fetchView();
        } catch (cause) {
          if (epoch === state.generation && sequence === state.readSequence) onFail();
          throw cause;
        }
        if (epoch !== state.generation || sequence !== state.readSequence) return;
        onSuccess(result);
      })();
      state.pendingRead = request;
      const settled = () => {
        if (state.pendingRead === request) state.pendingRead = undefined;
      };
      void request.then(settled, settled);
      return request;
    },
  };
}
