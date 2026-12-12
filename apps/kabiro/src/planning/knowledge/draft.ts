import { mergeDocumentText, withoutRepeatedTitle } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import type { KnowledgeGeneration, KnowledgePageOutline } from "./contracts";

export function defaultExpandedKeys(
  pages: readonly Pick<KnowledgePageOutline, "id" | "parentId">[],
): string[] {
  const parents = new Set<string>();
  for (const page of pages) {
    if (page.parentId) parents.add(page.parentId);
  }
  const keys = ["wiki"];
  for (const page of pages) {
    if (page.parentId === null && parents.has(page.id)) keys.push(page.id);
  }
  return keys;
}

export function wikiElapsed(milliseconds: number) {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  if (minutes < 1) return t("knowledge.wikiElapsedUnderMinute");
  return minutes === 1
    ? t("knowledge.wikiElapsedOneMinute")
    : t("knowledge.wikiElapsedMinutes", { count: minutes });
}

// Describes only what Kabiro has recorded. Elapsed time is measured by the viewer.
export function wikiGenerationProgress(
  generation: Pick<KnowledgeGeneration, "state" | "pageCount" | "progress">,
  elapsedMilliseconds?: number,
) {
  const published = generation.pageCount ?? 0;
  const progress = generation.progress;
  const parts: string[] = [];
  if (generation.state === "pending") parts.push(t("knowledge.wikiProgressQueued"));
  else if (progress?.phase === "planning") parts.push(t("knowledge.wikiProgressPlanning"));
  else if (progress?.phase === "writing" && progress.topicsTotal > 0) {
    const position = Math.min(progress.topicsDone + 1, progress.topicsTotal);
    parts.push(
      t("knowledge.wikiProgressWriting", {
        position,
        total: progress.topicsTotal,
        topicSuffix: progress.currentTopic ? `: ${progress.currentTopic}` : "",
      }),
    );
  } else if (progress?.phase === "publishing")
    parts.push(
      progress.topicsTotal > 0
        ? t("knowledge.wikiProgressPublishingTopic", {
            position: Math.min(progress.topicsDone + 1, progress.topicsTotal),
            total: progress.topicsTotal,
          })
        : t("knowledge.wikiProgressPublishing"),
    );
  else if (progress?.phase === "done") parts.push(t("knowledge.wikiProgressFinishing"));
  else if (published === 0) parts.push(t("knowledge.wikiProgressReading"));
  else parts.push(t("knowledge.wikiProgressRemaining"));
  if (generation.state === "running" && published > 0)
    parts.push(
      published === 1
        ? t("knowledge.wikiProgressPagesOne")
        : t("knowledge.wikiProgressPagesOther", { count: published }),
    );
  if (generation.state === "running" && elapsedMilliseconds !== undefined)
    parts.push(
      t("knowledge.wikiProgressRunningFor", { elapsed: wikiElapsed(elapsedMilliseconds) }),
    );
  if (progress?.phase !== "done") parts.push(t("knowledge.wikiProgressEstimate"));
  return parts.join(" ");
}

const WIKI_GENERATION_FAILURE_KEYS = {
  "A Wiki update overlaps human edits. That page was not overwritten. Review its text before retrying.":
    "knowledge.wikiFailureHumanEditConflict",
  "The Wiki result did not match its required format. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureStructuredFormat",
  "The Wiki plan did not cover essential reader guidance. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureTopicCoverage",
  "The Wiki topic plan contains invalid or repeated topics or references. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureTopicPlan",
  "A Wiki draft did not pass source and quality checks. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureTopicQuality",
  "Wiki research cited source it had not inspected. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureSourceEvidence",
  "The Wiki update reached its configured model execution bounds. No additional provider request was started. Saved pages are retained.":
    "knowledge.wikiFailureExecutionBounds",
  "The Wiki provider could not complete its request because of a server error. Kabiro did not automatically repeat the request. Saved pages are retained.":
    "knowledge.wikiFailureProviderServerError",
  "The Wiki provider rejected its configured credentials. Check the model connection. Saved pages are retained.":
    "knowledge.wikiFailureInvalidCredentials",
  "The Wiki model is not available on the configured connection or access was refused. Saved pages are retained.":
    "knowledge.wikiFailureModelDenied",
  "The Wiki provider rate limit was reached. Saved pages are retained. Retry the update when capacity is available.":
    "knowledge.wikiFailureRateLimited",
  "The Wiki provider rejected the request for the configured model. Check the model connection and selected model. Saved pages are retained.":
    "knowledge.wikiFailureUnsupportedRequest",
  "Wiki model is unavailable. Check Project settings and retry.":
    "knowledge.wikiFailureModelUnavailable",
  "Wiki source could not be read at this revision. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureSourceRead",
  "The Wiki model could not finish a supported update. Saved pages are retained; retry the update.":
    "knowledge.wikiFailureUnsupportedUpdate",
  "Wiki source changed during the update. Saved pages are retained; a fresh update will follow.":
    "knowledge.wikiFailureSourceChanged",
  "The Wiki update could not be saved. Current pages are retained; retry the update.":
    "knowledge.wikiFailureSaveFailed",
  "Wiki changed repeatedly during the update. Saved content is retained; retry when edits settle.":
    "knowledge.wikiFailureRepeatedConflict",
} as const;

