import { diffChars } from "diff";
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

function validateWikiPage(
  page: WikiGenerationOutput["pages"][number],
  ctx: {
    pagesById: ReadonlyMap<string, WikiPageSnapshot>;
    activeSlugs: ReadonlySet<string>;
    allSlugs: ReadonlySet<string>;
    slugs: Set<string>;
    ids: Set<string>;
    outputNodes: ReadonlyArray<{ id: string; parentId: string | null }>;
    readPaths: ReadonlySet<string>;
  },
) {
  if (ctx.slugs.has(page.slug) || (page.id && ctx.ids.has(page.id)))
    throw new Error("Wiki update repeats a page");
  ctx.slugs.add(page.slug);
  if (page.id) {
    ctx.ids.add(page.id);
    const cur = ctx.pagesById.get(page.id);
    if (cur?.state !== "active") throw new Error("Wiki update references an unavailable page");
    if (cur.slug !== page.slug || page.parentSlug !== null)
      throw new Error("Wiki updates cannot change human organization");
  } else if (ctx.allSlugs.has(page.slug)) {
    throw new Error("Wiki update duplicates an existing or archived page");
  }
  if (!page.sources.length || page.sources.some((p) => !ctx.readPaths.has(p)))
    throw new Error("Wiki update must cite sources actually read");
  if (!page.parentSlug) return;
  if (
    !ctx.outputNodes.some((n) => n.id === page.parentSlug) &&
    !ctx.activeSlugs.has(page.parentSlug)
  )
    throw new Error("Wiki parent is unavailable");
  if (hasParentCycle(ctx.outputNodes, page.slug, page.parentSlug))
    throw new Error("Wiki update contains a parent cycle");
}

export function validateWikiGeneration(
  output: WikiGenerationOutput,
  pages: readonly WikiPageSnapshot[],
  readPaths: ReadonlySet<string>,
) {
  const ctx = {
    pagesById: new Map(pages.map((p) => [p.id, p])),
    activeSlugs: new Set(pages.filter((p) => p.state === "active").map((p) => p.slug)),
    allSlugs: new Set(pages.map((p) => p.slug)),
    slugs: new Set<string>(),
    ids: new Set<string>(),
    outputNodes: output.pages.map((p) => ({ id: p.slug, parentId: p.parentSlug })),
    readPaths,
  };
  for (const page of output.pages) validateWikiPage(page, ctx);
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

type Edit = { start: number; end: number; text: string };
const editsOverlap = (a: Edit, b: Edit) =>
  a.start === a.end || b.start === b.end
    ? a.start <= b.end && b.start <= a.end
    : a.start < b.end && b.start < a.end;

function edits(base: string, next: string): Edit[] {
  const changes = diffChars(base, next, { timeout: 100, maxEditLength: 10_000 });
  if (!changes) return [{ start: 0, end: base.length, text: next }];
  const result: Edit[] = [];
  let offset = 0;
  let pending: Edit | undefined;
  for (const ch of changes) {
    if (!ch.added && !ch.removed) {
      if (pending) result.push(pending);
      pending = undefined;
      offset += ch.value.length;
      continue;
    }
    pending ??= { start: offset, end: offset, text: "" };
    if (ch.removed) pending.end = offset += ch.value.length;
    else pending.text += ch.value;
  }
  if (pending) result.push(pending);
  return result;
}

export function mergeDocumentText(base: string, local: string, remote: string) {
  if (local === remote || remote === base) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };
  const ours = edits(base, local);
  const combined = [...ours];
  for (const next of edits(base, remote)) {
    if (ours.some((o) => o.start === next.start && o.end === next.end && o.text === next.text))
      continue;
    if (ours.some((o) => editsOverlap(o, next))) return { text: local, conflict: true };
    combined.push(next);
  }
  let text = base;
  for (const edit of combined.sort((a, b) => b.start - a.start))
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return { text, conflict: false };
}

const isParagraphSlice = (text: string, idx: number, len: number) =>
  (idx === 0 || text.slice(0, idx).endsWith("\n\n")) &&
  (idx + len === text.length || text.slice(idx + len).startsWith("\n\n"));

export function mergeGeneratedDocument(base: string, human: string, generated: string) {
  const conflict = () => ({ body: human, generatedBody: base, conflict: true });
  const result = (body: string, generatedBody: string) =>
    !body.length || !generatedBody.length || body.length > 120_000 || generatedBody.length > 120_000
      ? conflict()
      : { body, generatedBody, conflict: false };
  if (human === base) return result(generated, generated);
  const start = human.indexOf(base);
  if (
    base.length &&
    start >= 0 &&
    start === human.lastIndexOf(base) &&
    isParagraphSlice(human, start, base.length)
  ) {
    const [before, after] = [human.slice(0, start), human.slice(start + base.length)];
    let next = generated;
    for (const block of [before.replace(/\n+$/, ""), after.replace(/^\n+/, "")]) {
      if (!block) continue;
      const idx = next.indexOf(block);
      if (idx >= 0 && isParagraphSlice(next, idx, block.length))
        next = (next.slice(0, idx) + next.slice(idx + block.length)).trim();
    }
    next = next.trim();
    return result(before + next + after, next);
  }
  const merged = mergeDocumentText(base, human, generated);
  if (merged.conflict) return conflict();
  const baseline = mergeDocumentText(human, base, generated);
  return baseline.conflict ? conflict() : result(merged.text, baseline.text);
}

export function withoutRepeatedTitle(body: string, title: string) {
  const heading = /^\s*#{1,6}\s+(.+?)[ \t]*#*[ \t]*(?:\n|$)/.exec(body);
  return heading?.[1]?.trim() === title.trim()
    ? body.slice(heading[0].length).replace(/^\n+/, "")
    : body;
}
