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

const STANDARD_UNAVAILABLE_REASONS = new Set([
  "QA recording unavailable. App observations and review results are separate.",
  "Recording interrupted. App observations and QA results are retained separately.",
  "Recording interrupted. No App actions were repeated.",
  "Recording interrupted. Review results are separate.",
]);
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

export const reviewMediaURL = (changeID: string, mediaID: string) =>
  `/api/changes/${changeID}/review/media/${mediaID}`;

export function createObjectURL(source: () => Blob | undefined): () => string {
  const [url, setUrl] = createSignal("");
  onSettled(() => {
    const blob = source();
    if (!blob) return void setUrl("");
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
    return !recording.reason || STANDARD_UNAVAILABLE_REASONS.has(recording.reason)
      ? t("workspace.recordingEmptyUnavailable")
      : recording.reason;
  return undefined;
}

export function reviewTime(seconds: number, precise = false) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const value = Math.floor(safe);
  const hours = Math.floor(value / 3600);
  const time = `${String(Math.floor(value / 60) % 60).padStart(hours ? 2 : 1, "0")}:${String(value % 60).padStart(2, "0")}`;
  const clock = hours ? `${hours}:${time}` : time;
  return precise ? `${clock}.${Math.floor(safe * 10) % 10}` : clock;
}

export const timedScenarios = (scenarios: readonly Scenario[]) =>
  scenarios
    .filter((i) => i.observationKind !== "source" && i.hasRecordingPosition !== false)
    .toSorted((a, b) => a.startedMs - b.startedMs);

export const scenarioAt = (scenarios: readonly Scenario[], seconds: number) =>
  timedScenarios(scenarios).findLast((i) => i.startedMs <= seconds * 1000);

export const adjacentScenario = (
  scenarios: readonly Scenario[],
  seconds: number,
  direction: -1 | 1,
) => {
  const chapters = timedScenarios(scenarios);
  const ms = seconds * 1000;
  return direction === 1
    ? chapters.find((i) => i.startedMs > ms + 50)
    : chapters.findLast((i) => i.startedMs < ms - 50);
};

export const shouldPreservePausedScenario = (selected: Scenario | undefined, seconds: number) =>
  Boolean(
    selected &&
      (selected.observationKind === "source" ||
        selected.hasRecordingPosition === false ||
        Math.abs(selected.startedMs - seconds * 1000) <= 50),
  );

export type ChapterOverlayBadge = {
  readonly index: number;
  readonly total: number;
  readonly scenario: Scenario;
};

export function chapterBadgeAt(
  scenarios: readonly Scenario[],
  playheadSeconds: number,
): ChapterOverlayBadge | undefined {
  const chapters = timedScenarios(scenarios);
  const ms = playheadSeconds * 1000;
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i];
    if (chapter && ms >= chapter.startedMs && ms <= chapter.startedMs + 1_800)
      return { index: i + 1, total: chapters.length, scenario: chapter };
  }
  return undefined;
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
    scenarios.some((s) => s.status === null)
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
    | { source: "preview"; attemptId: string };
  page: string;
  element?: string;
  timestampMs?: number;
  region?: z.infer<typeof reviewRegion>;
};

export const buildFeedbackAnnotation = (
  frozen: PanelReviewCapture,
  media: { id: string; page?: string | undefined } | undefined,
): Record<string, unknown> => ({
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
});

export const isFeedbackSeekable = (item: ReviewFeedback, view: VisualReview | undefined) =>
  item.annotation?.source === "recording" &&
  item.annotation.recordingId === view?.recording?.id &&
  view?.recording?.state === "complete";

export function calculatePopoverPosition(
  outer: DOMRect | undefined,
  rect: DOMRect | undefined,
  x: number,
  y: number,
) {
  if (!rect) return { x: 16, y: 64 };
  const [ow, ox, oy] = [outer?.width ?? rect.width, outer?.x ?? rect.x, outer?.y ?? rect.y];
  const [px, py] = [rect.x - ox + x * rect.width, rect.y - oy + y * rect.height];
  return {
    x: Math.max(12, Math.min(ow - 336, px + 330 < ow ? px + 14 : px - 330)),
    y: Math.max(12, Math.min(Math.max(12, rect.height - 280), py + 14)),
  };
}

export type ReviewPathCategory = "core" | "test" | "generated";
export const classifyReviewPath = (path: string | undefined): ReviewPathCategory =>
  !path
    ? "core"
    : GENERATED_PATTERNS.some((p) => p.test(path))
      ? "generated"
      : TEST_PATTERNS.some((p) => p.test(path))
        ? "test"
        : "core";

