import { z } from "zod";
import { nonEmpty, nonNegInt } from "./schema-primitives";

export type UsagePurpose = "coding" | "research" | "requirements" | "wiki" | "setup" | "probe";

// Token counters are disjoint. Reasoning is a detail of output.
export type UsageCounters = {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
};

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

const COMPUTE_TIER_RESOURCES: Record<
  ComputeTier,
  Record<ComputeWorkloadKind, readonly [number, number]>
> = {
  small: { workspace: [1000, 1536], browser: [1500, 1536], preview: [1000, 1024] },
  medium: { workspace: [2500, 6144], browser: [2000, 2560], preview: [1500, 1536] },
  large: { workspace: [4000, 12288], browser: [3000, 4096], preview: [2000, 2560] },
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

const executionPolicy = z.strictObject({
  sandboxes: nonNegInt.max(256).nullable().default(null),
  computeTier: computeTier.default("small"),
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
});
export type ExecutionPolicy = z.output<typeof executionPolicy>;

export const defaultExecutionPolicy = (): ExecutionPolicy => executionPolicy.parse({});

export const parseStoredExecutionPolicy = (raw: unknown): ExecutionPolicy =>
  raw && typeof raw === "object" && !Array.isArray(raw)
    ? executionPolicy.parse(raw)
    : defaultExecutionPolicy();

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

export function effectiveExecutionPolicy(
  kabiro: ExecutionPolicy,
  project: ExecutionPolicy | null,
): ExecutionPolicy {
  const [a, b] = [kabiro.sandboxes, project?.sandboxes ?? null];
  return {
    sandboxes: a === null ? b : b === null ? a : Math.min(a, b),
    computeTier: project?.computeTier ?? kabiro.computeTier,
    egressHosts: [...new Set([...kabiro.egressHosts, ...(project?.egressHosts ?? [])])],
  };
}

export const tighterExecutionPolicy = (kabiro: ExecutionPolicy, project: ExecutionPolicy) =>
  project.sandboxes === null || kabiro.sandboxes === null || project.sandboxes <= kabiro.sandboxes;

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
};
