import { z } from "zod";
import { nonEmpty, nonNegInt } from "./schema-primitives";

export type UsagePurpose = "coding" | "research" | "requirements";

export type UsageCounters = {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
};

export const unknownCounters = (): UsageCounters => ({
  input: null,
  output: null,
  cacheRead: null,
});

const modelPriceSchema = z.strictObject({
  input: z.number().min(0).max(10_000),
  output: z.number().min(0).max(10_000),
  cacheRead: z.number().min(0).max(10_000).optional(),
});

const modelPriceOverridesSchema = z.record(nonEmpty(200), modelPriceSchema);

export type RunReceipt = {
  costUsd: number | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
};

function formatRunDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

function formatCompactTokens(tokens: number): string {
  if (tokens < 1_000) return `${tokens} tok`;
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k tok`;
  return `${(tokens / 1_000_000).toFixed(2)}M tok`;
}

export function formatRunReceipt(receipt: RunReceipt | null | undefined): string | null {
  if (!receipt) return null;
  const totalTokens = receipt.inputTokens + receipt.outputTokens;
  if (totalTokens === 0 && receipt.durationMs === 0) return null;
  const parts: string[] = [];
  if (receipt.costUsd !== null && Number.isFinite(receipt.costUsd)) {
    const formatted =
      receipt.costUsd < 0.01 && receipt.costUsd > 0 ? "<$0.01" : `~$${receipt.costUsd.toFixed(2)}`;
    parts.push(formatted);
  }
  if (receipt.durationMs > 0) parts.push(formatRunDuration(receipt.durationMs));
  if (receipt.costUsd === null && totalTokens > 0) parts.push(formatCompactTokens(totalTokens));
  return parts.length ? parts.join(" · ") : null;
}

const computeTier = z.enum(["small", "medium", "large", "xlarge"]);
export type ComputeTier = z.infer<typeof computeTier>;
type ComputeWorkloadKind = "workspace" | "browser" | "preview";
export type ComputeSize = { readonly cpuMilli: number; readonly memoryMiB: number };

const COMPUTE_TIER_RESOURCES: Record<
  ComputeTier,
  Record<ComputeWorkloadKind, readonly [number, number]>
> = {
  small: { workspace: [1000, 1536], browser: [1500, 1536], preview: [1000, 1024] },
  medium: { workspace: [2500, 6144], browser: [2000, 2560], preview: [1500, 1536] },
  large: { workspace: [4000, 12288], browser: [3000, 4096], preview: [2000, 2560] },
  xlarge: { workspace: [8000, 24576], browser: [4000, 6144], preview: [3000, 4096] },
};

export const computeTierResources = (tier: ComputeTier, kind: ComputeWorkloadKind): ComputeSize => {
  const [cpuMilli, memoryMiB] = COMPUTE_TIER_RESOURCES[tier][kind];
  return { cpuMilli, memoryMiB };
};

const DNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const BLOCKED_EGRESS_SUFFIX_RE =
  /\.(?:localhost|local|localdomain|internal|svc|cluster\.local|arpa|lan|home|corp|intranet|private|nip\.io|sslip\.io|xip\.io)$/;

export function isAllowedEgressHostname(host: string): boolean {
  const v = host.trim().toLowerCase();
  return (
    Boolean(v) &&
    v.length <= 253 &&
    DNS_HOSTNAME.test(v) &&
    /\.[a-z]{2,63}$/.test(v) &&
    v !== "localhost" &&
    !v.includes(".svc.") &&
    !BLOCKED_EGRESS_SUFFIX_RE.test(v)
  );
}

const deliveryPolicy = z.enum(["standard", "human-approval", "four-eyes"]);
export type DeliveryPolicy = z.output<typeof deliveryPolicy>;

const DELIVERY_POLICY_RANK: Record<DeliveryPolicy, number> = {
  standard: 0,
  "human-approval": 1,
  "four-eyes": 2,
};

const usdCap = (max: number) =>
  z
    .number()
    .finite()
    .min(0.01)
    .max(max)
    .transform((value) => Math.round(value * 100) / 100)
    .nullable()
    .default(null);

const executionPolicy = z.strictObject({
  sandboxes: nonNegInt.max(256).nullable().default(null),
  monthlyTokens: z.number().int().min(1).max(100_000_000_000).nullable().default(null),
  monthlyUsd: usdCap(1_000_000),
  perRunTokens: z.number().int().min(1).max(10_000_000_000).nullable().default(null),
  perRunUsd: usdCap(100_000),
  deliveryPolicy: deliveryPolicy.default("standard"),
  computeTier: computeTier.default("small"),
  parallelBuilds: z.number().int().min(1).max(16).default(3),
  autoQueueLowBlastRadius: z.boolean().default(true),
  egressHosts: z
    .array(
      z
        .string()
        .transform((v) => v.trim().toLowerCase())
        .refine(
          isAllowedEgressHostname,
          "Use a public lowercase DNS hostname (for example cdn.contentful.com; no wildcards, IPs or cluster-internal hosts)",
        ),
    )
    .max(64)
    .transform((hosts) => [...new Set(hosts)])
    .default([]),
  modelPriceOverrides: modelPriceOverridesSchema.optional(),
});
export type ExecutionPolicy = z.output<typeof executionPolicy>;

export const defaultExecutionPolicy = (): ExecutionPolicy => executionPolicy.parse({});
export const parseStoredExecutionPolicy = (raw: unknown): ExecutionPolicy =>
  raw && typeof raw === "object" && !Array.isArray(raw)
    ? executionPolicy.parse(raw)
    : defaultExecutionPolicy();

const DEFAULT_PERSONAL_SANDBOX_POLICY: ExecutionPolicy = executionPolicy.parse({
  sandboxes: 2,
  monthlyTokens: 2_000_000,
  computeTier: "small",
  parallelBuilds: 1,
  autoQueueLowBlastRadius: false,
  egressHosts: [],
});

export const personalSandboxPolicy = z.strictObject({
  enabled: z.boolean().default(true),
  policy: executionPolicy.default(DEFAULT_PERSONAL_SANDBOX_POLICY),
});
export type PersonalSandboxPolicy = z.output<typeof personalSandboxPolicy>;
const defaultPersonalSandboxPolicy = (): PersonalSandboxPolicy => ({
  enabled: true,
  policy: { ...DEFAULT_PERSONAL_SANDBOX_POLICY, egressHosts: [] },
});
export const parseStoredPersonalSandboxPolicy = (raw: unknown): PersonalSandboxPolicy => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultPersonalSandboxPolicy();
  const parsed = personalSandboxPolicy.safeParse(raw);
  return parsed.success ? parsed.data : defaultPersonalSandboxPolicy();
};

export const executionPolicyCommand = z.strictObject({
  expectedVersion: z.number().int().min(0).optional(),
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

const tighterLimit = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

const isTighterOrEqual = (kabiro: number | null, project: number | null) =>
  project === null || kabiro === null || project <= kabiro;

export function effectiveExecutionPolicy(
  kabiro: ExecutionPolicy,
  project: ExecutionPolicy | null,
): ExecutionPolicy {
  const effectiveDeliveryPolicy =
    project &&
    DELIVERY_POLICY_RANK[project.deliveryPolicy] > DELIVERY_POLICY_RANK[kabiro.deliveryPolicy]
      ? project.deliveryPolicy
      : kabiro.deliveryPolicy;
  return {
    sandboxes: tighterLimit(kabiro.sandboxes, project?.sandboxes ?? null),
    monthlyTokens: tighterLimit(kabiro.monthlyTokens, project?.monthlyTokens ?? null),
    monthlyUsd: tighterLimit(kabiro.monthlyUsd, project?.monthlyUsd ?? null),
    perRunTokens: tighterLimit(kabiro.perRunTokens, project?.perRunTokens ?? null),
    perRunUsd: tighterLimit(kabiro.perRunUsd, project?.perRunUsd ?? null),
    deliveryPolicy: effectiveDeliveryPolicy,
    computeTier: project?.computeTier ?? kabiro.computeTier,
    parallelBuilds: project
      ? Math.min(kabiro.parallelBuilds, project.parallelBuilds)
      : kabiro.parallelBuilds,
    autoQueueLowBlastRadius:
      effectiveDeliveryPolicy === "standard" &&
      kabiro.autoQueueLowBlastRadius &&
      (project?.autoQueueLowBlastRadius ?? true),
    egressHosts: [...new Set([...kabiro.egressHosts, ...(project?.egressHosts ?? [])])],
    ...(kabiro.modelPriceOverrides ? { modelPriceOverrides: kabiro.modelPriceOverrides } : {}),
  };
}

export const tighterExecutionPolicy = (kabiro: ExecutionPolicy, project: ExecutionPolicy) =>
  isTighterOrEqual(kabiro.sandboxes, project.sandboxes) &&
  isTighterOrEqual(kabiro.monthlyTokens, project.monthlyTokens) &&
  isTighterOrEqual(kabiro.monthlyUsd, project.monthlyUsd) &&
  isTighterOrEqual(kabiro.perRunTokens, project.perRunTokens) &&
  isTighterOrEqual(kabiro.perRunUsd, project.perRunUsd) &&
  project.parallelBuilds <= kabiro.parallelBuilds &&
  (!project.autoQueueLowBlastRadius || kabiro.autoQueueLowBlastRadius) &&
  DELIVERY_POLICY_RANK[project.deliveryPolicy] >= DELIVERY_POLICY_RANK[kabiro.deliveryPolicy];

type TokenTotals = {
  input: string;
  output: string;
  cacheRead: string;
};
export type UsageSummaryRow = TokenTotals & {
  provider: string;
  model: string;
  purpose: UsagePurpose;
  costMicroUsd: string | null;
};

export type UsageMetricsSummary = {
  totalCostMicroUsd: string | null;
  unpricedOperations: number;
  deliveredTickets: number;
  costPerDeliveredTicketMicroUsd: string | null;
  firstPassVerifiedTickets: number;
  firstPassEligibleTickets: number;
  firstPassRate: number | null;
};

export type PolicySettingsView = {
  kabiro: ExecutionPolicy;
  project: ExecutionPolicy | null;
  effective: ExecutionPolicy;
  timezone: string;
  version: number;
  canEdit: boolean;
  detailScope: "kabiro" | "project" | "own";
};

export type UsageSettingsView = PolicySettingsView & {
  selectedMonth: string;
  currentMonth: string;
  availableMonths: string[];
  isCurrentMonth: boolean;
  totalTokens: TokenTotals;
  metrics: UsageMetricsSummary;
  summary: UsageSummaryRow[];
};
