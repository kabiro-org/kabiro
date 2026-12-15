import { createSignal, onSettled } from "solid-js";
import { z } from "zod";
import {
  type CandidateReviewResult,
  type ReviewFeedback,
  reviewRegion,
  type VisualReview,
} from "#domain/review";
import { t } from "../../app/i18n/client";

type Scenario = VisualReview["scenarios"][number];

const STANDARD_UNAVAILABLE_RECORDING_REASONS = new Set([
  "QA recording unavailable. App observations and review results are separate.",
  "Recording interrupted. App observations and QA results are retained separately.",
  "Recording interrupted. No App actions were repeated.",
  "Recording interrupted. Review results are separate.",
]);

export function createObjectURL(source: () => Blob | undefined): () => string {
  const [url, setUrl] = createSignal("");
  onSettled(() => {
    const blob = source();
    if (!blob) {
      setUrl("");
      return;
    }
    const created = URL.createObjectURL(blob);
    setUrl(created);
    return () => {
      setUrl("");
      URL.revokeObjectURL(created);
    };
  });
  return url;
}

export function resolveRecordingNotice(
  recording: VisualReview["recording"] | undefined,
): string | undefined {
  if (!recording || recording.state === "complete") return undefined;
  if (recording.state === "deleted") return t("workspace.recordingEmptyDeleted");
  if (recording.state === "recording" || recording.state === "intended")
    return t("workspace.recordingEmptyCapturing");
  if (recording.state === "unavailable")
    return !recording.reason || STANDARD_UNAVAILABLE_RECORDING_REASONS.has(recording.reason)
      ? t("workspace.recordingEmptyUnavailable")
      : recording.reason;
  return undefined;
}

export function reviewTime(seconds: number, precise = false) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const value = Math.floor(safe);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor(value / 60) % 60;
  const time = `${String(minutes).padStart(hours ? 2 : 1, "0")}:${String(value % 60).padStart(2, "0")}`;
  const clock = hours ? `${hours}:${time}` : time;
  return precise ? `${clock}.${Math.floor(safe * 10) % 10}` : clock;
}

export const timedScenarios = (scenarios: readonly Scenario[]) =>
  scenarios
    .filter((item) => item.observationKind !== "source" && item.hasRecordingPosition !== false)
    .toSorted((a, b) => a.startedMs - b.startedMs);

export const scenarioAt = (scenarios: readonly Scenario[], seconds: number) =>
  timedScenarios(scenarios).findLast((item) => item.startedMs <= seconds * 1000);

export function adjacentScenario(
  scenarios: readonly Scenario[],
  seconds: number,
  direction: -1 | 1,
) {
  const chapters = timedScenarios(scenarios);
  const ms = seconds * 1000;
  return direction === 1
    ? chapters.find((item) => item.startedMs > ms + 50)
    : chapters.findLast((item) => item.startedMs < ms - 50);
}

export type ReviewStagePresentation = "video" | "live-progress" | "preview" | "collapsed";

export function resolveReviewStagePresentation(input: {
  recording: VisualReview["recording"] | undefined;
  scenarios: VisualReview["scenarios"];
  hasLivePreview: boolean;
}): ReviewStagePresentation {
  const { recording, scenarios, hasLivePreview } = input;
  if (recording?.state === "complete") return "video";
  if (
    recording?.state === "intended" ||
    recording?.state === "recording" ||
    scenarios.some((scenario) => scenario.status === null)
  )
    return "live-progress";
  return (!recording || recording.state === "unavailable" || recording.state === "deleted") &&
    hasLivePreview
    ? "preview"
    : "collapsed";
}

export const defaultReviewStageTab = (
  presentation: ReviewStagePresentation,
  hasLivePreview: boolean,
): "recording" | "preview" =>
  presentation === "preview" && hasLivePreview ? "preview" : "recording";

export type PanelReviewCapture = {
  id: string;
  frame?: Blob;
  documentId?: string;
  selector?: string;
  context:
    | { source: "recording"; recordingId: string; timestampMs: number }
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

export function buildFeedbackAnnotation(
  frozen: PanelReviewCapture,
  media: { id: string; page?: string | undefined } | undefined,
): Record<string, unknown> {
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
    annotation?.source === "recording" &&
    annotation.recordingId === view?.recording?.id &&
    view?.recording?.state === "complete"
  );
}

