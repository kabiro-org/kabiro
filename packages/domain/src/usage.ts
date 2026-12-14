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

const price = z.number().finite().nonnegative().max(1_000_000).nullable();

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

const CAPPED_USAGE_PURPOSES = [
  "coding",
  "requirements",
  "wiki",
  "setup",
  "research",
  "learning",
] as const satisfies readonly UsagePurpose[];

const USER_ATTRIBUTED_USAGE_PURPOSES = [
  "coding",
  "requirements",
  "wiki",
  "setup",
] as const satisfies readonly UsagePurpose[];

const CAPPED_SET: ReadonlySet<UsagePurpose> = new Set(CAPPED_USAGE_PURPOSES);
const USER_ATTRIBUTED_SET: ReadonlySet<UsagePurpose> = new Set(USER_ATTRIBUTED_USAGE_PURPOSES);

export const isCappedUsagePurpose = (purpose: UsagePurpose): boolean => CAPPED_SET.has(purpose);
export const isUserAttributedUsagePurpose = (purpose: UsagePurpose): boolean =>
  USER_ATTRIBUTED_SET.has(purpose);

// Billing buckets are disjoint. Reasoning is a detail of output, not another charge.
export const usageCounters = z.object({
  input: nullableCount,
  output: nullableCount,
  cacheRead: nullableCount,
  cacheWrite: nullableCount,
  reasoning: nullableCount,
});

export type UsageCounters = z.infer<typeof usageCounters>;

export const usageRate = z
  .object({
    provider: nonEmpty(100),
    model: nonEmpty(200),
    source: z.enum(["catalogue", "contract"]),
    fetchedAt: isoTimestamp,
    tiers: z
      .array(
        z.object({
          above: safeNonNegInt,
          input: price,
          output: price,
          cacheRead: price,
          cacheWrite: price,
        }),
      )
      .min(1)
      .max(8),
  })
  .superRefine((value, context) => {
    if (
      value.tiers[0]?.above !== 0 ||
      value.tiers.some((tier, i) => i > 0 && tier.above <= (value.tiers[i - 1]?.above ?? 0))
    )
      context.addIssue({
        code: "custom",
        message: "Rates need a base tier and ascending context thresholds",
      });
  });

export type UsageRate = z.infer<typeof usageRate>;

export const unknownCounters = (): UsageCounters => ({
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  reasoning: null,
});

export function estimateUsage(counters: UsageCounters, rate: UsageRate | null) {
  const fields = ["input", "output", "cacheRead", "cacheWrite"] as const;
  const context = [counters.input, counters.cacheRead, counters.cacheWrite];
  const contextSize = context.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const tier = rate?.tiers.findLast((t) => contextSize > t.above || t.above === 0);
  if (!tier || (rate && rate.tiers.length > 1 && context.some((v) => v === null)))
    return { nanoUSD: null, knownNanoUSD: "0", complete: false };
  let known = 0n;
  let complete = true;
  for (const field of fields) {
    const tokens = counters[field];
    const cost = tier[field];
    if (tokens === null || (tokens > 0 && cost === null)) {
      complete = false;
      continue;
    }
    // Rates are USD per million tokens. Round each observed bucket up to a nanodollar.
    const scaled = BigInt(Math.round((cost ?? 0) * 1_000_000_000));
    known += (BigInt(tokens) * scaled + 999_999n) / 1_000_000n;
  }
  return { nanoUSD: complete ? known.toString() : null, knownNanoUSD: known.toString(), complete };
}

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

const allowance = z.number().finite().nonnegative();
const MAX_SPENDING_USD = 10_000_000;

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
  spendingUSD: allowance.max(MAX_SPENDING_USD).nullable().default(null),
  defaultUserUSD: allowance.max(MAX_SPENDING_USD).nullable().default(null),
  sandboxes: nonNegInt.max(256).nullable().default(null),
  cpuMilli: nonNegInt.max(1_000_000).nullable().default(null),
  memoryMiB: nonNegInt.max(10_000_000).nullable().default(null),
  computeTier: computeTier.default("small"),
  overcommitPercent: z.int().min(100).max(300).default(150),
  egressHosts: egressHostsList,
});

