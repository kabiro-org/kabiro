import { and, asc, eq, gte, isNotNull, lt, or, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import {
  installationSetting,
  type ProjectExecutionPolicyRecord,
  project as projectTable,
  ticket as ticketTable,
  usageOperation,
  usagePeriodTotal,
  verification as verificationTable,
} from "#db/schema";
import { resolveModelPricing, usdToMicroUsd } from "#domain/pricing";
import {
  defaultExecutionPolicy,
  effectiveExecutionPolicy,
  executionPolicyCommand,
  type PolicySettingsView,
  parseStoredExecutionPolicy,
  tighterExecutionPolicy,
  type UsageMetricsSummary,
  type UsageSettingsView,
  type UsageSummaryRow,
  usageMonth,
} from "#domain/usage";
import { projectAtespaceName } from "../../coding/runtime/substrate-config";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { projectAccessIn, requireActiveAccountIn } from "../access/authority";
import { monthlyScopeKey, seedMonthlyPeriodBucketsIn, usageMonthPeriodKey } from "./journal";
import { liveModelPriceCatalog } from "./pricing";

const EXECUTION_POLICY_KEY = "execution_policy";
type GlobalExecutionPolicyPayload = ProjectExecutionPolicyRecord & { timezone: string };

export class ComputeCapacityError extends CommandError {
  constructor(
    message = "Compute allowance is occupied. Existing work and source editing remain available.",
  ) {
    super("conflict", message);
  }
}

export type QuotaLimitCode =
  | "monthly_token_quota"
  | "monthly_usd_quota"
  | "run_token_cap"
  | "run_usd_cap"
  | "unpriced_usd_cap";

export class TokenQuotaError extends CommandError {
  readonly quotaCode: QuotaLimitCode;
  constructor(
    quotaCode: QuotaLimitCode = "monthly_token_quota",
    message = "Monthly token quota has been reached. Adjust the limit in Limits & policies or wait until the next billing month.",
  ) {
    super("conflict", message);
    this.quotaCode = quotaCode;
  }
}

type QuotaTotals = { tokens: bigint; costMicroUsd: bigint };
const ZERO_QUOTA: QuotaTotals = { tokens: 0n, costMicroUsd: 0n };

// Process-local leases cover the gap before Substrate/usage persistence becomes visible.
// State lives in a factory, rather than an unbounded raw module-level registry.
function createAdmissionLedger() {
  return {
    queue: createKeyedQueue(),
    computeActors: new Map<string | symbol, ComputeEntry>(),
    projectComputeCounts: new Map<string, number>(),
    actorModifiedAt: new Map<string, number>(),
    computeRevision: 0,
    prunedBeforeRevision: 0,
    tokens: new Set<{
      projectID: string | null;
      runID?: string | null | undefined;
      totals: QuotaTotals;
    }>(),
  };
}
const admission = createAdmissionLedger();
const plusQuota = (a: QuotaTotals, b: QuotaTotals): QuotaTotals => ({
  tokens: a.tokens + b.tokens,
  costMicroUsd: a.costMicroUsd + b.costMicroUsd,
});
function reservedQuota(
  matches: (lease: { projectID: string | null; runID?: string | null | undefined }) => boolean,
) {
  let totals = ZERO_QUOTA;
  for (const lease of admission.tokens)
    if (matches(lease)) totals = plusQuota(totals, lease.totals);
  return totals;
}

async function queryMonthlyTotalsIn(
  sql: DbExecutor,
  timezone: string,
  projectID: string | null,
): Promise<QuotaTotals> {
  const [row] = await sql
    .select({
      tokens: query<string>`coalesce(sum(coalesce(${usageOperation.inputTokens}, 0) + coalesce(${usageOperation.outputTokens}, 0)), 0)::text`,
      costMicroUsd: query<string>`coalesce(sum(coalesce(${usageOperation.costMicroUsd}, 0)), 0)::text`,
    })
    .from(usageOperation)
    .where(
      and(
        query`${usageOperation.createdAt} >= (date_trunc('month', now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone})`,
        query`${usageOperation.createdAt} < ((date_trunc('month', now() AT TIME ZONE ${timezone}) + interval '1 month') AT TIME ZONE ${timezone})`,
        projectID ? eq(usageOperation.projectId, projectID) : undefined,
      ),
    );
  return {
    tokens: BigInt(row?.tokens ?? "0"),
    costMicroUsd: BigInt(row?.costMicroUsd ?? "0"),
  };
}

async function queryRunTotalsIn(sql: DbExecutor, runID: string): Promise<QuotaTotals> {
  const [row] = await sql
    .select({
      tokens: query<string>`coalesce(sum(coalesce(${usageOperation.inputTokens}, 0) + coalesce(${usageOperation.outputTokens}, 0)), 0)::text`,
      costMicroUsd: query<string>`coalesce(sum(coalesce(${usageOperation.costMicroUsd}, 0)), 0)::text`,
    })
    .from(usageOperation)
    .where(eq(usageOperation.runId, runID));
  return {
    tokens: BigInt(row?.tokens ?? "0"),
    costMicroUsd: BigInt(row?.costMicroUsd ?? "0"),
  };
}

function buildBucketPredicates(
  monthKey: string,
  projectScopeKey: string | null,
  runScopeKey: string | null,
  needGlobal: boolean,
  needProject: boolean,
) {
  const predicates = [];
  if (needGlobal) predicates.push(eq(usagePeriodTotal.periodKey, monthKey));
  else if (needProject && projectScopeKey)
    predicates.push(
      and(eq(usagePeriodTotal.scopeKey, projectScopeKey), eq(usagePeriodTotal.periodKey, monthKey)),
    );
  if (runScopeKey)
    predicates.push(
      and(eq(usagePeriodTotal.scopeKey, runScopeKey), eq(usagePeriodTotal.periodKey, "run")),
    );
  return predicates;
}

async function readPeriodBucketsIn(
  sql: DbExecutor,
  monthKey: string,
  projectScopeKey: string | null,
  runScopeKey: string | null,
  needGlobal: boolean,
  needProject: boolean,
) {
  const predicates = buildBucketPredicates(
    monthKey,
    projectScopeKey,
    runScopeKey,
    needGlobal,
    needProject,
  );
  let globalBucketCount = 0;
  let globalBucketSum = ZERO_QUOTA;
  let projectHit: QuotaTotals | undefined;
  let runHit: QuotaTotals | undefined;
  if (!predicates.length) return { globalBucketCount, globalBucketSum, projectHit, runHit };
  const rows = await sql
    .select({
      scopeKey: usagePeriodTotal.scopeKey,
      periodKey: usagePeriodTotal.periodKey,
      tokens: query<string>`${usagePeriodTotal.tokens}::text`,
      costMicroUsd: query<string>`${usagePeriodTotal.costMicroUsd}::text`,
    })
    .from(usagePeriodTotal)
    .where(predicates.length === 1 ? predicates[0] : or(...predicates));
  for (const row of rows) {
    if (typeof row.scopeKey !== "string" || typeof row.periodKey !== "string") continue;
    const totals: QuotaTotals = {
      tokens: BigInt(row.tokens ?? "0"),
      costMicroUsd: BigInt(row.costMicroUsd ?? "0"),
    };
    if (row.periodKey === monthKey) {
      globalBucketCount++;
      globalBucketSum = plusQuota(globalBucketSum, totals);
      if (projectScopeKey && row.scopeKey === projectScopeKey) projectHit = totals;
    } else if (runScopeKey && row.periodKey === "run" && row.scopeKey === runScopeKey) {
      runHit = totals;
    }
  }
  return { globalBucketCount, globalBucketSum, projectHit, runHit };
}

async function queryQuotaTotalsIn(
  sql: DbExecutor,
  input: {
    timezone: string;
    projectID: string | null;
    runID?: string | null | undefined;
    needGlobal: boolean;
    needProject: boolean;
    needRun: boolean;
  },
): Promise<{ globalUsed: QuotaTotals; projectUsed: QuotaTotals; runUsed: QuotaTotals }> {
  const monthKey = usageMonthPeriodKey(input.timezone);
  const projectScopeKey = input.projectID ? monthlyScopeKey(input.projectID) : null;
  const runScopeKey = input.needRun && input.runID ? `run:${input.runID}` : null;
  const buckets = await readPeriodBucketsIn(
    sql,
    monthKey,
    projectScopeKey,
    runScopeKey,
    input.needGlobal,
    input.needProject,
  );
  // Pure read: when a bucket has not yet been initialized by a writer, read directly
  // from the journal without writing usage_period_total to avoid seed/write races.
  const globalTask = !input.needGlobal
    ? Promise.resolve(ZERO_QUOTA)
    : buckets.globalBucketCount > 0
      ? Promise.resolve(buckets.globalBucketSum)
      : queryMonthlyTotalsIn(sql, input.timezone, null);
  const projectTask =
    !input.needProject || !input.projectID
      ? Promise.resolve(ZERO_QUOTA)
      : buckets.projectHit
        ? Promise.resolve(buckets.projectHit)
        : queryMonthlyTotalsIn(sql, input.timezone, input.projectID);
  const runTask =
    !input.needRun || !input.runID
      ? Promise.resolve(ZERO_QUOTA)
      : buckets.runHit
        ? Promise.resolve(buckets.runHit)
        : queryRunTotalsIn(sql, input.runID);
  const [globalUsed, projectUsed, runUsed] = await Promise.all([globalTask, projectTask, runTask]);
  return { globalUsed, projectUsed, runUsed };
}

function assertBudgetLimits(input: {
  globalTokensCap: number | null;
  projectTokensCap: number | null;
  globalUsdCap: number | null;
  projectUsdCap: number | null;
  runTokensCap: number | null;
  runUsdCap: number | null;
  globalUsed: QuotaTotals;
  projectUsed: QuotaTotals;
  runUsed: QuotaTotals;
  reserve?: QuotaTotals;
}) {
  const exceeds = (used: bigint, cap: bigint, floor: bigint) => used >= cap || used + floor > cap;
  if (
    (input.globalTokensCap !== null &&
      exceeds(
        input.globalUsed.tokens,
        BigInt(input.globalTokensCap),
        input.reserve?.tokens ?? 0n,
      )) ||
    (input.projectTokensCap !== null &&
      exceeds(
        input.projectUsed.tokens,
        BigInt(input.projectTokensCap),
        input.reserve?.tokens ?? 0n,
      ))
  )
    throw new TokenQuotaError("monthly_token_quota");
  if (
    (input.globalUsdCap !== null &&
      exceeds(
        input.globalUsed.costMicroUsd,
        usdToMicroUsd(input.globalUsdCap),
        input.reserve?.costMicroUsd ?? 0n,
      )) ||
    (input.projectUsdCap !== null &&
      exceeds(
        input.projectUsed.costMicroUsd,
        usdToMicroUsd(input.projectUsdCap),
        input.reserve?.costMicroUsd ?? 0n,
      ))
  )
    throw new TokenQuotaError(
      "monthly_usd_quota",
      "Monthly spend cap has been reached. Adjust the limit in Limits & policies or wait until the next billing month.",
    );
  if (
    input.runTokensCap !== null &&
    exceeds(input.runUsed.tokens, BigInt(input.runTokensCap), input.reserve?.tokens ?? 0n)
  )
    throw new TokenQuotaError(
      "run_token_cap",
      "This run reached the per-run token cap. Workspace edits are preserved; adjust the cap in Limits & policies or start a new turn.",
    );
  if (
    input.runUsdCap !== null &&
    exceeds(
      input.runUsed.costMicroUsd,
      usdToMicroUsd(input.runUsdCap),
      input.reserve?.costMicroUsd ?? 0n,
    )
  )
    throw new TokenQuotaError(
      "run_usd_cap",
      "This run reached the per-run spend cap. Workspace edits are preserved; adjust the cap in Limits & policies or start a new turn.",
    );
}

function tokenReservationFloor(
  reserve: boolean,
  estimatedInputTokens: number | undefined,
  pricing: ReturnType<typeof resolveModelPricing>,
  hasUsdCap: boolean,
): QuotaTotals {
  if (!reserve) return ZERO_QUOTA;
  const estimate =
    typeof estimatedInputTokens === "number" && Number.isFinite(estimatedInputTokens)
      ? estimatedInputTokens
      : 1;
  const tokens = BigInt(Math.max(1, Math.ceil(estimate)));
  const pricedCost = pricing ? BigInt(Math.ceil(Number(tokens) * pricing.input)) : 0n;
  return { tokens, costMicroUsd: hasUsdCap && pricedCost < 1n ? 1n : pricedCost };
}

type PolicySnapshot = Awaited<ReturnType<typeof policyIn>>;

function tokenUsageScope(
  policy: PolicySnapshot,
  projectID: string | null,
  options?: {
    runID?: string | null | undefined;
    provider?: string | null | undefined;
    model?: string | null | undefined;
    estimatedInputTokens?: number;
  },
) {
  const globalTokensCap = policy.kabiro.monthlyTokens;
  const projectTokensCap = projectID ? policy.effective.monthlyTokens : null;
  const globalUsdCap = policy.kabiro.monthlyUsd;
  const projectUsdCap = projectID ? policy.effective.monthlyUsd : null;
  const runTokensCap = options?.runID ? policy.effective.perRunTokens : null;
  const runUsdCap = options?.runID ? policy.effective.perRunUsd : null;
  const needGlobal = globalTokensCap !== null || globalUsdCap !== null;
  const needProject = Boolean(projectID && (projectTokensCap !== null || projectUsdCap !== null));
  const needRun = Boolean(options?.runID && (runTokensCap !== null || runUsdCap !== null));
  const lockKey = needGlobal
    ? "tokens:global"
    : needProject && projectID
      ? `tokens:project:${projectID}`
      : needRun && options?.runID
        ? `tokens:run:${options.runID}`
        : null;
  return {
    globalTokensCap,
    projectTokensCap,
    globalUsdCap,
    projectUsdCap,
    runTokensCap,
    runUsdCap,
    needGlobal,
    needProject,
    needRun,
    lockKey,
  };
}

async function checkTokenUsageIn(
  sql: DbExecutor,
  projectID: string | null,
  policy: PolicySnapshot,
  scope: ReturnType<typeof tokenUsageScope>,
  options?: {
    runID?: string | null | undefined;
    provider?: string | null | undefined;
    model?: string | null | undefined;
    estimatedInputTokens?: number;
  },
  reserve = false,
): Promise<QuotaTotals> {
  const {
    globalTokensCap,
    projectTokensCap,
    globalUsdCap,
    projectUsdCap,
    runTokensCap,
    runUsdCap,
    needGlobal,
    needProject,
    needRun,
  } = scope;
  const usdOnly = (usd: number | null, tokens: number | null) => usd !== null && tokens === null;
  const hasUsdOnlyMonthly =
    usdOnly(globalUsdCap, globalTokensCap) || usdOnly(projectUsdCap, projectTokensCap);
  const hasUsdOnlyRun = usdOnly(runUsdCap, runTokensCap);
  const pricing =
    options?.provider && options.model
      ? resolveModelPricing(
          options.provider,
          options.model,
          policy.effective.modelPriceOverrides,
          liveModelPriceCatalog(false),
        )
      : null;
  if (
    (hasUsdOnlyMonthly || hasUsdOnlyRun) &&
    options?.provider &&
    options?.model &&
    pricing === null
  )
    throw new TokenQuotaError(
      "unpriced_usd_cap",
      `Spend caps cannot be enforced for unpriced model "${options.model}". Set a token cap in Limits & policies or choose a priced model.`,
    );
  const floor = tokenReservationFloor(
    reserve,
    options?.estimatedInputTokens,
    pricing,
    globalUsdCap !== null || projectUsdCap !== null || runUsdCap !== null,
  );
  if (!needGlobal && !needProject && !needRun) return floor;

  const { globalUsed, projectUsed, runUsed } = await queryQuotaTotalsIn(sql, {
    timezone: policy.timezone,
    projectID,
    runID: options?.runID,
    needGlobal,
    needProject,
    needRun,
  });
  assertBudgetLimits({
    globalTokensCap,
    projectTokensCap,
    globalUsdCap,
    projectUsdCap,
    runTokensCap,
    runUsdCap,
    globalUsed: plusQuota(
      globalUsed,
      reservedQuota(() => true),
    ),
    projectUsed: plusQuota(
      projectUsed,
      reservedQuota((lease) => lease.projectID === projectID),
    ),
    runUsed: plusQuota(
      runUsed,
      reservedQuota((lease) => lease.runID === options?.runID),
    ),
    reserve: floor,
  });
  return floor;
}

export async function admitTokenUsageIn(
  sql: DbExecutor,
  projectID: string | null,
  options?: Parameters<typeof checkTokenUsageIn>[4],
): Promise<void> {
  const policy = await policyIn(sql, projectID);
  const scope = tokenUsageScope(policy, projectID, options);
  if (!scope.lockKey) return;
  await admission.queue.run(scope.lockKey, async () => {
    await checkTokenUsageIn(sql, projectID, policy, scope, options);
  });
}

export async function reserveTokenUsageIn(
  sql: DbExecutor,
  projectID: string | null,
  options?: Parameters<typeof checkTokenUsageIn>[4],
) {
  const policy = await policyIn(sql, projectID);
  const scope = tokenUsageScope(policy, projectID, options);
  if (!scope.lockKey) return { release: () => {} };
  return admission.queue.run(scope.lockKey, async () => {
    const totals = await checkTokenUsageIn(sql, projectID, policy, scope, options, true);
    const lease = { projectID, runID: options?.runID, totals };
    admission.tokens.add(lease);
    return {
      release: () => {
        admission.tokens.delete(lease);
      },
    };
  });
}

const fmtMonth = (y: number, m: number) =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;

export function monthLocalBounds(month: string): { startLocal: string; endLocal: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return {
    startLocal: `${month}-01 00:00:00`,
    endLocal: `${fmtMonth(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1)}-01 00:00:00`,
  };
}

async function authorizeUsageScopeIn(
  sql: DbExecutor,
  actorID: string,
  projectID: string | null,
  manage = false,
) {
  const { systemManager } = await requireActiveAccountIn(sql, actorID);
  if (!projectID) {
    if (!systemManager)
      throw new CommandError("forbidden", "Kabiro usage requires System management");
    return { systemManager: true, manager: true };
  }
  const access = await projectAccessIn(sql, actorID, projectID);
  if (manage && !access.manage)
    throw new CommandError("forbidden", "Project management is required");
  return { systemManager, manager: access.manage };
}

export async function policyIn(sql: DbExecutor, projectID: string | null) {
  const [[kabiroRow], [projectRow]] = await Promise.all([
    sql
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, EXECUTION_POLICY_KEY)),
    projectID
      ? sql
          .select({ executionPolicy: projectTable.executionPolicy })
          .from(projectTable)
          .where(eq(projectTable.id, projectID))
      : Promise.resolve([]),
  ]);
  const kp = kabiroRow?.payload as Partial<GlobalExecutionPolicyPayload> | undefined;
  const pr = projectRow?.executionPolicy ?? null;
  const kabiro = kp?.policy ? parseStoredExecutionPolicy(kp.policy) : defaultExecutionPolicy();
  const project = pr ? parseStoredExecutionPolicy(pr.policy) : null;
  return {
    kabiro,
    project,
    effective: effectiveExecutionPolicy(kabiro, project),
    timezone: typeof kp?.timezone === "string" && kp.timezone.length > 0 ? kp.timezone : "UTC",
    version: Number(projectID ? (pr?.version ?? 0) : (kp?.version ?? 0)),
  };
}

