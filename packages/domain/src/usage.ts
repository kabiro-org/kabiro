import { z } from "zod";
import { isoTimestamp, nonEmpty, nonNegInt, safeNonNegInt } from "./schema-primitives";

const nullableCount = safeNonNegInt.nullable();

export const turnUsageInput = z.object({
  source: z.enum(["mastra-provider", "opencode-provider", "unavailable"]),
  coverage: z.enum(["complete", "partial", "unavailable"]),
  inputTokens: nullableCount,
  outputTokens: nullableCount,
  reasoningTokens: nullableCount,
  cacheReadTokens: nullableCount,
  cacheWriteTokens: nullableCount,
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

export const usagePurpose = z.enum([
  "coding",
  "research",
  "requirements",
  "wiki",
  "setup",
  "probe",
  "learning",
]);

export type UsagePurpose = z.infer<typeof usagePurpose>;

// Token counters are disjoint. Reasoning is a detail of output.
export const usageCounters = z.object({
  input: nullableCount,
  output: nullableCount,
  cacheRead: nullableCount,
  cacheWrite: nullableCount,
  reasoning: nullableCount,
});

export type UsageCounters = z.infer<typeof usageCounters>;

export const unknownCounters = (): UsageCounters => ({
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  reasoning: null,
});

const computeTier = z.enum(["small", "medium", "large"]);

export type ComputeTier = z.infer<typeof computeTier>;

type ComputeWorkloadKind = "workspace" | "browser" | "preview";

export type ComputeSize = { readonly cpuMilli: number; readonly memoryMiB: number };

const COMPUTE_TIER_RESOURCES: Readonly<
  Record<ComputeTier, Readonly<Record<ComputeWorkloadKind, ComputeSize>>>
> = {
  small: {
    workspace: { cpuMilli: 1000, memoryMiB: 1536 },
    browser: { cpuMilli: 1500, memoryMiB: 1536 },
    preview: { cpuMilli: 1000, memoryMiB: 1024 },
  },
  medium: {
    workspace: { cpuMilli: 2500, memoryMiB: 6144 },
    browser: { cpuMilli: 2000, memoryMiB: 2560 },
    preview: { cpuMilli: 1500, memoryMiB: 1536 },
  },
  large: {
    workspace: { cpuMilli: 4000, memoryMiB: 12288 },
    browser: { cpuMilli: 3000, memoryMiB: 4096 },
    preview: { cpuMilli: 2000, memoryMiB: 2560 },
  },
};

export const computeTierResources = (
  tier: ComputeTier,
  kind: ComputeWorkloadKind,
): ComputeSize => ({
  ...COMPUTE_TIER_RESOURCES[tier][kind],
});

const OOM_STEP_UP_LADDER: readonly ComputeSize[] = [
  { cpuMilli: 1000, memoryMiB: 1024 },
  { cpuMilli: 1500, memoryMiB: 1536 },
  { cpuMilli: 2000, memoryMiB: 2048 },
  { cpuMilli: 2500, memoryMiB: 3072 },
  { cpuMilli: 3000, memoryMiB: 4096 },
  { cpuMilli: 3000, memoryMiB: 6144 },
  { cpuMilli: 4000, memoryMiB: 8192 },
  { cpuMilli: 4000, memoryMiB: 12288 },
];

const TIER_OOM_CEILINGS: Readonly<Record<ComputeTier, ComputeSize>> = {
  small: { cpuMilli: 3000, memoryMiB: 4096 },
  medium: { cpuMilli: 4000, memoryMiB: 8192 },
  large: { cpuMilli: 4000, memoryMiB: 12288 },
};

export const tierOomCeiling = (tier: ComputeTier): ComputeSize => ({ ...TIER_OOM_CEILINGS[tier] });

export function nextOomStepUp(
  current: ComputeSize,
  ceiling?: Partial<ComputeSize>,
): ComputeSize | null {
  const step = OOM_STEP_UP_LADDER.find((s) => s.memoryMiB > current.memoryMiB);
  if (!step) return null;
  const candidate: ComputeSize = {
    cpuMilli: Math.min(Math.max(current.cpuMilli, step.cpuMilli), ceiling?.cpuMilli ?? 3000),
    memoryMiB: Math.min(step.memoryMiB, ceiling?.memoryMiB ?? 4096),
  };
  return candidate.memoryMiB > current.memoryMiB ? candidate : null;
}

export function effectiveComputeReservation(
  limits: ComputeSize,
  overcommitPercent: number,
  burstable: boolean,
): ComputeSize {
  if (!burstable || overcommitPercent <= 100) return { ...limits };
  return {
    cpuMilli: Math.max(250, Math.ceil((limits.cpuMilli * 100) / overcommitPercent)),
    memoryMiB: Math.max(256, Math.ceil((limits.memoryMiB * 100) / overcommitPercent)),
  };
}

const DNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ALPHABETIC_TLD = /\.[a-z]{2,63}$/;
const BLOCKED_EGRESS_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".svc",
  ".cluster.local",
  ".arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
] as const;

export function isAllowedEgressHostname(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (!value || value.length > 253) return false;
  if (!DNS_HOSTNAME.test(value) || !ALPHABETIC_TLD.test(value)) return false;
  if (value === "localhost" || value.includes(".svc.")) return false;
  if (BLOCKED_EGRESS_SUFFIXES.some((suffix) => value.endsWith(suffix))) return false;
  return true;
}

const egressHost = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .refine(
    isAllowedEgressHostname,
    "Use a public lowercase DNS hostname (for example cdn.contentful.com; no wildcards, IPs or cluster-internal hosts)",
  );

const egressHostsList = z
  .array(egressHost)
  .max(64)
  .transform((hosts) => [...new Set(hosts)])
  .default([]);

export const executionPolicy = z.strictObject({
  sandboxes: nonNegInt.max(256).nullable().default(null),
  cpuMilli: nonNegInt.max(1_000_000).nullable().default(null),
  memoryMiB: nonNegInt.max(10_000_000).nullable().default(null),
  computeTier: computeTier.default("small"),
  overcommitPercent: z.int().min(100).max(300).default(150),
  egressHosts: egressHostsList,
});

export type ExecutionPolicy = z.output<typeof executionPolicy>;

export const defaultExecutionPolicy = (): ExecutionPolicy => executionPolicy.parse({});

export function parseStoredExecutionPolicy(raw: unknown): ExecutionPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultExecutionPolicy();
  const {
    spendingUSD: _s,
    codingUSD: _c,
    finishPercent: _f,
    defaultUserUSD: _u,
    ...rest
  } = raw as Record<string, unknown>;
  return executionPolicy.parse(rest);
}