export type ExecutionPolicy = z.output<typeof executionPolicy>;

export const defaultExecutionPolicy = (): ExecutionPolicy => executionPolicy.parse({});

/**
 * Safely parses stored JSONB `execution_policy` rows, migrating legacy
 * `codingUSD` -> `spendingUSD` and dropping retired `finishPercent`.
 */
export function parseStoredExecutionPolicy(raw: unknown): ExecutionPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultExecutionPolicy();
  const record = raw as Record<string, unknown>;
  const { codingUSD, finishPercent: _retired, ...rest } = record;
  const normalized =
    "spendingUSD" in rest
      ? rest
      : {
          ...rest,
          ...(codingUSD !== undefined ? { spendingUSD: codingUSD } : {}),
        };
  return executionPolicy.parse(normalized);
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

export const spendingCapOverride = z
  .discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("unlimited") }),
    z.strictObject({ mode: z.literal("usd"), usd: allowance.max(MAX_SPENDING_USD) }),
  ])
  .nullable();

export type SpendingCapOverride = z.infer<typeof spendingCapOverride>;

export type MemberSpendingCapRecord = {
  readonly version: number;
  readonly cap: SpendingCapOverride;
  readonly updatedBy: string;
  readonly updatedAt: string;
};

export const spendingCapOverrideCommand = z.strictObject({
  commandID: z.uuid(),
  version: nonNegInt,
  userID: z.uuid(),
  cap: spendingCapOverride,
});

export const usageMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM month format");

const usageDate = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "Use YYYY-MM-DD date format")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    if (!y || !m || !d) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, "Use a valid calendar date");

export const usageExportCommand = z.strictObject({
  projectID: z.uuid().nullable(),
  format: z.enum(["csv", "json"]),
  granularity: z.enum(["summary", "detailed"]),
  range: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("month"), month: usageMonth }),
    z.strictObject({ kind: z.literal("custom"), from: usageDate, to: usageDate }),
  ]),
  anonymizeDevelopers: z.boolean().default(false),
});

export type UsageExportResult = {
  readonly filename: string;
  readonly mimeType: "text/csv;charset=utf-8" | "application/json;charset=utf-8";
  readonly content: string;
  readonly rowCount: number;
  readonly truncated: boolean;
};

