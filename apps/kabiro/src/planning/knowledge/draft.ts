import { z } from "zod";
import { withoutRepeatedTitle } from "#domain/knowledge";
import { type TranslationKey, t } from "../../app/i18n/client";
import { readLocalDraft } from "../local-draft";
import type { KnowledgeGeneration, KnowledgePageOutline, WikiFailureCode } from "./contracts";

export const defaultExpandedKeys = (
  pages: readonly Pick<KnowledgePageOutline, "id" | "parentId">[],
) => {
  const parents = new Set(pages.flatMap((p) => (p.parentId ? [p.parentId] : [])));
  return [
    "wiki",
    ...pages.filter((p) => p.parentId === null && parents.has(p.id)).map((p) => p.id),
  ];
};

const formatPhase = (
  state: KnowledgeGeneration["state"],
  published: number,
  p: KnowledgeGeneration["progress"],
) => {
  if (state === "pending") return t("knowledge.wikiProgressQueued");
  if (p?.phase === "planning") return t("knowledge.wikiProgressPlanning");
  if (p?.phase === "writing" && p.topicsTotal > 0)
    return t("knowledge.wikiProgressWriting", {
      position: Math.min(p.topicsDone + 1, p.topicsTotal),
      total: p.topicsTotal,
      topicSuffix: p.currentTopic ? `: ${p.currentTopic}` : "",
    });
  if (p?.phase === "publishing")
    return p.topicsTotal > 0
      ? t("knowledge.wikiProgressPublishingTopic", {
          position: Math.min(p.topicsDone + 1, p.topicsTotal),
          total: p.topicsTotal,
        })
      : t("knowledge.wikiProgressPublishing");
  if (p?.phase === "done") return t("knowledge.wikiProgressFinishing");
  return t(published === 0 ? "knowledge.wikiProgressReading" : "knowledge.wikiProgressRemaining");
};

export function wikiGenerationProgress(
  generation: Pick<KnowledgeGeneration, "state" | "pageCount" | "progress">,
  elapsedMs?: number,
) {
  const published = generation.pageCount ?? 0;
  const p = generation.progress;
  const running = generation.state === "running";
  const mins = elapsedMs !== undefined ? Math.floor(Math.max(0, elapsedMs) / 60_000) : undefined;
  const elapsed =
    mins === undefined
      ? ""
      : mins < 1
        ? t("knowledge.wikiElapsedUnderMinute")
        : mins === 1
          ? t("knowledge.wikiElapsedOneMinute")
          : t("knowledge.wikiElapsedMinutes", { count: mins });
  return [
    formatPhase(generation.state, published, p),
    running && published > 0
      ? published === 1
        ? t("knowledge.wikiProgressPagesOne")
        : t("knowledge.wikiProgressPagesOther", { count: published })
      : "",
    running && elapsed ? t("knowledge.wikiProgressRunningFor", { elapsed }) : "",
    p?.phase !== "done" ? t("knowledge.wikiProgressEstimate") : "",
  ]
    .filter(Boolean)
    .join(" ");
}

const FAILURE_I18N: Readonly<Record<WikiFailureCode, TranslationKey>> = {
  "auth-or-model": "knowledge.wikiFailureModelUnavailable",
  source: "knowledge.wikiFailureSourceRead",
  conflict: "knowledge.wikiFailureHumanEditConflict",
  failed: "knowledge.wikiFailureUnsupportedUpdate",
};

export const localizeWikiGenerationFailure = (failure: string): string => {
  const key = FAILURE_I18N[failure.trim() as WikiFailureCode];
  return key ? t(key) : failure;
};

export type PageSnapshot = { id: string; version: number; title: string; body: string };
export type KnowledgeDraft = { base: PageSnapshot; title: string; body: string; conflict: boolean };

export const acknowledgeDraft = (cur: KnowledgeDraft, saved: PageSnapshot): KnowledgeDraft =>
  cur.base.id !== saved.id || cur.base.version > saved.version
    ? cur
    : { ...cur, base: saved, conflict: false };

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

export function reconcileDraft(draft: KnowledgeDraft, next: PageSnapshot): KnowledgeDraft {
  const hydrate = next.version === draft.base.version && draft.base.body === "" && next.body !== "";
  if (draft.base.id !== next.id || (next.version <= draft.base.version && !hydrate)) return draft;
  if (!draftDirty(draft)) return draftFrom(next);
  return hydrate ? { ...draft, base: next } : { ...draft, conflict: true };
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