export const executionPolicyCommand = z.strictObject({
  commandID: z.uuid(),
  version: nonNegInt,
  policy: executionPolicy,
  timezone: nonEmpty(100)
    .optional()
    .refine((value) => {
      if (value === undefined) return true;
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "Use a valid installation timezone"),
});

export const usageMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM month format");

export function effectiveExecutionPolicy(kabiro: ExecutionPolicy, project: ExecutionPolicy | null) {
  const min = (a: number | null, b: number | null) =>
    a === null ? b : b === null ? a : Math.min(a, b);
  return {
    sandboxes: min(kabiro.sandboxes, project?.sandboxes ?? null),
    cpuMilli: min(kabiro.cpuMilli, project?.cpuMilli ?? null),
    memoryMiB: min(kabiro.memoryMiB, project?.memoryMiB ?? null),
    computeTier: project?.computeTier ?? kabiro.computeTier,
    overcommitPercent: Math.min(
      kabiro.overcommitPercent,
      project?.overcommitPercent ?? kabiro.overcommitPercent,
    ),
    egressHosts: [...new Set([...kabiro.egressHosts, ...(project?.egressHosts ?? [])])],
  } satisfies ExecutionPolicy;
}

export function tighterExecutionPolicy(kabiro: ExecutionPolicy, project: ExecutionPolicy) {
  const tierSize = computeTierResources(project.computeTier, "workspace");
  const tierWithinKabiroCaps =
    project.computeTier === "small" ||
    ((kabiro.cpuMilli === null || tierSize.cpuMilli <= kabiro.cpuMilli) &&
      (kabiro.memoryMiB === null || tierSize.memoryMiB <= kabiro.memoryMiB));
  return (
    (["sandboxes", "cpuMilli", "memoryMiB"] as const).every(
      (key) => project[key] === null || kabiro[key] === null || project[key] <= kabiro[key],
    ) &&
    project.overcommitPercent <= kabiro.overcommitPercent &&
    tierWithinKabiroCaps
  );
}

export type UsageSummaryRow = {
  provider: string;
  model: string;
  purpose: UsagePurpose;
  steps: number;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
};

export type UsageSettingsView = {
  selectedMonth: string;
  currentMonth: string;
  availableMonths: string[];
  isCurrentMonth: boolean;
  totalTokens: {
    input: string;
    output: string;
    cacheRead: string;
    cacheWrite: string;
    steps: number;
  };
  kabiro: ExecutionPolicy;
  project: ExecutionPolicy | null;
  effective: ExecutionPolicy;
  timezone: string;
  version: number;
  canEdit: boolean;
  summary: UsageSummaryRow[];
  detailScope: "kabiro" | "project" | "own";
  allocation: { sandboxes: number; cpuMilli: number; memoryMiB: number };
};
