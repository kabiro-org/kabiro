import { z } from "zod";
import { knowledgePageInput } from "./knowledge";

export const wikiGenerationOutput = z
  .object({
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
  })
  .strict();

export const wikiGenerationProgress = z
  .object({
    phase: z.enum(["planning", "writing", "publishing", "done"]),
    topicsTotal: z.number().int().min(0).max(100),
    topicsDone: z.number().int().min(0).max(100),
    currentTopic: z.string().max(200).nullable(),
    stats: z
      .object({
        modelSteps: z.number().int().min(0),
        toolRounds: z.number().int().min(0),
        pausedMs: z.number().int().min(0),
      })
      .strict()
      .optional(),
  })
  .strict();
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

type GeneratedWikiPage = WikiGenerationOutput["pages"][number];

function validatePageIdentity(
  page: GeneratedWikiPage,
  pages: readonly WikiPageSnapshot[],
  ids: Set<string>,
) {
  if (page.id) {
    ids.add(page.id);
    const current = pages.find((item) => item.id === page.id);
    if (current?.state !== "active") throw new Error("Wiki update references an unavailable page");
    if (current.slug !== page.slug || page.parentSlug !== null)
      throw new Error("Wiki updates cannot change human organization");
    return;
  }
  if (pages.some((current) => current.slug === page.slug))
    throw new Error("Wiki update duplicates an existing or archived page");
}

function validatePageParent(
  page: GeneratedWikiPage,
  outputPages: readonly GeneratedWikiPage[],
  pages: readonly WikiPageSnapshot[],
) {
  if (!page.parentSlug) return;
  const existsInOutput = outputPages.some((parent) => parent.slug === page.parentSlug);
  const existsActive = pages.some(
    (parent) => parent.state === "active" && parent.slug === page.parentSlug,
  );
  if (!existsInOutput && !existsActive) throw new Error("Wiki parent is unavailable");

  let parent: string | null = page.parentSlug;
  const visited = new Set([page.slug]);
  while (parent) {
    if (visited.has(parent)) throw new Error("Wiki update contains a parent cycle");
    visited.add(parent);
    parent = outputPages.find((candidate) => candidate.slug === parent)?.parentSlug ?? null;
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
    validatePageIdentity(page, pages, ids);
    if (!page.sources.length || page.sources.some((path) => !readPaths.has(path)))
      throw new Error("Wiki update must cite sources actually read");
    validatePageParent(page, output.pages, pages);
  }
}