export function buildWebVttCaptions(
  scenarios: VisualReview["scenarios"],
  durationMs: number,
): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const time = (ms: number) => {
    const total = Math.max(0, Math.round(ms));
    return `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor(total / 60_000) % 60)}:${pad(Math.floor(total / 1_000) % 60)}.${pad(total % 1_000, 3)}`;
  };
  const escapeVtt = (input: string) =>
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
    const caption = [scenario.title, note.slice(0, 120)].filter(Boolean).join("\n");
    return `${time(scenario.startedMs)} --> ${time(Math.max(scenario.startedMs + 1, scenario.endedMs ?? durationMs))}\n${escapeVtt(caption)}`;
  });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

export function shouldPreservePausedScenario(
  selected: Scenario | undefined,
  currentTimeSeconds: number,
): boolean {
  return Boolean(
    selected &&
      (selected.observationKind === "source" ||
        selected.hasRecordingPosition === false ||
        Math.abs(selected.startedMs - currentTimeSeconds * 1000) <= 50),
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
  if (GENERATED_PATTERNS.some((p) => p.test(path))) return "generated";
  if (TEST_PATTERNS.some((p) => p.test(path))) return "test";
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
  if (acceptanceCriteria.length === 0 && reviewCriteria?.length) {
    return reviewCriteria.map((entry) => ({
      index: entry.criterion,
      text: `Criterion ${entry.criterion}`,
      status: entry.status,
      evidence: entry.evidence,
    }));
  }
  const byNumber = new Map((reviewCriteria ?? []).map((entry) => [entry.criterion, entry]));
  return acceptanceCriteria.map((text, idx) => {
    const match = byNumber.get(idx + 1);
    return {
      index: idx + 1,
      text,
      status: match?.status ?? "unverified",
      evidence: match?.evidence,
    };
  });
}

export function summarizeFindingsScope(
  findings: CandidateReviewResult["findings"] | undefined,
): ChangeGuideScopeSummary {
  const paths: Record<ReviewPathCategory, Set<string>> = {
    core: new Set(),
    test: new Set(),
    generated: new Set(),
  };
  let blockingCount = 0;
  let advisoryCount = 0;
  for (const finding of findings ?? []) {
    if (finding.severity === "blocking") blockingCount++;
    else advisoryCount++;
    if (finding.path) paths[classifyReviewPath(finding.path)].add(finding.path);
  }
  return {
    totalFiles: paths.core.size + paths.test.size + paths.generated.size,
    coreFiles: paths.core.size,
    testFiles: paths.test.size,
    generatedFiles: paths.generated.size,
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
  if (filter === "core") return list.filter((item) => classifyReviewPath(item.path) === "core");
  return list.filter((item) => item.severity === filter);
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
export type PreviewDraftState = { capture: PanelReviewCapture | undefined; dirty: boolean };
export type PreviewReviewData = { feedback: ReviewFeedback[]; readOnly: boolean };

const readyInput = z.object({ documentId: z.uuid(), page: z.string().startsWith("/").max(4096) });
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
  | { type: "selection"; payload: PreviewSelectionPayload };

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
  const [x, y] = [rect.width * point.x, rect.height * point.y];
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
    context: { source: "preview", attemptId: attemptID },
    page: value.page,
    documentId: value.documentId,
    region: value.region,
    ...(value.selector ? { selector: value.selector } : {}),
    ...(value.element ? { element: value.element } : {}),
  };
}

export function buildPreviewPins(
  items: readonly ReviewFeedback[],
  attemptID: string,
  doc: PreviewDocumentState,
  active: boolean,
) {
  if (doc.kind !== "loaded" || !active) return [];
  return items.flatMap((item, index) => {
    const a = item.annotation;
    return a?.source === "preview" &&
      a.attemptId === attemptID &&
      a.documentId === doc.documentID &&
      a.page === doc.page &&
      a.selector
      ? [{ id: item.id, selector: a.selector, label: String(index + 1), element: a.element ?? "" }]
      : [];
  });
}

export function parsePreviewBridgeMessage(raw: unknown): PreviewBridgeEvent | null {
  if (!raw || typeof raw !== "object" || !("type" in raw)) return null;
  const data = raw as Record<string, unknown>;
  switch (data["type"]) {
    case "kabiro-review-ready": {
      const parsed = readyInput.safeParse(data);
      return parsed.success
        ? { type: "ready", documentId: parsed.data.documentId, page: parsed.data.page }
        : null;
    }
    case "kabiro-review-cancel":
      return { type: "cancel" };
    case "kabiro-review-open-feedback":
      return typeof data["documentId"] === "string" && typeof data["feedbackId"] === "string"
        ? { type: "open-feedback", documentId: data["documentId"], feedbackId: data["feedbackId"] }
        : null;
    case "kabiro-review-selection": {
      const parsed = selectionInput.safeParse(data);
      return parsed.success ? { type: "selection", payload: parsed.data } : null;
    }
    default:
      return null;
  }
}

type ComposerPosition = { x: number; y: number };
export type ReviewLoadState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "loaded"; view: VisualReview };
export type ComposerPhase =
  | { kind: "closed"; position: ComposerPosition; capture?: PanelReviewCapture | undefined }
  | { kind: "marking"; position: ComposerPosition; capture: PanelReviewCapture }
  | { kind: "open"; position: ComposerPosition; capture?: PanelReviewCapture | undefined };
