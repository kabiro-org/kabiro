import { z } from "zod";
import {
  type CandidateReviewResult,
  type ReviewFeedback,
  reviewRegion,
  type VisualReview,
} from "#domain/review";

type Scenario = VisualReview["scenarios"][number];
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

export const reviewMediaURL = (changeID: string, mediaID: string, thumb = false) =>
  `/api/changes/${changeID}/review/media/${mediaID}${thumb ? "?thumb=1" : ""}`;

export function resolveInitialScenarioId(scenarios: readonly Scenario[]): string {
  const failed = scenarios.find((s) => s.status === "failed");
  if (failed) return failed.id;
  return scenarios[0]?.id ?? "";
}

export function stepScenarioId(
  scenarios: readonly Scenario[],
  currentId: string,
  delta: -1 | 1,
): string {
  if (!scenarios.length) return "";
  const idx = scenarios.findIndex((s) => s.id === currentId);
  const next = idx < 0 ? 0 : (idx + delta + scenarios.length) % scenarios.length;
  return scenarios[next]?.id ?? "";
}

export type EvidenceStagePresentation =
  "deck" | "stale-deck" | "live-progress" | "preview" | "collapsed";

export function resolveEvidencePresentation({
  evidenceCurrent,
  capturing,
  scenarios,
  hasLivePreview,
}: {
  evidenceCurrent?: boolean | undefined;
  capturing?: boolean | undefined;
  scenarios: readonly Scenario[];
  hasLivePreview: boolean;
}): EvidenceStagePresentation {
  if (capturing || scenarios.some((s) => s.status === null)) return "live-progress";
  if (scenarios.length > 0) return evidenceCurrent === false ? "stale-deck" : "deck";
  return hasLivePreview ? "preview" : "collapsed";
}

export const defaultReviewStageTab = (
  presentation: EvidenceStagePresentation,
  hasLivePreview: boolean,
): "evidence" | "preview" =>
  presentation === "preview" && hasLivePreview ? "preview" : "evidence";

export type PanelReviewCapture = {
  id: string;
  documentId?: string;
  selector?: string;
  context:
    | { source: "evidence"; scenarioId: string; mediaId: string; phase: "before" | "after" }
    | { source: "preview"; attemptId: string };
  page: string;
  element?: string;
  region?: z.infer<typeof reviewRegion>;
};

export const buildFeedbackAnnotation = (frozen: PanelReviewCapture): Record<string, unknown> => ({
  source: frozen.context.source,
  page: frozen.page,
  ...(frozen.context.source === "evidence"
    ? {
        scenarioId: frozen.context.scenarioId,
        mediaId: frozen.context.mediaId,
        phase: frozen.context.phase,
      }
    : {
        attemptId: frozen.context.attemptId,
        ...(frozen.documentId ? { documentId: frozen.documentId } : {}),
        ...(frozen.selector ? { selector: frozen.selector } : {}),
      }),
  ...(frozen.region ? { region: frozen.region } : {}),
  ...(frozen.element ? { element: frozen.element } : {}),
});

export const isFeedbackJumpable = (item: ReviewFeedback, view: VisualReview | undefined) => {
  const a = item.annotation;
  return a?.source === "evidence" && Boolean(view?.scenarios.some((s) => s.id === a.scenarioId));
};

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