export interface ReviewCriterionItem {
  readonly index: number;
  readonly text: string;
  readonly status: "passed" | "failed" | "unverified";
  readonly evidence?: string | undefined;
}
export interface FindingsScopeSummary {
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
): ReviewCriterionItem[] {
  if (!acceptanceCriteria.length && reviewCriteria?.length)
    return reviewCriteria.map((e) => ({
      index: e.criterion,
      text: `Criterion ${e.criterion}`,
      status: e.status,
      evidence: e.evidence,
    }));
  const byNumber = new Map((reviewCriteria ?? []).map((e) => [e.criterion, e]));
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
): FindingsScopeSummary {
  const paths = { core: new Set<string>(), test: new Set<string>(), generated: new Set<string>() };
  let [blockingCount, advisoryCount] = [0, 0];
  for (const f of findings ?? []) {
    if (f.severity === "blocking") blockingCount++;
    else advisoryCount++;
    if (f.path) paths[classifyReviewPath(f.path)].add(f.path);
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
export const filterReviewFindings = (
  findings: CandidateReviewResult["findings"] | undefined,
  filter: FindingFilter,
): CandidateReviewResult["findings"] =>
  filter === "all"
    ? (findings ?? [])
    : (findings ?? []).filter((i) =>
        filter === "core" ? classifyReviewPath(i.path) === "core" : i.severity === filter,
      );

export type PreviewBridgeMode = { kind: "idle" } | { kind: "connecting" } | { kind: "selecting" };
export type PreviewPopoverState =
  | { kind: "unmounted" }
  | { kind: "closed" }
  | { kind: "composer" }
  | { kind: "feedback"; feedbackID: string };
export type PreviewDocumentState =
  { kind: "unloaded" } | { kind: "loaded"; documentID: string; page: string };
export type PreviewDraftState = { capture: PanelReviewCapture | undefined; dirty: boolean };
export type PreviewSelectionPayload = z.infer<typeof selectionInput>;
export type PreviewBridgeEvent =
  | { type: "ready"; documentId: string; page: string }
  | { type: "cancel" }
  | { type: "open-feedback"; documentId: string; feedbackId: string }
  | { type: "selection"; payload: PreviewSelectionPayload };

export const createPreviewCapture = (
  v: PreviewSelectionPayload,
  attemptID: string,
): PanelReviewCapture => ({
  id: v.selectionId,
  context: { source: "preview", attemptId: attemptID },
  page: v.page,
  documentId: v.documentId,
  region: v.region,
  ...(v.selector ? { selector: v.selector } : {}),
  ...(v.element ? { element: v.element } : {}),
});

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
  const d = raw as Record<string, unknown>;
  if (d["type"] === "kabiro-review-ready") {
    const p = readyInput.safeParse(d);
    return p.success ? { type: "ready", documentId: p.data.documentId, page: p.data.page } : null;
  }
  if (d["type"] === "kabiro-review-cancel") return { type: "cancel" };
  if (d["type"] === "kabiro-review-open-feedback")
    return typeof d["documentId"] === "string" && typeof d["feedbackId"] === "string"
      ? { type: "open-feedback", documentId: d["documentId"], feedbackId: d["feedbackId"] }
      : null;
  if (d["type"] === "kabiro-review-selection") {
    const p = selectionInput.safeParse(d);
    return p.success ? { type: "selection", payload: p.data } : null;
  }
  return null;
}

type ComposerPosition = { x: number; y: number };
export type ReviewLoadState =
  { kind: "loading" } | { kind: "failed" } | { kind: "loaded"; view: VisualReview };
export type ComposerPhase =
  | { kind: "closed"; position: ComposerPosition; capture?: PanelReviewCapture | undefined }
  | { kind: "marking"; position: ComposerPosition; capture: PanelReviewCapture }
  | { kind: "open"; position: ComposerPosition; capture?: PanelReviewCapture | undefined };
export type RecordingMediaState =
  | { kind: "loading"; playhead: number; duration: number; ratio: number }
  | { kind: "ready"; paused: boolean; playhead: number; duration: number; ratio: number }
  | { kind: "failed"; playhead: number; duration: number; ratio: number };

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

export type DiffLine = {
  readonly kind: "add" | "del" | "context" | "meta";
  readonly content: string;
  readonly oldLine?: number | undefined;
  readonly newLine?: number | undefined;
};
type DiffHunk = {
  readonly header: string;
  readonly context: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly DiffLine[];
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;
const PREAMBLE_RE =
  /^(?:diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|rename |similarity )/;
const EXTENSION_LANGUAGE: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  py: "python",
  go: "go",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
};

export function parseUnifiedPatch(patch: string): DiffHunk[] {
  if (!patch.trim()) return [];
  const rawLines = patch.split("\n");
  const hunks: Array<DiffHunk & { lines: DiffLine[] }> = [];
  let current: (DiffHunk & { lines: DiffLine[] }) | null = null;
  let [oldLine, newLine] = [0, 0];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    if (i === rawLines.length - 1 && raw === "") continue;
    const match = HUNK_HEADER_RE.exec(raw);
    if (match) {
      [oldLine, newLine] = [Number(match[1]), Number(match[2])];
      current = {
        header: raw,
        context: (match[3] ?? "").trim(),
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      if (PREAMBLE_RE.test(raw)) continue;
      [oldLine, newLine] = [1, 1];
      current = { header: "", context: "", oldStart: 1, newStart: 1, lines: [] };
      hunks.push(current);
    }
    if (raw.startsWith("+"))
      current.lines.push({ kind: "add", content: raw.slice(1), newLine: newLine++ });
    else if (raw.startsWith("-"))
      current.lines.push({ kind: "del", content: raw.slice(1), oldLine: oldLine++ });
    else if (raw.startsWith("\\")) current.lines.push({ kind: "meta", content: raw });
    else
      current.lines.push({
        kind: "context",
        content: raw.startsWith(" ") ? raw.slice(1) : raw,
        oldLine: oldLine++,
        newLine: newLine++,
      });
  }
  return hunks;
}

export const formatCodeCommentBody = (filename: string, text: string, line?: number) =>
  `\`${line ? `${filename}:L${line}` : filename}\`: ${text}`;

export function codeLanguageForPath(filename: string): string | undefined {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot >= 0 && dot < base.length - 1
    ? EXTENSION_LANGUAGE[base.slice(dot + 1).toLowerCase()]
    : undefined;
}
