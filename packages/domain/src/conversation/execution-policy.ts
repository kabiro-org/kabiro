import { z } from "zod";

export const computeTier = z.enum(["small", "medium", "large"]);
export type ComputeTier = z.infer<typeof computeTier>;
export type ComputeWorkloadKind = "workspace" | "browser" | "preview";
export type ComputeSize = { readonly cpuMilli: number; readonly memoryMiB: number };

export const COMPUTE_TIER_RESOURCES: Readonly<
  Record<ComputeTier, Readonly<Record<ComputeWorkloadKind, ComputeSize>>>
> = {
  small: {
    workspace: { cpuMilli: 1500, memoryMiB: 3072 },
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

export function computeTierResources(tier: ComputeTier, kind: ComputeWorkloadKind): ComputeSize {
  return { ...COMPUTE_TIER_RESOURCES[tier][kind] };
}

const OOM_STEP_UP_LADDER: readonly ComputeSize[] = [
  { cpuMilli: 1000, memoryMiB: 1024 },
  { cpuMilli: 1500, memoryMiB: 1536 },
  { cpuMilli: 2000, memoryMiB: 2048 },
  { cpuMilli: 2500, memoryMiB: 3072 },
  { cpuMilli: 3000, memoryMiB: 4096 },
];

/**
 * Returns the next larger compute step after an ephemeral Browser or Preview
 * Desktop Actor OOM-crashes, bounded by an optional ceiling (e.g. policy limit).
 * Returns null if already at or above the ceiling/maximum ladder step.
 */
export function nextOomStepUp(
  current: ComputeSize,
  ceiling?: Partial<ComputeSize>,
): ComputeSize | null {
  const maxCpu = ceiling?.cpuMilli ?? 3000;
  const maxMem = ceiling?.memoryMiB ?? 4096;
  for (const step of OOM_STEP_UP_LADDER) {
    if (step.memoryMiB > current.memoryMiB) {
      const candidate: ComputeSize = {
        cpuMilli: Math.min(Math.max(current.cpuMilli, step.cpuMilli), maxCpu),
        memoryMiB: Math.min(step.memoryMiB, maxMem),
      };
      if (candidate.memoryMiB > current.memoryMiB) return candidate;
      return null;
    }
  }
  return null;
}

/**
 * Computes the soft reservation charged against Kabiro's compute admission
 * budget for burstable ephemeral actors when host overcommit is enabled.
 * Strict 100% (default) or non-burstable workspaces always reserve 1:1.
 */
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
export const executionPolicy = z
  .object({
    codingUSD: allowance.max(10_000_000).nullable().default(null),
    finishPercent: allowance.max(100).default(10),
    sandboxes: z.number().int().nonnegative().max(256).nullable().default(null),
    cpuMilli: z.number().int().nonnegative().max(1_000_000).nullable().default(null),
    memoryMiB: z.number().int().nonnegative().max(10_000_000).nullable().default(null),
    computeTier: computeTier.default("small"),
    overcommitPercent: z.number().int().min(100).max(300).default(100),
  })
  .strict();
export type ExecutionPolicy = z.output<typeof executionPolicy>;
export const defaultExecutionPolicy = (): ExecutionPolicy => executionPolicy.parse({});
export const executionPolicyCommand = z
  .object({
    commandID: z.uuid(),
    version: z.number().int().nonnegative(),
    policy: executionPolicy,
    timezone: z
      .string()
      .min(1)
      .max(100)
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
  })
  .strict();

export function effectiveExecutionPolicy(kabiro: ExecutionPolicy, project: ExecutionPolicy | null) {
  const min = (a: number | null, b: number | null) =>
    a === null ? b : b === null ? a : Math.min(a, b);
  return {
    codingUSD: min(kabiro.codingUSD, project?.codingUSD ?? null),
    finishPercent: Math.min(kabiro.finishPercent, project?.finishPercent ?? kabiro.finishPercent),
    sandboxes: min(kabiro.sandboxes, project?.sandboxes ?? null),
    cpuMilli: min(kabiro.cpuMilli, project?.cpuMilli ?? null),
    memoryMiB: min(kabiro.memoryMiB, project?.memoryMiB ?? null),
    computeTier: project?.computeTier ?? kabiro.computeTier,
    overcommitPercent: Math.min(
      kabiro.overcommitPercent,
      project?.overcommitPercent ?? kabiro.overcommitPercent,
    ),
  } satisfies ExecutionPolicy;
}
export function tighterExecutionPolicy(kabiro: ExecutionPolicy, project: ExecutionPolicy) {
  const tierSize = computeTierResources(project.computeTier, "workspace");
  const tierWithinKabiroCaps =
    project.computeTier === "small" ||
    ((kabiro.cpuMilli === null || tierSize.cpuMilli <= kabiro.cpuMilli) &&
      (kabiro.memoryMiB === null || tierSize.memoryMiB <= kabiro.memoryMiB));
  return (
    (["codingUSD", "sandboxes", "cpuMilli", "memoryMiB"] as const).every(
      (key) => project[key] === null || kabiro[key] === null || project[key] <= kabiro[key],
    ) &&
    project.finishPercent <= kabiro.finishPercent &&
    project.overcommitPercent <= kabiro.overcommitPercent &&
    tierWithinKabiroCaps
  );
}
export function codingDecision(input: {
  policy: ExecutionPolicy;
  knownNanoUSD: bigint;
  unknown: boolean;
  continuation: boolean;
}) {
  const { policy, knownNanoUSD, unknown, continuation } = input;
  if (policy.codingUSD === null) return { allowed: true, warning: false, reason: null };
  const threshold = BigInt(Math.round(policy.codingUSD * 1_000_000_000));
  const ceiling = continuation
    ? threshold + (threshold * BigInt(Math.round(policy.finishPercent * 100))) / 10000n
    : threshold;
  const reason = unknown
    ? "accounting-incomplete"
    : knownNanoUSD >= ceiling
      ? continuation
        ? "finish-reserve-used"
        : "coding-budget-used"
      : null;
  return {
    allowed: reason === null,
    warning: unknown || knownNanoUSD * 100n >= threshold * 80n,
    reason,
  };
}
