import { z } from "zod";
import { nonNegInt, trimmed } from "../schema-primitives";

export const researchSource = z.enum(["knowledge", "ticket", "epic"]);
export const projectSearchInput = z.strictObject({
  query: trimmed(500),
  source: researchSource.optional(),
});
export const projectReadInput = z.strictObject({
  source: researchSource,
  id: z.uuid(),
  offset: nonNegInt.max(2_000_000).default(0),
  expectedVersion: nonNegInt.optional(),
});
