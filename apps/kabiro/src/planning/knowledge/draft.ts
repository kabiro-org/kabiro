import { z } from "zod";
import { withoutRepeatedTitle } from "#domain/knowledge";
import type { DocumentSnapshot } from "../document-draft";
import { readLocalDraft } from "../local-draft";
import type { KnowledgePageOutline } from "./contracts";

export type WikiDocValue = { title: string; body: string };
export type WikiDocBase = { id: string; version: number };
export type WikiDocSnapshot = DocumentSnapshot<WikiDocValue, WikiDocBase>;

export const defaultExpandedKeys = (
  pages: readonly Pick<KnowledgePageOutline, "id" | "parentId">[],
) => {
  const parents = new Set(pages.flatMap((p) => (p.parentId ? [p.parentId] : [])));
  return [
    "wiki",
    ...pages.filter((p) => p.parentId === null && parents.has(p.id)).map((p) => p.id),
  ];
};

export const pageSnapshot = (page: {
  id: string;
  version: number;
  title: string;
  body: string;
}): WikiDocSnapshot => ({
  base: { id: page.id, version: page.version },
  value: { title: page.title, body: withoutRepeatedTitle(page.body, page.title) },
});

const storedDraftSchema = z.object({
  base: z.object({ id: z.string(), version: z.number().int().min(1) }),
  value: z.object({ title: z.string().max(200), body: z.string().max(120_000) }),
});

export const readDraft = (
  key: string,
  storage?: Pick<Storage, "getItem">,
): WikiDocSnapshot | undefined =>
  readLocalDraft(
    `wiki-draft:${key}`,
    (raw) => {
      const parsed = storedDraftSchema.safeParse(raw);
      return parsed.success ? parsed.data : undefined;
    },
    storage,
  );
