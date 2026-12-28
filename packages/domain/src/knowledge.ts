import { z } from "zod";
import { hasParentCycle, nonEmpty, posInt, trimmed } from "./schema-primitives";

export const knowledgeIcons = [
  "knowledge",
  "home",
  "ticket",
  "ide",
  "preview",
  "settings",
] as const;

export const knowledgeEditInput = z.strictObject({
  expectedVersion: posInt,
  title: trimmed(200),
  body: nonEmpty(120_000),
});

export const knowledgeCreateInput = z.strictObject({
  projectId: z.uuid(),
  title: trimmed(200),
  body: z.string().max(120_000).default(""),
  parentId: z.uuid().nullable().optional(),
  icon: z.enum(knowledgeIcons).optional(),
});

const pageMetaBase = { projectId: z.uuid(), pageId: z.uuid() };
export const moveKnowledgePageInput = z.object({
  ...pageMetaBase,
  parentId: z.uuid().nullable(),
  beforeId: z.uuid().nullable(),
});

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

export function withoutRepeatedTitle(body: string, title: string) {
  const heading = /^\s*#{1,6}\s+(.+?)[ \t]*#*[ \t]*(?:\n|$)/.exec(body);
  return heading?.[1]?.trim() === title.trim()
    ? body.slice(heading[0].length).replace(/^\n+/, "")
    : body;
}
