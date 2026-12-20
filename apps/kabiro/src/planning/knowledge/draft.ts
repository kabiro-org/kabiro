import { z } from "zod";
import { withoutRepeatedTitle } from "#domain/knowledge";
import { type TranslationKey, t } from "../../app/i18n/client";
import { readLocalDraft } from "../local-draft";
import type { KnowledgeGeneration, KnowledgePageOutline, WikiFailureCode } from "./contracts";

export function defaultExpandedKeys(
  pages: readonly Pick<KnowledgePageOutline, "id" | "parentId">[],
): string[] {
  const parents = new Set(pages.flatMap((p) => (p.parentId ? [p.parentId] : [])));
  return [
    "wiki",
    ...pages.filter((p) => p.parentId === null && parents.has(p.id)).map((p) => p.id),
  ];
}

const wikiElapsed = (ms: number) => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  return minutes < 1
    ? t("knowledge.wikiElapsedUnderMinute")
    : minutes === 1
      ? t("knowledge.wikiElapsedOneMinute")
      : t("knowledge.wikiElapsedMinutes", { count: minutes });
};

export function wikiGenerationProgress(
  generation: Pick<KnowledgeGeneration, "state" | "pageCount" | "progress">,
  elapsedMilliseconds?: number,
) {
  const published = generation.pageCount ?? 0;
  const progress = generation.progress;
  const parts: string[] = [];
  if (generation.state === "pending") parts.push(t("knowledge.wikiProgressQueued"));
  else if (progress?.phase === "planning") parts.push(t("knowledge.wikiProgressPlanning"));
  else if (progress?.phase === "writing" && progress.topicsTotal > 0)
    parts.push(
      t("knowledge.wikiProgressWriting", {
        position: Math.min(progress.topicsDone + 1, progress.topicsTotal),
        total: progress.topicsTotal,
        topicSuffix: progress.currentTopic ? `: ${progress.currentTopic}` : "",
      }),
    );
  else if (progress?.phase === "publishing")
    parts.push(
      progress.topicsTotal > 0
        ? t("knowledge.wikiProgressPublishingTopic", {
            position: Math.min(progress.topicsDone + 1, progress.topicsTotal),
            total: progress.topicsTotal,
          })
        : t("knowledge.wikiProgressPublishing"),
    );
  else if (progress?.phase === "done") parts.push(t("knowledge.wikiProgressFinishing"));
  else
    parts.push(
      t(published === 0 ? "knowledge.wikiProgressReading" : "knowledge.wikiProgressRemaining"),
    );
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

const WIKI_FAILURE_I18N: Readonly<Record<WikiFailureCode, TranslationKey>> = {
  "auth-or-model": "knowledge.wikiFailureModelUnavailable",
  source: "knowledge.wikiFailureSourceRead",
  conflict: "knowledge.wikiFailureHumanEditConflict",
  failed: "knowledge.wikiFailureUnsupportedUpdate",
};

export const localizeWikiGenerationFailure = (failure: string): string => {
  const key = WIKI_FAILURE_I18N[failure.trim() as WikiFailureCode];
  return key ? t(key) : failure;
};

export type PageSnapshot = { id: string; version: number; title: string; body: string };
export type KnowledgeDraft = { base: PageSnapshot; title: string; body: string; conflict: boolean };

/** Advance the saved base without discarding work made after submission. */
export const acknowledgeDraft = (current: KnowledgeDraft, saved: PageSnapshot): KnowledgeDraft =>
  current.base.id !== saved.id || current.base.version > saved.version
    ? current
    : { ...current, base: saved, conflict: false };

export const pageSnapshot = (page: {
  id: string;
  version: number;
  title: string;
  currentRevision?: { readonly body: string } | undefined;
}): PageSnapshot => ({
  id: page.id,
  version: page.version,
  title: page.title,
  body: withoutRepeatedTitle(page.currentRevision?.body ?? "", page.title),
});

export const draftFrom = (base: PageSnapshot): KnowledgeDraft => ({
  base,
  title: base.title,
  body: base.body,
  conflict: false,
});

export const draftDirty = (draft: KnowledgeDraft) =>
  draft.title !== draft.base.title || draft.body !== draft.base.body;

/** Reconcile an incoming server snapshot against local edits: clean adopts, dirty flags conflict. */
export function reconcileDraft(draft: KnowledgeDraft, next: PageSnapshot): KnowledgeDraft {
  const sameVersionHydration =
    next.version === draft.base.version && draft.base.body === "" && next.body !== "";
  if (draft.base.id !== next.id || (next.version <= draft.base.version && !sameVersionHydration))
    return draft;
  if (!draftDirty(draft)) return draftFrom(next);
  return sameVersionHydration ? { ...draft, base: next } : { ...draft, conflict: true };
}

const storedDraftSchema = z.object({
  base: z.object({
    id: z.string(),
    version: z.number().int().min(1),
    title: z.string().max(200),
    body: z.string().max(120_000),
  }),
  title: z.string().max(200),
  body: z.string().max(120_000),
});

export const readDraft = (
  key: string,
  storage?: Pick<Storage, "getItem">,
): KnowledgeDraft | undefined =>
  readLocalDraft(
    `wiki-draft:${key}`,
    (raw) => {
      const parsed = storedDraftSchema.safeParse(raw);
      return parsed.success ? { ...parsed.data, conflict: false } : undefined;
    },
    storage,
  );