// Each live Actor or in-flight named admission occupies exactly one slot.
type ComputeEntry = { projectID: string; atespace: string; active: boolean; leases: number };
const actorKey = (atespace: string, actorName: string) => `${atespace}\0${actorName}`;
function addComputeEntry(key: string | symbol, projectID: string, atespace: string) {
  const entry = { projectID, atespace, active: false, leases: 0 };
  admission.computeActors.set(key, entry);
  admission.projectComputeCounts.set(
    projectID,
    (admission.projectComputeCounts.get(projectID) ?? 0) + 1,
  );
  return entry;
}
function removeComputeEntry(key: string | symbol, entry: ComputeEntry) {
  if (entry.active || entry.leases || admission.computeActors.get(key) !== entry) return;
  admission.computeActors.delete(key);
  const count = (admission.projectComputeCounts.get(entry.projectID) ?? 0) - 1;
  if (count) admission.projectComputeCounts.set(entry.projectID, count);
  else admission.projectComputeCounts.delete(entry.projectID);
}
function markActorModified(key: string) {
  const next = ++admission.computeRevision;
  if (admission.actorModifiedAt.size >= 4096 && !admission.actorModifiedAt.has(key)) {
    for (const existing of admission.actorModifiedAt.keys()) {
      if (!admission.computeActors.has(existing)) admission.actorModifiedAt.delete(existing);
    }
    admission.prunedBeforeRevision = next - 1;
  }
  admission.actorModifiedAt.set(key, next);
}
export function captureComputeRevision() {
  return admission.computeRevision;
}
export function observeActiveActor(
  projectID: string,
  atespace: string,
  actorName: string,
  active: boolean,
  observedAt: number,
) {
  const key = actorKey(atespace, actorName);
  const modifiedAt = admission.actorModifiedAt.get(key) ?? admission.prunedBeforeRevision;
  if (modifiedAt > observedAt) return;
  const entry = admission.computeActors.get(key);
  if (entry?.leases) return;
  if (active) {
    (entry ?? addComputeEntry(key, projectID, atespace)).active = true;
  } else if (entry) {
    entry.active = false;
    removeComputeEntry(key, entry);
  }
}
export function trackActiveActor(projectID: string, atespace: string, actorName: string) {
  const key = actorKey(atespace, actorName);
  markActorModified(key);
  const entry = admission.computeActors.get(key) ?? addComputeEntry(key, projectID, atespace);
  entry.active = true;
}
export function untrackActiveActor(atespace: string, actorName: string) {
  const key = actorKey(atespace, actorName);
  markActorModified(key);
  const entry = admission.computeActors.get(key);
  if (!entry) return;
  entry.active = false;
  removeComputeEntry(key, entry);
}
export function syncProjectActors(
  projectID: string,
  atespace: string,
  activeActorNames: readonly string[],
) {
  const activeKeys = new Set(activeActorNames.map((name) => actorKey(atespace, name)));
  for (const [key, entry] of admission.computeActors) {
    if (entry.projectID !== projectID || entry.atespace !== atespace || !entry.active) continue;
    if (typeof key === "string" && !activeKeys.has(key)) {
      markActorModified(key);
      entry.active = false;
      removeComputeEntry(key, entry);
    }
  }
  for (const name of activeActorNames) trackActiveActor(projectID, atespace, name);
}
export function resetComputeLedgerForTests() {
  admission.computeActors.clear();
  admission.projectComputeCounts.clear();
  admission.actorModifiedAt.clear();
  admission.computeRevision = 0;
  admission.prunedBeforeRevision = 0;
}

