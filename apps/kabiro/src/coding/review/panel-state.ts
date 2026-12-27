import { createSignal } from "solid-js";
import { z } from "zod";
import {
  type CandidateReviewResult,
  type ReviewFeedback,
  reviewRegion,
  type VisualReview,
} from "#domain/review";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../shared/change-effect";

type Scenario = VisualReview["scenarios"][number];
const SPEEDS = [0.75, 1, 1.5, 2] as const;
export type ReviewPlaybackSpeed = (typeof SPEEDS)[number];
const STANDARD_UNAVAILABLE = new Set([
  "QA recording unavailable. App observations and review results are separate.",
  "Recording interrupted. App observations and QA results are retained separately.",
  "Recording interrupted. No App actions were repeated.",
  "Recording interrupted. Review results are separate.",
]);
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
  createChangeEffect(source, (blob) => {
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

export function resolveRecordingNotice(r: VisualReview["recording"] | undefined) {
  if (!r || r.state === "complete") return undefined;
  if (r.state === "deleted") return t("workspace.recordingEmptyDeleted");
  if (r.state === "recording" || r.state === "intended")
    return t("workspace.recordingEmptyCapturing");
  if (r.state === "unavailable")
    return !r.reason || STANDARD_UNAVAILABLE.has(r.reason)
      ? t("workspace.recordingEmptyUnavailable")
      : r.reason;
  return undefined;
}

export function reviewTime(seconds: number, precise = false) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const v = Math.floor(safe);
  const h = Math.floor(v / 3600);
  const clock = `${h ? `${h}:` : ""}${String(Math.floor(v / 60) % 60).padStart(h ? 2 : 1, "0")}:${String(v % 60).padStart(2, "0")}`;
  return precise ? `${clock}.${Math.floor(safe * 10) % 10}` : clock;
}

export const nextPlaybackSpeed = (current: ReviewPlaybackSpeed): ReviewPlaybackSpeed =>
  SPEEDS[(SPEEDS.indexOf(current) + 1) % SPEEDS.length] ?? 1;
export const timedScenarios = (scenarios: readonly Scenario[]) =>
  scenarios
    .filter((i) => i.observationKind !== "source" && i.hasRecordingPosition !== false)
    .toSorted((a, b) => a.startedMs - b.startedMs);
export const shouldPreservePausedScenario = (selected: Scenario | undefined, seconds: number) =>
  Boolean(
    selected &&
      (selected.observationKind === "source" ||
        selected.hasRecordingPosition === false ||
        Math.abs(selected.startedMs - seconds * 1000) <= 50),
  );

export function resolveInitialPlayheadSeconds(scenarios: VisualReview["scenarios"]): number {
  const timed = timedScenarios(scenarios);
  const failed = timed.find((s) => s.status === "failed");
  if (failed) return failed.startedMs / 1000;
  return timed[0] && timed[0].startedMs > 1000 ? timed[0].startedMs / 1000 : 0;
}

type ReviewStagePresentation = "video" | "live-progress" | "preview" | "collapsed";
export function resolveReviewStagePresentation({
  recording: r,
  scenarios,
  hasLivePreview,
}: {
  recording: VisualReview["recording"] | undefined;
  scenarios: VisualReview["scenarios"];
  hasLivePreview: boolean;
}): ReviewStagePresentation {
  if (r?.state === "complete") return "video";
  if (
    r?.state === "intended" ||
    r?.state === "recording" ||
    scenarios.some((s) => s.status === null)
  )
    return "live-progress";
  return (!r || r.state === "unavailable" || r.state === "deleted") && hasLivePreview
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

export interface ReviewCriterionItem {
  readonly index: number;
  readonly text: string;
  readonly status: "passed" | "failed" | "unverified";
  readonly evidence?: string | undefined;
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
  const byNum = new Map((reviewCriteria ?? []).map((e) => [e.criterion, e]));
  return acceptanceCriteria.map((text, idx) => {
    const m = byNum.get(idx + 1);
    return { index: idx + 1, text, status: m?.status ?? "unverified", evidence: m?.evidence };
  });
}

export type ReviewBridgeEvent =
  | { type: "ready"; documentId: string; page: string }
  | { type: "cancel" }
  | { type: "selection"; payload: z.infer<typeof selectionInput> };

export function parseReviewBridgeMessage(raw: unknown): ReviewBridgeEvent | null {
  if (!raw || typeof raw !== "object" || !("type" in raw)) return null;
  const d = raw as Record<string, unknown>;
  if (d["type"] === "kabiro-review-cancel") return { type: "cancel" };
  if (d["type"] === "kabiro-review-ready") {
    const p = readyInput.safeParse(d);
    return p.success ? { type: "ready", ...p.data } : null;
  }
  if (d["type"] === "kabiro-review-selection") {
    const p = selectionInput.safeParse(d);
    return p.success ? { type: "selection", payload: p.data } : null;
  }
  return null;
}

export const createPreviewCapture = (
  v: z.infer<typeof selectionInput>,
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

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;
const PREAMBLE_RE =
  /^(?:diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|rename |similarity )/;
const EXT_LANG: Record<string, string> = Object.fromEntries(
  "ts,tsx,mts,cts:typescript js,jsx,mjs,cjs:javascript json,jsonc:json sh,bash,zsh:bash css,scss:css html,htm:html xml,svg:xml yml,yaml:yaml py:python go:go sql:sql"
    .split(" ")
    .flatMap((pair) => {
      const [exts = "", lang = ""] = pair.split(":");
      return exts.split(",").map((e) => [e, lang] as const);
    }),
);

export function parseUnifiedPatch(patch: string): DiffHunk[] {
  if (!patch.trim()) return [];
  const rawLines = patch.split("\n");
  const hunks: Array<DiffHunk & { lines: DiffLine[] }> = [];
  let cur: (DiffHunk & { lines: DiffLine[] }) | null = null;
  let [oldLine, newLine] = [0, 0];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    if (i === rawLines.length - 1 && raw === "") continue;
    const m = HUNK_RE.exec(raw);
    if (m) {
      [oldLine, newLine] = [Number(m[1]), Number(m[2])];
      cur = {
        header: raw,
        context: (m[3] ?? "").trim(),
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      hunks.push(cur);
      continue;
    }
    if (!cur) {
      if (PREAMBLE_RE.test(raw)) continue;
      [oldLine, newLine] = [1, 1];
      cur = { header: "", context: "", oldStart: 1, newStart: 1, lines: [] };
      hunks.push(cur);
    }
    if (raw.startsWith("+"))
      cur.lines.push({ kind: "add", content: raw.slice(1), newLine: newLine++ });
    else if (raw.startsWith("-"))
      cur.lines.push({ kind: "del", content: raw.slice(1), oldLine: oldLine++ });
    else if (raw.startsWith("\\")) cur.lines.push({ kind: "meta", content: raw });
    else
      cur.lines.push({
        kind: "context",
        content: raw.startsWith(" ") ? raw.slice(1) : raw,
        oldLine: oldLine++,
        newLine: newLine++,
      });
  }
  return hunks;
}

export const codeLanguageForPath = (filename: string): string | undefined => {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot >= 0 && dot < base.length - 1
    ? EXT_LANG[base.slice(dot + 1).toLowerCase()]
    : undefined;
};
