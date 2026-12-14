import { and, eq, gte, lt, ne, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { installationSetting, project as projectTable, usageOperation } from "#db/schema";
import {
  defaultExecutionPolicy,
  type ExecutionPolicy,
  effectiveExecutionPolicy,
  isCappedUsagePurpose,
  parseStoredExecutionPolicy,
  type SpendingCapScope,
  type SpendingStatusView,
  spendingDecision,
  type UsagePurpose,
  type UsageScopeDecision,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { projectAccessIn, requireActiveAccountIn } from "../access/authority";

export const EXECUTION_POLICY_SETTING_KEY = "execution_policy";

export type GlobalExecutionPolicyPayload = {
  version: number;
  policy: ExecutionPolicy;
  timezone: string;
  updatedBy: string;
  updatedAt: string;
};
export type UsageSQL = ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;

export async function authorizeUsageScopeIn(
  sql: UsageSQL,
  actorID: string,
  projectID: string | null,
  options: { manage?: boolean; lock?: boolean; systemDeniedMessage?: string } = {},
) {
  const { systemManager } = await requireActiveAccountIn(sql, actorID, options.lock ?? false);
  if (!projectID) {
    if (!systemManager)
      throw new CommandError(
        "forbidden",
        options.systemDeniedMessage ?? "Kabiro usage requires System management",
      );
    return { systemManager: true, manager: true };
  }
  const access = await projectAccessIn(sql, actorID, projectID, options.lock ?? false, {
    systemManager,
  });
  if (options.manage && !access.manage)
    throw new CommandError("forbidden", "Project management is required");
  return { systemManager, manager: access.manage };
}

export function monthLocalBounds(month: string): { startLocal: string; endLocal: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const nextYear = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  return {
    startLocal: `${month}-01 00:00:00`,
    endLocal: `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01 00:00:00`,
  };
}

export async function policyIn(sql: UsageSQL, projectID: string | null) {
  const db = drizzleTransaction(sql);
  const [[kabiroRow], [projectRow]] = await Promise.all([
    db
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, EXECUTION_POLICY_SETTING_KEY)),
    projectID
      ? db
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

export type CurrentMonthUsageRow = {
  kabiroCost: string;
  kabiroUnknown: boolean;
  projectCost: string;
  projectUnknown: boolean;
  currentMonth: string;
  reset: Date;
};

export async function queryCurrentMonthUsageIn(
  sql: UsageSQL,
  projectID: string | null,
  timezone: string,
): Promise<CurrentMonthUsageRow> {
  const db = drizzleTransaction(sql);
  const [period] = await sql<
    Array<{ starts: Date | string; ends: Date | string; currentMonth: string }>
  >`
    SELECT date_trunc('month', now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone} AS starts,
      (date_trunc('month', now() AT TIME ZONE ${timezone}) + interval '1 month') AT TIME ZONE ${timezone} AS ends,
      to_char(now() AT TIME ZONE ${timezone}, 'YYYY-MM') AS "currentMonth"`;
  const starts = period?.starts ? new Date(period.starts) : new Date();
  const ends = period?.ends ? new Date(period.ends) : new Date();
  const currentMonth = period?.currentMonth ?? new Date().toISOString().slice(0, 7);

  const incompleteExpr = query<boolean>`(${usageOperation.rate} IS NULL OR ${usageOperation.hasUnknown} OR (${usageOperation.steps} = 0 AND ${usageOperation.settledAt} IS NOT NULL))`;
  const monthFilter = and(
    gte(usageOperation.createdAt, starts),
    lt(usageOperation.createdAt, ends),
    ne(usageOperation.purpose, "probe"),
  );

  const [[kabiroRow], [projectRow]] = await Promise.all([
    db
      .select({
        cost: query<string>`coalesce(sum(${usageOperation.knownNanoUsd}), 0)::text`,
        unknown: query<boolean>`coalesce(bool_or(${incompleteExpr}), false)`,
      })
      .from(usageOperation)
      .where(monthFilter),
    projectID
      ? db
          .select({
            cost: query<string>`coalesce(sum(${usageOperation.knownNanoUsd}), 0)::text`,
            unknown: query<boolean>`coalesce(bool_or(${incompleteExpr}), false)`,
          })
          .from(usageOperation)
          .where(and(monthFilter, eq(usageOperation.projectId, projectID)))
      : Promise.resolve([undefined]),
  ]);

  return {
    kabiroCost: kabiroRow?.cost ?? "0",
    kabiroUnknown: Boolean(kabiroRow?.unknown),
    projectCost: projectRow?.cost ?? "0",
    projectUnknown: Boolean(projectRow?.unknown),
    currentMonth,
    reset: ends,
  };
}

const SCOPE_PRIORITY: readonly SpendingCapScope[] = ["project", "installation"];

export function buildSpendingBudget(input: {
  policy: Awaited<ReturnType<typeof policyIn>>;
  usage: CurrentMonthUsageRow | undefined;
  projectID: string | null;
}) {
  const { policy, usage, projectID } = input;
  const reset = usage?.reset ? new Date(usage.reset).toISOString() : null;
  const entries: Array<{
    kind: SpendingCapScope;
    scope: string | null;
    capUSD: number | null;
    cost: string;
    unknown: boolean;
  }> = [
    {
      kind: "installation",
      scope: null,
      capUSD: policy.kabiro.spendingUSD,
      cost: usage?.kabiroCost ?? "0",
      unknown: usage?.kabiroUnknown ?? false,
    },
  ];
  if (projectID) {
    entries.push({
      kind: "project",
      scope: projectID,
      capUSD: policy.effective.spendingUSD,
      cost: usage?.projectCost ?? "0",
      unknown: usage?.projectUnknown ?? false,
    });
  }
  const scopes: UsageScopeDecision[] = entries.map((e) => ({
    ...spendingDecision({ capUSD: e.capUSD, knownNanoUSD: BigInt(e.cost), unknown: e.unknown }),
    kind: e.kind,
    scope: e.scope,
    capUSD: e.capUSD,
    incomplete: e.unknown,
    knownNanoUSD: e.cost,
    reset,
  }));
  const pick = (pred: (v: UsageScopeDecision) => boolean) => {
    for (const kind of SCOPE_PRIORITY) {
      const m = scopes.find((v) => v.kind === kind && pred(v));
      if (m) return m;
    }
    return null;
  };
  const blocking = pick((v) => !v.allowed);
  const warning = pick((v) => v.warning);
  return {
    ...policy,
    scopes,
    allowed: blocking === null,
    warning: warning !== null,
    reason: blocking?.reason ?? null,
    blockingKind: blocking?.kind ?? null,
    warningKind: warning?.kind ?? null,
    hasActiveCap: scopes.some((v) => v.capUSD !== null),
    reset,
  };
}

export async function spendingBudgetIn(
  sql: UsageSQL,
  input: { projectID: string | null; userID?: string | null; purpose?: UsagePurpose },
) {
  const purpose = input.purpose ?? "coding";
  const policy = await policyIn(sql, input.projectID);
  if (!isCappedUsagePurpose(purpose)) {
    return {
      ...policy,
      scopes: [] as UsageScopeDecision[],
      allowed: true,
      warning: false,
      reason: null,
      blockingKind: null as SpendingCapScope | null,
      warningKind: null as SpendingCapScope | null,
      hasActiveCap: false,
      reset: null as string | null,
    };
  }
  const hasCap =
    policy.kabiro.spendingUSD !== null ||
    (Boolean(input.projectID) && policy.effective.spendingUSD !== null);
  const usage = hasCap
    ? await queryCurrentMonthUsageIn(sql, input.projectID, policy.timezone)
    : undefined;
  return buildSpendingBudget({ policy, usage, projectID: input.projectID });
}

const DENIAL_MESSAGES: Record<SpendingCapScope, string> = {
  project:
    "This Project's monthly spending cap is used. New work can start after reset or an allowance increase.",
  installation:
    "The installation monthly spending cap is used. Ask a System Manager to review Usage & limits.",
};

export async function assertSpendingBudgetIn(
  _database: Pick<ReturnType<typeof createDatabase>, "client" | "db">,
  sql: UsageSQL,
  input: {
    projectID: string | null;
    userID?: string | null;
    purpose: UsagePurpose;
    provider?: string | undefined;
    modelID?: string | undefined;
    modelConnection?: { connectionID: string; version: number } | undefined;
    role?: "planning" | "build" | undefined;
  },
) {
  const budget = await spendingBudgetIn(sql, {
    projectID: input.projectID,
    userID: input.userID ?? null,
    purpose: input.purpose,
  });
  if (!budget.allowed)
    throw new CommandError(
      "conflict",
      (budget.blockingKind && DENIAL_MESSAGES[budget.blockingKind]) ||
        "The monthly spending cap is used. New work can start after reset or an allowance increase.",
    );
  return budget;
}

export async function spendingStatusForUser(
  sql: UsageSQL,
  actorID: string,
  projectID: string,
  isProjectManager: boolean,
): Promise<SpendingStatusView> {
  const budget = await spendingBudgetIn(sql, { projectID, userID: actorID, purpose: "coding" });
  const byKind = (kind: SpendingCapScope) => budget.scopes.find((s) => s.kind === kind);
  const proj = byKind("project");
  const inst = byKind("installation");
  return {
    allowed: budget.allowed,
    warning: budget.warning,
    blockingKind: budget.blockingKind,
    warningKind: budget.warningKind,
    reset: budget.reset,
    project:
      proj && proj.capUSD !== null
        ? {
            usedNanoUSD: isProjectManager ? proj.knownNanoUSD : "0",
            capUSD: proj.capUSD,
            warning: proj.warning,
            blocked: !proj.allowed,
          }
        : null,
    installationBlocked: inst ? !inst.allowed : false,
    installationWarning: inst ? inst.warning : false,
  };
}