export async function reserveComputeSlot(sql: DbExecutor, projectID: string, actorName?: string) {
  const policy = await policyIn(sql, projectID);
  const atespace = projectAtespaceName(projectID);
  const key = actorName ? actorKey(atespace, actorName) : Symbol();
  const existing = admission.computeActors.get(key);
  const additional = existing ? 0 : 1;
  // No await between checking and registering: no network-I/O mutex is needed.
  if (
    (policy.kabiro.sandboxes !== null &&
      admission.computeActors.size + additional > policy.kabiro.sandboxes) ||
    (policy.effective.sandboxes !== null &&
      (admission.projectComputeCounts.get(projectID) ?? 0) + additional >
        policy.effective.sandboxes)
  )
    throw new ComputeCapacityError();
  if (typeof key === "string") markActorModified(key);
  const entry = existing ?? addComputeEntry(key, projectID, atespace);
  entry.leases++;
  let released = false;
  return {
    effective: policy.effective,
    release: () => {
      if (released) return;
      released = true;
      entry.leases--;
      removeComputeEntry(key, entry);
    },
  };
}

function toPolicySettingsView(input: {
  projectID: string | null;
  rights: { systemManager: boolean; manager: boolean };
  policy: Awaited<ReturnType<typeof policyIn>>;
}): PolicySettingsView {
  return {
    kabiro: input.policy.kabiro,
    project: input.policy.project,
    effective: input.policy.effective,
    timezone: input.policy.timezone,
    version: input.policy.version,
    canEdit: input.rights.manager,
    detailScope: !input.projectID ? "kabiro" : input.rights.manager ? "project" : "own",
  };
}

