import { z } from "zod";
import { trimmed } from "../schema-primitives";

export const requirementContentInput = z.strictObject({
  summary: trimmed(10_000),
  acceptanceCriteria: z.array(trimmed(2_000)).min(1).max(100),
  nonGoals: z.array(trimmed(2_000)).max(100).default([]),
});
export type RequirementContent = z.infer<typeof requirementContentInput>;
