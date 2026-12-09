import { hasParentCycle, nonEmpty, nonNegInt, posInt, trimmed } from "./schema-primitives";
import { diffChars } from "diff";
import { z } from "zod";

const knowledgePageInput = z.strictObject({
  title: trimmed(200),
  slug: trimmed(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  body: nonEmpty(120_000),
  sources: z.array(nonEmpty(500)).max(64),
});

export const knowledgeEditInput = z.strictObject({
  expectedVersion: posInt,
  title: trimmed(200),
  body: nonEmpty(120_000),
});

export const wikiGenerationOutput = z.strictObject({
  pages: z
    .array(
      knowledgePageInput
        .extend({
          id: z.uuid().nullable(),
          parentSlug: z
            .string()
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
            .nullable(),
        })
        .strict(),
    )
    .max(12),
});

export const wikiGenerationProgress = z.strictObject({
  phase: z.enum(["planning", "writing", "publishing", "done"]),
  topicsTotal: nonNegInt.max(100),
  topicsDone: nonNegInt.max(100),
  currentTopic: z.string().max(200).nullable(),
  stats: z
    .strictObject({ modelSteps: nonNegInt, toolRounds: nonNegInt, pausedMs: nonNegInt })
    .optional(),
});

export type WikiGenerationProgress = z.infer<typeof wikiGenerationProgress>;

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

export type WikiGenerationOutput = z.infer<typeof wikiGenerationOutput>;

function validatePageParent(
  page: WikiGenerationOutput["pages"][number],
  outputPages: readonly WikiGenerationOutput["pages"][number][],
  pages: readonly WikiPageSnapshot[],
) {
  if (!page.parentSlug) return;
  const exists =
    outputPages.some((p) => p.slug === page.parentSlug) ||
    pages.some((p) => p.state === "active" && p.slug === page.parentSlug);
  if (!exists) throw new Error("Wiki parent is unavailable");
  let parent: string | null = page.parentSlug;
  const visited = new Set([page.slug]);
  while (parent) {
    if (visited.has(parent)) throw new Error("Wiki update contains a parent cycle");
    visited.add(parent);
    parent = outputPages.find((c) => c.slug === parent)?.parentSlug ?? null;
  }
}

export function validateWikiGeneration(
  output: WikiGenerationOutput,
  pages: readonly WikiPageSnapshot[],
  readPaths: ReadonlySet<string>,
) {
  const slugs = new Set<string>();
  const ids = new Set<string>();
  for (const page of output.pages) {
    if (slugs.has(page.slug) || (page.id && ids.has(page.id)))
      throw new Error("Wiki update repeats a page");
    slugs.add(page.slug);
    if (page.id) {
      ids.add(page.id);
      const current = pages.find((item) => item.id === page.id);
      if (current?.state !== "active")
        throw new Error("Wiki update references an unavailable page");
      if (current.slug !== page.slug || page.parentSlug !== null)
        throw new Error("Wiki updates cannot change human organization");
    } else if (pages.some((current) => current.slug === page.slug)) {
      throw new Error("Wiki update duplicates an existing or archived page");
    }
    if (!page.sources.length || page.sources.some((path) => !readPaths.has(path)))
      throw new Error("Wiki update must cite sources actually read");
    validatePageParent(page, output.pages, pages);
  }
}

const stopwords: Record<string, readonly string[]> = {
  de: "der die das und ist nicht mit für von den wird auf ein eine zu im bei oder als auch".split(
    " ",
  ),
  en: "the and is not with for of to in on this that are be or as it from by an".split(" "),
};

/**
 * The language the Project's own documentation is written in, when it is clearly German or
 * English. Anything else returns undefined and agents match the repository's documentation.
 */
export function documentationLanguage(samples: readonly string[]): "de" | "en" | undefined {
  const words = samples
    .join("\n")
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, " ")
    .match(/[a-zäöüß]+/g);
  if (!words || words.length < 40) return undefined;
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const score = (lang: string) =>
    (stopwords[lang] ?? []).reduce((total, word) => total + (counts.get(word) ?? 0), 0);
  const [german, english] = [score("de"), score("en")];
  return german > english * 1.5 ? "de" : english > german * 1.5 ? "en" : undefined;
}

export const knowledgeIcons = [
  "knowledge",
  "home",
  "ticket",
  "ide",
  "preview",
  "settings",
] as const;

const pageMetaBase = {
  projectId: z.uuid(),
  pageId: z.uuid(),
  expectedMetadataVersion: posInt,
};

export const moveKnowledgePageInput = z.object({
  ...pageMetaBase,
  parentId: z.uuid().nullable(),
  beforeId: z.uuid().nullable(),
});

export const knowledgePageIconInput = z.object({
  ...pageMetaBase,
  icon: z.enum(knowledgeIcons),
});

export type KnowledgeNode = {
  id: string;
  parentId?: string | null | undefined;
  sortOrder: number;
  title: string;
};

