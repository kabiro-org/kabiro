import { z } from "zod";
import type { PlanningKnowledgePageOutline } from "../board/contracts";

const codeReference = z
  .object({
    commitSha: z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/),
    path: z.string().min(1).max(1000),
  })
  .strict();
export const codeReadInput = codeReference.extend({
  startLine: z.number().int().min(1).max(100000).default(1),
  lineCount: z.number().int().min(1).max(160).default(80),
});
export const codeReadResult = codeReadInput.extend({
  body: z.string().max(16000),
  truncated: z.boolean(),
  nextStartLine: z.number().int().positive().nullable().optional(),
  totalLines: z.number().int().nonnegative().optional(),
  url: z.url(),
});

export type KnowledgePageOutline = PlanningKnowledgePageOutline;

export type RepositoryDocument = {
  path: string;
  title: string;
  sha: string;
  size: number;
};

export type OpenRepositoryDocument = {
  path: string;
  title: string;
  body: string;
  blobSha: string;
  commitSha: string;
};

export type KnowledgeSearchResult = {
  id: string;
  kind: "page" | "document";
  title: string;
  path: string;
  snippet: string;
};
