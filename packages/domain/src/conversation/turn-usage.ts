import { z } from "zod";
import { isoTimestamp, safeNonNegInt } from "../schema-primitives";

const count = safeNonNegInt.nullable();
export const turnUsageInput = z.object({
  source: z.enum(["mastra-provider", "opencode-provider", "unavailable"]),
  coverage: z.enum(["complete", "partial", "unavailable"]),
  inputTokens: count,
  outputTokens: count,
  reasoningTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  observedAt: isoTimestamp.nullable(),
});
export type TurnUsage = z.infer<typeof turnUsageInput>;

export const unavailableTurnUsage = (): TurnUsage => ({
  source: "unavailable",
  coverage: "unavailable",
  inputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  observedAt: null,
});
