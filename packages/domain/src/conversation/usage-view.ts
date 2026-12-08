import { z } from "zod";
import { decimalInt, isoTimestamp, nonNegInt } from "../schema-primitives";
import { executionPolicy } from "./execution-policy";
import { usagePurpose } from "./usage";

const decision = z.object({
  allowed: z.boolean(),
  warning: z.boolean(),
  reason: z.string().nullable(),
  scope: z.uuid().nullable(),
  knownNanoUSD: decimalInt,
  incomplete: z.boolean(),
  reset: isoTimestamp.nullable(),
});
const usageSummary = z.object({
  provider: z.string(),
  model: z.string(),
  purpose: usagePurpose,
  knownNanoUSD: decimalInt,
  incomplete: z.boolean(),
  steps: nonNegInt,
  input: decimalInt,
  output: decimalInt,
  cacheRead: decimalInt,
  cacheWrite: decimalInt,
});
export const usageSettingsView = z.object({
  projectAgentTotal: z.object({ knownNanoUSD: decimalInt, incomplete: z.boolean() }),
  kabiro: executionPolicy,
  project: executionPolicy.nullable(),
  effective: executionPolicy,
  timezone: z.string(),
  version: nonNegInt,
  canEdit: z.boolean(),
  allowed: z.boolean(),
  reason: z.string().nullable(),
  scopes: z.array(decision),
  summary: z.array(usageSummary),
  detailScope: z.enum(["kabiro", "project", "own"]),
  allocation: z.object({ sandboxes: nonNegInt, cpuMilli: nonNegInt, memoryMiB: nonNegInt }),
});
export type UsageSettingsView = z.infer<typeof usageSettingsView>;

export const currentComputeView = z.object({
  hasMore: z.boolean(),
  observations: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      startedAt: isoTimestamp,
      status: z.enum(["available", "stale", "unavailable", "forbidden"]),
      timestamp: isoTimestamp.nullable(),
      cpuMilli: z.number().nonnegative().nullable(),
      memoryMiB: z.number().nonnegative().nullable(),
    }),
  ),
});