export function effectiveExecutionPolicy(kabiro: ExecutionPolicy, project: ExecutionPolicy | null) {
  const min = (a: number | null, b: number | null) =>
    a === null ? b : b === null ? a : Math.min(a, b);
  return {
    spendingUSD: min(kabiro.spendingUSD, project?.spendingUSD ?? null),
    // Project per-member defaults are independent of Installation defaultUserUSD so
    // developers freely split their global allowance across projects unless a PM sets one.
    defaultUserUSD: project?.defaultUserUSD ?? null,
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

export function validExecutionPolicy(policy: ExecutionPolicy): boolean {
  return (
    policy.defaultUserUSD === null ||
    policy.spendingUSD === null ||
    policy.defaultUserUSD <= policy.spendingUSD
  );
}

export function tighterExecutionPolicy(kabiro: ExecutionPolicy, project: ExecutionPolicy) {
  if (!validExecutionPolicy(project)) return false;
  const effectiveProjectTotal =
    kabiro.spendingUSD === null
      ? project.spendingUSD
      : project.spendingUSD === null
        ? kabiro.spendingUSD
        : Math.min(kabiro.spendingUSD, project.spendingUSD);
  if (
    project.defaultUserUSD !== null &&
    effectiveProjectTotal !== null &&
    project.defaultUserUSD > effectiveProjectTotal
  )
    return false;
  const tierSize = computeTierResources(project.computeTier, "workspace");
  const tierWithinKabiroCaps =
    project.computeTier === "small" ||
    ((kabiro.cpuMilli === null || tierSize.cpuMilli <= kabiro.cpuMilli) &&
      (kabiro.memoryMiB === null || tierSize.memoryMiB <= kabiro.memoryMiB));
  return (
    (["spendingUSD", "sandboxes", "cpuMilli", "memoryMiB"] as const).every(
      (key) => project[key] === null || kabiro[key] === null || project[key] <= kabiro[key],
    ) &&
    project.overcommitPercent <= kabiro.overcommitPercent &&
    tierWithinKabiroCaps
  );
}

export function resolveEffectiveMemberCap(
  defaultUserUSD: number | null,
  override: SpendingCapOverride,
): number | null {
  if (override === null) return defaultUserUSD;
  if (override.mode === "unlimited") return null;
  return override.usd;
}

export function validateMemberCapOverride(
  totalCapUSD: number | null,
  override: SpendingCapOverride,
): boolean {
  if (override === null || override.mode === "unlimited") return true;
  return totalCapUSD === null || override.usd <= totalCapUSD;
}

export type SpendingCapScope = "installation" | "installation-user" | "project" | "project-member";

export function spendingDecision(input: {
  capUSD: number | null;
  knownNanoUSD: bigint;
  unknown: boolean;
}) {
  const { capUSD, knownNanoUSD } = input;
  if (capUSD === null) return { allowed: true, warning: false, reason: null };
  const threshold = BigInt(Math.round(capUSD * 1_000_000_000));
  const reason = knownNanoUSD >= threshold ? ("spending-budget-used" as const) : null;
  return {
    allowed: reason === null,
    warning: knownNanoUSD * 100n >= threshold * 80n,
    reason,
  };
}

export type UsageScopeDecision = {
  kind: SpendingCapScope;
  allowed: boolean;
  warning: boolean;
  reason: string | null;
  scope: string | null;
  capUSD: number | null;
  knownNanoUSD: string;
  incomplete: boolean;
  reset: string | null;
};

type UsageTokenTotals = {
  knownNanoUSD: string;
  incomplete: boolean;
  steps: number;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
};

type UsageSpendSplit = {
  codingNanoUSD: string;
  agentNanoUSD: string;
};

export type UsageSummaryRow = UsageTokenTotals & {
  provider: string;
  model: string;
  purpose: UsagePurpose;
};

export type UsageProjectBreakdownRow = UsageTokenTotals &
  UsageSpendSplit & {
    projectID: string;
    projectName: string;
    projectSlug: string;
    effectiveCapUSD: number | null;
    warning: boolean;
    blocked: boolean;
  };

export type UsageDeveloperBreakdownRow = UsageTokenTotals &
  UsageSpendSplit & {
    kind: "user" | "automated";
    userID: string | null;
    name: string;
    email: string | null;
    active: boolean;
    formerMember: boolean;
    capOverride: SpendingCapOverride;
    capVersion: number;
    effectiveCapUSD: number | null;
    warning: boolean;
    blocked: boolean;
  };

export type UsageSettingsView = {
  selectedMonth: string;
  currentMonth: string;
  availableMonths: string[];
  isCurrentMonth: boolean;
  totalSpend: UsageSpendSplit & {
    knownNanoUSD: string;
    incomplete: boolean;
  };
  kabiro: ExecutionPolicy;
  project: ExecutionPolicy | null;
  effective: ExecutionPolicy;
  timezone: string;
  version: number;
  canEdit: boolean;
  canExport: boolean;
  allowed: boolean;
  reason: string | null;
  blockingKind: SpendingCapScope | null;
  scopes: UsageScopeDecision[];
  projects: UsageProjectBreakdownRow[];
  developers: UsageDeveloperBreakdownRow[];
  summary: UsageSummaryRow[];
  detailScope: "kabiro" | "project" | "own";
  allocation: { sandboxes: number; cpuMilli: number; memoryMiB: number };
};

type SpendingScopeSummary = {
  usedNanoUSD: string;
  capUSD: number | null;
  warning: boolean;
  blocked: boolean;
};

export type SpendingStatusView = {
  allowed: boolean;
  warning: boolean;
  blockingKind: SpendingCapScope | null;
  warningKind: SpendingCapScope | null;
  reset: string | null;
  personal: SpendingScopeSummary | null;
  projectMember: SpendingScopeSummary | null;
  project: SpendingScopeSummary | null;
  installationBlocked: boolean;
  installationWarning: boolean;
};