export function localizeWikiGenerationFailure(failure: string): string {
  const key =
    WIKI_GENERATION_FAILURE_KEYS[failure.trim() as keyof typeof WIKI_GENERATION_FAILURE_KEYS];
  return key ? t(key) : failure;
}

export type PageSnapshot = { id: string; version: number; title: string; body: string };
export type KnowledgeDraft = { base: PageSnapshot; title: string; body: string; conflict: boolean };
export type KnowledgeSubmission = {
  kind: "save" | "restore";
  draft: KnowledgeDraft;
  target: PageSnapshot;
};

/** Advance the saved base without discarding work made after submission. */
export function acknowledgeDraft(
  current: KnowledgeDraft,
  submission: KnowledgeSubmission,
  saved: PageSnapshot,
): KnowledgeDraft {
  if (current.base.id !== saved.id || current.base.version > saved.version) return current;
  return {
    ...current,
    base: saved,
    title:
      submission.kind === "restore" && current.title === submission.draft.title
        ? saved.title
        : current.title,
    body:
      submission.kind === "restore" && current.body === submission.draft.body
        ? saved.body
        : current.body,
    conflict: false,
  };
}
export function pageSnapshot(page: {
  id: string;
  version: number;
  title: string;
  currentRevision?: { readonly body: string } | undefined;
}): PageSnapshot {
  return {
    id: page.id,
    version: page.version,
    title: page.title,
    body: withoutRepeatedTitle(page.currentRevision?.body ?? "", page.title),
  };
}
export function draftFrom(base: PageSnapshot): KnowledgeDraft {
  return { base, title: base.title, body: base.body, conflict: false };
}
export function draftDirty(draft: KnowledgeDraft) {
  return draft.title !== draft.base.title || draft.body !== draft.base.body;
}
export function reconcileDraft(draft: KnowledgeDraft, next: PageSnapshot): KnowledgeDraft {
  const sameVersionHydration =
    next.version === draft.base.version && draft.base.body === "" && next.body !== "";
  if (draft.base.id !== next.id || (next.version <= draft.base.version && !sameVersionHydration))
    return draft;
  const title = mergeDocumentText(draft.base.title, draft.title, next.title);
  const body = mergeDocumentText(draft.base.body, draft.body, next.body);
  if (title.conflict || body.conflict) return { ...draft, conflict: true };
  return { base: next, title: title.text, body: body.text, conflict: false };
}
export function readDraft(
  key: string,
  storage: Pick<Storage, "getItem">,
): KnowledgeDraft | undefined {
  try {
    const value: unknown = JSON.parse(storage.getItem(`wiki-draft:${key}`) ?? "null");
    if (
      !value ||
      typeof value !== "object" ||
      !("base" in value) ||
      !("title" in value) ||
      !("body" in value)
    )
      return;
    const base = value.base;
    if (
      !base ||
      typeof base !== "object" ||
      !("id" in base) ||
      !("version" in base) ||
      !("title" in base) ||
      !("body" in base)
    )
      return;
    if (
      typeof base.id !== "string" ||
      typeof base.version !== "number" ||
      !Number.isInteger(base.version) ||
      base.version < 1 ||
      typeof base.title !== "string" ||
      typeof base.body !== "string" ||
      base.body.length > 120_000 ||
      base.title.length > 200 ||
      typeof value.title !== "string" ||
      typeof value.body !== "string" ||
      value.body.length > 120_000 ||
      value.title.length > 200
    )
      return;
    return {
      base: { id: base.id, version: base.version, title: base.title, body: base.body },
      title: value.title,
      body: value.body,
      conflict: false,
    };
  } catch {
    return;
  }
}
