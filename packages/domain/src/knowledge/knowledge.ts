import { z } from "zod";
import { nonEmpty, posInt, trimmed } from "../schema-primitives";

export const knowledgePageInput = z.strictObject({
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