export type ReviewBusyAction = "uploading" | "feedback" | "update" | "send" | null;
export type ReviewDraftState = {
  body: string;
  kind: "comment" | "thread";
  replies: Record<string, string>;
};
export type ReviewBannerState = { error: string; notice: string };
export type RecordingMediaState =
  | { kind: "loading"; playhead: number; duration: number; ratio: number }
  | { kind: "ready"; paused: boolean; playhead: number; duration: number; ratio: number }
  | { kind: "failed"; playhead: number; duration: number; ratio: number };

export type PlaybackHold =
  | {
      readonly kind: "chapter";
      readonly index: number;
      readonly total: number;
      readonly scenario: VisualReview["scenarios"][number];
    }
  | { readonly kind: "proof"; readonly scenarioId: string };

export const CHAPTER_CARD_MS = 800;
export const PROOF_HOLD_MS = 600;

export function findPlaybackHoldAt(
  chapters: readonly VisualReview["scenarios"][number][],
  currentMs: number,
  durationMs: number,
  seenChapters: ReadonlySet<string>,
  seenProofs: ReadonlySet<string>,
): PlaybackHold | undefined {
  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i];
    if (
      chapter &&
      !seenChapters.has(chapter.id) &&
      currentMs >= chapter.startedMs &&
      currentMs <= chapter.startedMs + 280
    )
      return { kind: "chapter", index: i + 1, total: chapters.length, scenario: chapter };
  }
  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i];
    if (!chapter || seenProofs.has(chapter.id)) continue;
    const endMs = chapter.endedMs ?? durationMs;
    const nextChapter = chapters[i + 1];
    if (nextChapter && nextChapter.startedMs - endMs <= 300) continue;
    if (endMs - chapter.startedMs >= 600 && currentMs >= endMs - 160 && currentMs <= endMs + 120)
      return { kind: "proof", scenarioId: chapter.id };
  }
  return undefined;
}

export async function focusFeedbackEntry(
  item: ReviewFeedback,
  view: VisualReview | undefined,
  stage:
    | { pause(): void; exitFullscreen(): Promise<void>; seek(seconds: number): void }
    | undefined,
  surface: { querySelector<E extends HTMLElement>(selector: string): E | null } | undefined,
  onOpenResolved?: () => void,
) {
  stage?.pause();
  await stage?.exitFullscreen();
  const a = item.annotation;
  if (a?.source === "recording" && a.recordingId === view?.recording?.id) {
    stage?.pause();
    stage?.seek(a.timestampMs / 1000);
  }
  if (item.state === "resolved") {
    onOpenResolved?.();
    await new Promise<void>((r) =>
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => r())
        : queueMicrotask(r),
    );
  }
  const entry = surface?.querySelector<HTMLElement>(`#review-feedback-${item.id}`);
  entry?.scrollIntoView({ block: "nearest" });
  entry?.focus({ preventScroll: true });
}