export const pageParentWouldCycle = (
  pages: readonly KnowledgeNode[],
  id: string,
  parentId: string | null,
) => hasParentCycle(pages, id, parentId);

export function pageSiblings<T extends KnowledgeNode>(
  pages: readonly T[],
  parentId: string | null,
) {
  return pages
    .filter((page) => (page.parentId ?? null) === parentId)
    .sort(
      (a, b) =>
        a.sortOrder - b.sortOrder || a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
    );
}

/** The returned order is shared by optimistic and authoritative planning mutations. */
export function movePageOrder(
  pages: readonly KnowledgeNode[],
  id: string,
  parentId: string | null,
  beforeId: string | null,
) {
  if (!pages.some((page) => page.id === id)) throw new Error("Wiki page not found");
  if (parentId && !pages.some((page) => page.id === parentId))
    throw new Error("Parent page not found");
  if (pageParentWouldCycle(pages, id, parentId))
    throw new Error("Wiki pages cannot contain a cycle");
  const siblings = pageSiblings(pages, parentId).filter((page) => page.id !== id);
  const index =
    beforeId === null ? siblings.length : siblings.findIndex((page) => page.id === beforeId);
  if (index < 0 || beforeId === id) throw new Error("Move target is not a sibling");
  const ids = siblings.map((page) => page.id);
  ids.splice(index, 0, id);
  return ids;
}

type Edit = { start: number; end: number; text: string };

function edits(base: string, next: string): Edit[] {
  const changes = diffChars(base, next, { timeout: 100, maxEditLength: 10_000 });
  if (!changes) return [{ start: 0, end: base.length, text: next }];
  const result: Edit[] = [];
  let offset = 0;
  let pending: Edit | undefined;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      if (pending) result.push(pending);
      pending = undefined;
      offset += change.value.length;
    } else {
      pending ??= { start: offset, end: offset, text: "" };
      if (change.removed) {
        offset += change.value.length;
        pending.end = offset;
      } else pending.text += change.value;
    }
  }
  if (pending) result.push(pending);
  return result;
}

/** Character offsets, not headings, identify changes. Ambiguity retains the local draft. */
export function mergeDocumentText(base: string, local: string, remote: string) {
  if (local === remote || remote === base) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };
  const ours = edits(base, local);
  const theirs = edits(base, remote);
  const combined = [...ours];
  for (const next of theirs) {
    let duplicate = false;
    for (const own of ours) {
      if (own.start === next.start && own.end === next.end && own.text === next.text) {
        duplicate = true;
        break;
      }
      const intersects =
        own.start === own.end || next.start === next.end
          ? own.start <= next.end && next.start <= own.end
          : own.start < next.end && next.start < own.end;
      if (intersects) return { text: local, conflict: true };
    }
    if (!duplicate) combined.push(next);
  }
  let text = base;
  for (const edit of combined.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return { text, conflict: false };
}

/** Keep the human edit separate from the next generated baseline, not just today's visible text. */
export function mergeGeneratedDocument(base: string, human: string, generated: string) {
  const conflict = () => ({ body: human, generatedBody: base, conflict: true });
  const result = (body: string, generatedBody: string) =>
    !body.length || !generatedBody.length || body.length > 120_000 || generatedBody.length > 120_000
      ? conflict()
      : { body, generatedBody, conflict: false };
  if (human === base) return result(generated, generated);

  const start = human.indexOf(base);
  if (base.length && start >= 0 && start === human.lastIndexOf(base)) {
    const before = human.slice(0, start);
    const after = human.slice(start + base.length);
    // Notes outside the generated document do not overlap a rewritten first/last
    // paragraph. Character merging alone treats their boundary offsets as conflicts.
    if ((!before || before.endsWith("\n\n")) && (!after || after.startsWith("\n\n"))) {
      let next = generated;
      for (const block of [before.replace(/\n+$/, ""), after.replace(/^\n+/, "")]) {
        if (!block) continue;
        const index = next.indexOf(block);
        if (
          index >= 0 &&
          (index === 0 || next.slice(0, index).endsWith("\n\n")) &&
          (index + block.length === next.length ||
            next.slice(index + block.length).startsWith("\n\n"))
        )
          next = (next.slice(0, index) + next.slice(index + block.length)).trim();
      }
      next = next.trim();
      return result(before + next + after, next);
    }
  }
  const merged = mergeDocumentText(base, human, generated);
  if (merged.conflict) return conflict();
  // The writer may already have repeated the human edit. Undo that edit only in
  // the stored generated baseline, so the next generation still sees its owner.
  const baseline = mergeDocumentText(human, base, generated);
  if (baseline.conflict) return conflict();
  return result(merged.text, baseline.text);
}

export function withoutRepeatedTitle(body: string, title: string) {
  const heading = /^\s*#{1,6}\s+(.+?)[ \t]*#*[ \t]*(?:\n|$)/.exec(body);
  return heading?.[1]?.trim() === title.trim()
    ? body.slice(heading[0].length).replace(/^\n+/, "")
    : body;
}
