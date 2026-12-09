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
  parts.push(t("knowledge.wikiProgressEstimate"));
  return parts.join(" ");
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