async function readDeliveredMetricsIn(
  db: DbExecutor,
  projectID: string | null,
  periodStart: Date,
  periodEnd: Date,
) {
  const deliveredWhere = and(
    isNotNull(ticketTable.deliveredAt),
    gte(ticketTable.deliveredAt, periodStart),
    lt(ticketTable.deliveredAt, periodEnd),
    ...(projectID ? [eq(ticketTable.projectId, projectID)] : []),
  );
  const perTicketVer = db
    .select({
      ticketId: verificationTable.ticketId,
      completed:
        query<number>`count(*) filter (where ${verificationTable.completedAt} is not null and ${verificationTable.executionError} is null and ${verificationTable.cancelledAt} is null)::int`.as(
          "completed",
        ),
      failures:
        query<number>`count(*) filter (where ${verificationTable.executionError} is not null or ${verificationTable.reviewState} = 'changes-requested' or ${verificationTable.repairPromptedAt} is not null or ${verificationTable.reviewRepairPromptedAt} is not null or ${verificationTable.hadRetry} = true)::int`.as(
          "failures",
        ),
    })
    .from(verificationTable)
    .innerJoin(ticketTable, eq(ticketTable.id, verificationTable.ticketId))
    .where(deliveredWhere)
    .groupBy(verificationTable.ticketId)
    .as("per_ticket_ver");

  const [[deliveredSummary], [verSummary]] = await Promise.all([
    db
      .select({
        deliveredTickets: query<number>`count(distinct ${ticketTable.id})::int`,
        costMicroUsd: query<string | null>`sum(${usageOperation.costMicroUsd})::text`,
      })
      .from(ticketTable)
      .leftJoin(
        usageOperation,
        and(
          eq(usageOperation.ticketId, ticketTable.id),
          eq(usageOperation.projectId, ticketTable.projectId),
        ),
      )
      .where(deliveredWhere),
    db
      .select({
        eligible: query<number>`count(*)::int`,
        firstPass: query<number>`count(*) filter (where ${perTicketVer.completed} > 0 and ${perTicketVer.failures} = 0)::int`,
      })
      .from(perTicketVer),
  ]);

  const deliveredTickets = Number(deliveredSummary?.deliveredTickets ?? 0);
  const deliveredCost = deliveredSummary?.costMicroUsd ?? null;
  const costPerDeliveredTicketMicroUsd =
    deliveredTickets > 0 && deliveredCost !== null
      ? (BigInt(deliveredCost) / BigInt(deliveredTickets)).toString()
      : null;
  const firstPassEligibleTickets = Number(verSummary?.eligible ?? 0);
  const firstPassVerifiedTickets = Number(verSummary?.firstPass ?? 0);
  return {
    deliveredTickets,
    costPerDeliveredTicketMicroUsd,
    firstPassVerifiedTickets,
    firstPassEligibleTickets,
    firstPassRate:
      firstPassEligibleTickets > 0
        ? Math.round((firstPassVerifiedTickets / firstPassEligibleTickets) * 100)
        : null,
  };
}

