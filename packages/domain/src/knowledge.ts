import { z } from "zod";
import { hasParentCycle, nonEmpty, posInt, trimmed } from "./schema-primitives";

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const knowledgeIcons = [
  "knowledge",
  "home",
  "ticket",
  "ide",
  "preview",
  "settings",
] as const;
export type KnowledgeIcon = (typeof knowledgeIcons)[number];
export const knowledgeEditInput = z.strictObject({
  expectedVersion: posInt,
  title: trimmed(200),
  body: nonEmpty(120_000),
});

export const wikiGenerationOutput = z.strictObject({
  pages: z
    .array(
      z.strictObject({
        title: trimmed(200),
        slug: trimmed(160).regex(slugPattern),
        body: nonEmpty(120_000),
        sources: z.array(nonEmpty(500)).max(64),
        id: z.uuid().nullable(),
        parentSlug: z.string().regex(slugPattern).nullable(),
        icon: z.enum(knowledgeIcons).optional(),
      }),
    )
    .max(12),
});
export type WikiGenerationOutput = z.infer<typeof wikiGenerationOutput>;

export type WikiGenerationProgress = {
  phase: "planning" | "writing" | "publishing" | "done";
  topicsTotal: number;
  topicsDone: number;
  currentTopic: string | null;
  stats?: { modelSteps: number; toolRounds: number; pausedMs: number };
};
export type WikiPageSnapshot = {
  id: string;
  slug: string;
  title: string;
  body: string;
  version: number;
  revisionId: string | null;
  parentId: string | null;
  state: string;
  citations: Array<{ path: string; commitSha: string }>;
};

function validateWikiParent(
  slug: string,
  parentSlug: string | null,
  outputNodes: ReadonlyArray<{ id: string; parentId: string | null }>,
  activeSlugs: ReadonlySet<string>,
) {
  if (!parentSlug) return;
  if (!outputNodes.some((n) => n.id === parentSlug) && !activeSlugs.has(parentSlug))
    throw new Error("Wiki parent is unavailable");
  if (hasParentCycle(outputNodes, slug, parentSlug))
    throw new Error("Wiki update contains a parent cycle");
}

export function validateWikiGeneration(
  output: WikiGenerationOutput,
  pages: readonly WikiPageSnapshot[],
  readPaths: ReadonlySet<string>,
) {
  const pagesById = new Map(pages.map((p) => [p.id, p]));
  const activeSlugs = new Set(pages.filter((p) => p.state === "active").map((p) => p.slug));
  const allSlugs = new Set(pages.map((p) => p.slug));
  const outputNodes = output.pages.map((p) => ({ id: p.slug, parentId: p.parentSlug }));
  const [slugs, ids] = [new Set<string>(), new Set<string>()];
  for (const page of output.pages) {
    if (slugs.has(page.slug) || (page.id && ids.has(page.id)))
      throw new Error("Wiki update repeats a page");
    slugs.add(page.slug);
    if (page.id) {
      ids.add(page.id);
      const cur = pagesById.get(page.id);
      if (cur?.state !== "active") throw new Error("Wiki update references an unavailable page");
      if (cur.slug !== page.slug || page.parentSlug !== null)
        throw new Error("Wiki updates cannot change human organization");
    } else if (allSlugs.has(page.slug)) {
      throw new Error("Wiki update duplicates an existing or archived page");
    }
    if (!page.sources.length || page.sources.some((p) => !readPaths.has(p)))
      throw new Error("Wiki update must cite sources actually read");
    validateWikiParent(page.slug, page.parentSlug, outputNodes, activeSlugs);
  }
}

const DE_WORDS = new Set(
  "der die das und ist nicht mit für von den wird auf ein eine zu im bei oder als auch".split(" "),
);
const EN_WORDS = new Set(
  "the and is not with for of to in on this that are be or as it from by an".split(" "),
);

export function documentationLanguage(samples: readonly string[]): "de" | "en" | undefined {
  const words = samples
    .join("\n")
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, " ")
    .match(/[a-zäöüß]+/g);
  if (!words || words.length < 40) return undefined;
  let [de, en] = [0, 0];
  for (const w of words) {
    if (DE_WORDS.has(w)) de += 1;
    if (EN_WORDS.has(w)) en += 1;
  }
  return de > en * 1.5 ? "de" : en > de * 1.5 ? "en" : undefined;
}

const pageMetaBase = { projectId: z.uuid(), pageId: z.uuid(), expectedVersion: posInt };
export const moveKnowledgePageInput = z.object({
  ...pageMetaBase,
  parentId: z.uuid().nullable(),
  beforeId: z.uuid().nullable(),
});
export const knowledgePageIconInput = z.object({ ...pageMetaBase, icon: z.enum(knowledgeIcons) });

type KnowledgeNode = {
  id: string;
  parentId?: string | null | undefined;
  sortOrder: number;
  title: string;
};
export const pageSiblings = <T extends KnowledgeNode>(
  pages: readonly T[],
  parentId: string | null,
) =>
  pages
    .filter((p) => (p.parentId ?? null) === parentId)
    .sort(
      (a, b) =>
        a.sortOrder - b.sortOrder || a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
    );

export function movePageOrder(
  pages: readonly KnowledgeNode[],
  id: string,
  parentId: string | null,
  beforeId: string | null,
) {
  if (!pages.some((p) => p.id === id)) throw new Error("Wiki page not found");
  if (parentId && !pages.some((p) => p.id === parentId)) throw new Error("Parent page not found");
  if (hasParentCycle(pages, id, parentId)) throw new Error("Wiki pages cannot contain a cycle");
  const siblings = pageSiblings(pages, parentId).filter((p) => p.id !== id);
  const index = beforeId === null ? siblings.length : siblings.findIndex((p) => p.id === beforeId);
  if (index < 0 || beforeId === id) throw new Error("Move target is not a sibling");
  const ids = siblings.map((p) => p.id);
  ids.splice(index, 0, id);
  return ids;
}

export function mergeGeneratedDocument(base: string, human: string, generated: string) {
  if (human !== base || !generated.length || generated.length > 120_000)
    return { body: human, generatedBody: base, conflict: true };
  return { body: generated, generatedBody: generated, conflict: false };
}

export function withoutRepeatedTitle(body: string, title: string) {
  const heading = /^\s*#{1,6}\s+(.+?)[ \t]*#*[ \t]*(?:\n|$)/.exec(body);
  return heading?.[1]?.trim() === title.trim()
    ? body.slice(heading[0].length).replace(/^\n+/, "")
    : body;
}