async function readUsageSettingsView(input: {
  db: DbExecutor;
  actorID: string;
  projectID: string | null;
  rights: { systemManager: boolean; manager: boolean };
  policy: Awaited<ReturnType<typeof policyIn>>;
  month?: string | undefined;
}): Promise<UsageSettingsView> {
  const { db, actorID, projectID, rights, policy } = input;
  const reqMonth = input.month ? usageMonth.parse(input.month) : null;
  const bounds = reqMonth ? monthLocalBounds(reqMonth) : null;
  const [period] = await db
    .select(
      bounds
        ? {
            currentMonth: query<string>`to_char(now() AT TIME ZONE ${policy.timezone}, 'YYYY-MM')`,
            starts: query<
              Date | string
            >`(${bounds.startLocal}::timestamp) AT TIME ZONE ${policy.timezone}`,
            ends: query<
              Date | string
            >`(${bounds.endLocal}::timestamp) AT TIME ZONE ${policy.timezone}`,
          }
        : {
            currentMonth: query<string>`to_char(now() AT TIME ZONE ${policy.timezone}, 'YYYY-MM')`,
            starts: query<
              Date | string
            >`date_trunc('month', now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone}`,
            ends: query<
              Date | string
            >`(date_trunc('month', now() AT TIME ZONE ${policy.timezone}) + interval '1 month') AT TIME ZONE ${policy.timezone}`,
          },
    )
    .from(query`(SELECT 1) AS _p`);
  const currentMonth = period?.currentMonth ?? new Date().toISOString().slice(0, 7);
  const selectedMonth = reqMonth ?? currentMonth;
  const periodStart = period?.starts ? new Date(period.starts) : new Date();
  const periodEnd = period?.ends ? new Date(period.ends) : new Date();
  const [rawSummary, deliveredMetrics] = await Promise.all([
    db
      .select({
        provider: usageOperation.provider,
        model: usageOperation.model,
        purpose: usageOperation.purpose,
        input: query<string>`coalesce(sum(${usageOperation.inputTokens}), 0)::text`,
        output: query<string>`coalesce(sum(${usageOperation.outputTokens}), 0)::text`,
        cacheRead: query<string>`coalesce(sum(${usageOperation.cacheReadTokens}), 0)::text`,
        costMicroUsd: query<string | null>`sum(${usageOperation.costMicroUsd})::text`,
        unpricedOperations: query<number>`count(*) filter (where ${usageOperation.costMicroUsd} is null and (${usageOperation.inputTokens} > 0 or ${usageOperation.outputTokens} > 0))::int`,
      })
      .from(usageOperation)
      .where(
        and(
          gte(usageOperation.createdAt, periodStart),
          lt(usageOperation.createdAt, periodEnd),
          ...(projectID ? [eq(usageOperation.projectId, projectID)] : []),
          ...(!rights.manager ? [eq(usageOperation.userId, actorID)] : []),
        ),
      )
      .groupBy(usageOperation.provider, usageOperation.model, usageOperation.purpose)
      .orderBy(
        asc(usageOperation.purpose),
        asc(usageOperation.provider),
        asc(usageOperation.model),
      ),
    rights.manager
      ? readDeliveredMetricsIn(db, projectID, periodStart, periodEnd)
      : Promise.resolve({
          deliveredTickets: 0,
          costPerDeliveredTicketMicroUsd: null,
          firstPassVerifiedTickets: 0,
          firstPassEligibleTickets: 0,
          firstPassRate: null,
        }),
  ]);

  const summary: UsageSummaryRow[] = rawSummary.map(
    ({ unpricedOperations: _unpriced, ...row }) => row,
  );
  const totals = summary.reduce(
    (a, r) => ({
      input: a.input + BigInt(r.input),
      output: a.output + BigInt(r.output),
      cacheRead: a.cacheRead + BigInt(r.cacheRead),
      costMicroUsd:
        r.costMicroUsd !== null ? (a.costMicroUsd ?? 0n) + BigInt(r.costMicroUsd) : a.costMicroUsd,
    }),
    { input: 0n, output: 0n, cacheRead: 0n, costMicroUsd: null as bigint | null },
  );
  const unpricedOperations = rawSummary.reduce((sum, r) => sum + Number(r.unpricedOperations), 0);

  const metrics: UsageMetricsSummary = {
    totalCostMicroUsd: totals.costMicroUsd !== null ? totals.costMicroUsd.toString() : null,
    unpricedOperations,
    ...deliveredMetrics,
  };

  const [cy, cm] = currentMonth.split("-").map(Number) as [number, number];
  const months = Array.from({ length: 13 }, (_, i) => {
    const total = cy * 12 + (cm - 1) - i;
    return fmtMonth(Math.floor(total / 12), (total % 12) + 1);
  });
  if (!months.includes(selectedMonth)) months.push(selectedMonth);
  months.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));

  return {
    ...toPolicySettingsView({ projectID, rights, policy }),
    selectedMonth,
    currentMonth,
    availableMonths: months,
    isCurrentMonth: selectedMonth === currentMonth,
    totalTokens: {
      input: totals.input.toString(),
      output: totals.output.toString(),
      cacheRead: totals.cacheRead.toString(),
    },
    metrics,
    summary,
  };
}

function requirePolicyUpdate(rows: readonly unknown[]) {
  if (!rows.length)
    throw new CommandError(
      "conflict",
      "Limits changed while you were editing. Reload and try again.",
    );
}

async function saveGlobalExecutionPolicyIn(
  db: DbExecutor,
  actorID: string,
  record: ProjectExecutionPolicyRecord,
  expectedVersion: number,
  currentTimezone: string,
  nextTimezone: string | undefined,
) {
  const payload: GlobalExecutionPolicyPayload = {
    ...record,
    timezone: nextTimezone ?? currentTimezone,
  };
  const updated = await db
    .insert(installationSetting)
    .values({ key: EXECUTION_POLICY_KEY, payload, updatedBy: actorID })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { payload, updatedBy: actorID, updatedAt: query`now()` },
      setWhere: query`coalesce((${installationSetting.payload}->>'version')::integer, 0) = ${expectedVersion}`,
    })
    .returning({ key: installationSetting.key });
  requirePolicyUpdate(updated);
  if (payload.timezone !== currentTimezone) await seedMonthlyPeriodBucketsIn(db, payload.timezone);
}

export function createUsagePolicy(database: ReturnType<typeof createDatabase>) {
  return {
    async get(
      actorID: string,
      projectID: string | null,
      month?: string,
    ): Promise<UsageSettingsView> {
      const [rights, policy] = await Promise.all([
        authorizeUsageScopeIn(database.db, actorID, projectID),
        policyIn(database.db, projectID),
      ]);
      return readUsageSettingsView({ db: database.db, actorID, projectID, rights, policy, month });
    },
    async getPolicy(actorID: string, projectID: string | null): Promise<PolicySettingsView> {
      const [rights, policy] = await Promise.all([
        authorizeUsageScopeIn(database.db, actorID, projectID),
        policyIn(database.db, projectID),
      ]);
      return toPolicySettingsView({ projectID, rights, policy });
    },
    async set(
      actorID: string,
      projectID: string | null,
      raw: unknown,
    ): Promise<PolicySettingsView> {
      const input = executionPolicyCommand.parse(raw);
      const saved = await database.db.transaction(async (db) => {
        const rights = await authorizeUsageScopeIn(db, actorID, projectID, true);
        const cur = await policyIn(db, projectID);
        if (input.expectedVersion !== undefined && cur.version !== input.expectedVersion)
          throw new CommandError(
            "conflict",
            "Limits changed while you were editing. Reload and try again.",
          );
        if (
          projectID &&
          (input.timezone !== undefined || !tighterExecutionPolicy(cur.kabiro, input.policy))
        )
          throw new CommandError(
            "forbidden",
            "Project settings may only tighten Kabiro restrictions",
          );
        const mergedPolicy =
          !projectID &&
          input.policy.modelPriceOverrides === undefined &&
          cur.kabiro.modelPriceOverrides
            ? { ...input.policy, modelPriceOverrides: cur.kabiro.modelPriceOverrides }
            : input.policy;
        const record: ProjectExecutionPolicyRecord = {
          version: cur.version + 1,
          policy: mergedPolicy,
          updatedBy: actorID,
          updatedAt: new Date().toISOString(),
        };
        if (projectID) {
          const updated = await db
            .update(projectTable)
            .set({ executionPolicy: record, updatedAt: query`now()` })
            .where(
              and(
                eq(projectTable.id, projectID),
                query`coalesce((${projectTable.executionPolicy}->>'version')::integer, 0) = ${cur.version}`,
              ),
            )
            .returning({ id: projectTable.id });
          requirePolicyUpdate(updated);
        } else {
          await saveGlobalExecutionPolicyIn(
            db,
            actorID,
            record,
            cur.version,
            cur.timezone,
            input.timezone,
          );
        }
        await notifyInvalidation(db, [
          { projectId: projectID ?? SYSTEM_PROJECT_ID, scope: "policy" },
          { projectId: projectID ?? SYSTEM_PROJECT_ID, scope: "usage" },
          ...(projectID
            ? [
                { projectId: SYSTEM_PROJECT_ID, scope: "policy" as const },
                { projectId: SYSTEM_PROJECT_ID, scope: "usage" as const },
              ]
            : []),
        ]);
        return { rights, policy: await policyIn(db, projectID) };
      });
      return toPolicySettingsView({ projectID, ...saved });
    },
  };
}
