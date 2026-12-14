import { and, eq } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  installationSetting,
  modelSettings,
  projectMembership,
  project as projectTable,
} from "#db/schema";
import type { ModelProvider } from "#domain/models";
import {
  defaultExecutionPolicy,
  type ExecutionPolicy,
  effectiveExecutionPolicy,
  isCappedUsagePurpose,
  isUserAttributedUsagePurpose,
  type MemberSpendingCapRecord,
  parseStoredExecutionPolicy,
  resolveEffectiveMemberCap,
  type SpendingCapOverride,
  type SpendingCapScope,
  type SpendingStatusView,
  spendingCapOverride,
  spendingDecision,
  type UsagePurpose,
  type UsageScopeDecision,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { projectAccessIn, requireActiveAccountIn } from "../access/authority";
import { createContractRates } from "./contract-rates";

export const EXECUTION_POLICY_SETTING_KEY = "execution_policy";

export const minNullable = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

export async function authorizeUsageScopeIn(
  sql: UsageSQL,
  actorID: string,
  projectID: string | null,
  options: { manage?: boolean; lock?: boolean; systemDeniedMessage?: string } = {},
) {
  const { systemManager } = await requireActiveAccountIn(sql, actorID, options.lock ?? false);
  if (!projectID) {
    if (!systemManager) {
      throw new CommandError(
        "forbidden",
        options.systemDeniedMessage ?? "Kabiro usage requires System management",
      );
    }
    return { systemManager: true, manager: true };
  }
  const access = await projectAccessIn(sql, actorID, projectID, options.lock ?? false, {
    systemManager,
  });
  if (options.manage && !access.manage) {
    throw new CommandError("forbidden", "Project management is required");
  }
  return { systemManager, manager: access.manage };
}

export type GlobalExecutionPolicyPayload = {
  version: number;
  policy: ExecutionPolicy;
  timezone: string;
  updatedBy: string;
  updatedAt: string;
};

export type UsageSQL = ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;

export function monthLocalBounds(month: string): { startLocal: string; endLocal: string } {
  const [yearStr, monthStr] = month.split("-");
  const year = Number(yearStr);
  const m = Number(monthStr);
  const nextYear = m === 12 ? year + 1 : year;
  const nextMonth = m === 12 ? 1 : m + 1;
  return {
    startLocal: `${month}-01 00:00:00`,
    endLocal: `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01 00:00:00`,
  };
}

export const usagePeriodCte = (
  sql: UsageSQL,
  startLocal: string,
  endLocal: string,
  timezone: string,
) => sql`
  period AS (
    SELECT (${startLocal}::timestamp) AT TIME ZONE ${timezone} AS starts,
           (${endLocal}::timestamp) AT TIME ZONE ${timezone} AS ends
  )`;

export const usageIncompleteExpr = (sql: UsageSQL) =>
  sql`(operation.rate IS NULL OR operation.has_unknown OR (operation.steps = 0 AND operation.settled_at IS NOT NULL))`;

export const usageMetricColumns = (sql: UsageSQL) => sql`
  coalesce(sum(operation.known_nano_usd), 0)::text AS known_nano_usd,
  coalesce(sum(operation.known_nano_usd) FILTER (WHERE operation.purpose = 'coding'), 0)::text AS coding_nano_usd,
  coalesce(sum(operation.known_nano_usd) FILTER (WHERE operation.purpose <> 'coding'), 0)::text AS agent_nano_usd,
  coalesce(bool_or(${usageIncompleteExpr(sql)}), false) AS incomplete,
  coalesce(sum(operation.steps), 0)::int AS steps,
  coalesce(sum(operation.input_tokens), 0)::text AS input,
  coalesce(sum(operation.output_tokens), 0)::text AS output,
  coalesce(sum(operation.cache_read_tokens), 0)::text AS cache_read,
  coalesce(sum(operation.cache_write_tokens), 0)::text AS cache_write`;

export const usageCoalescedColumns = (sql: UsageSQL) => sql`
  coalesce(agg.known_nano_usd, '0') AS "knownNanoUSD",
  coalesce(agg.coding_nano_usd, '0') AS "codingNanoUSD",
  coalesce(agg.agent_nano_usd, '0') AS "agentNanoUSD",
  coalesce(agg.incomplete, false) AS incomplete,
  coalesce(agg.steps, 0)::int AS steps,
  coalesce(agg.input, '0') AS input,
  coalesce(agg.output, '0') AS output,
  coalesce(agg.cache_read, '0') AS "cacheRead",
  coalesce(agg.cache_write, '0') AS "cacheWrite"`;

export const usageScopeWhere = (
  sql: UsageSQL,
  projectID: string | null,
  actorID: string,
  manager: boolean,
) => sql`
  operation.created_at >= period.starts
  AND operation.created_at < period.ends
  AND operation.purpose <> 'probe'
  AND (${projectID}::uuid IS NULL OR operation.project_id = ${projectID}::uuid)
  AND (${manager} OR (operation.user_id = ${actorID}::uuid AND operation.purpose IN ('coding', 'requirements', 'wiki', 'setup')))`;

export function parseMemberSpendingCap(raw: unknown): {
  cap: SpendingCapOverride;
  version: number;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { cap: null, version: 0 };
  }
  const record = raw as Partial<MemberSpendingCapRecord>;
  const parsed = spendingCapOverride.safeParse(record.cap ?? null);
  return {
    cap: parsed.success ? parsed.data : null,
    version:
      typeof record.version === "number" && Number.isInteger(record.version) ? record.version : 0,
  };
}

export async function policyIn(sql: UsageSQL, projectID: string | null) {
  const db = drizzleTransaction(sql);
  const [kabiroRow] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, EXECUTION_POLICY_SETTING_KEY));
  const [projectRow] = projectID
    ? await db
        .select({ executionPolicy: projectTable.executionPolicy })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
    : [];
  const kabiroPayload = kabiroRow?.payload as Partial<GlobalExecutionPolicyPayload> | undefined;
  const projectRecord = projectRow?.executionPolicy ?? null;
  const kabiroPolicy = kabiroPayload?.policy
    ? parseStoredExecutionPolicy(kabiroPayload.policy)
    : defaultExecutionPolicy();
  const projectPolicy = projectRecord ? parseStoredExecutionPolicy(projectRecord.policy) : null;
  const timezone =
    typeof kabiroPayload?.timezone === "string" && kabiroPayload.timezone.length > 0
      ? kabiroPayload.timezone
      : "UTC";
  return {
    kabiro: kabiroPolicy,
    project: projectPolicy,
    effective: effectiveExecutionPolicy(kabiroPolicy, projectPolicy),
    timezone,
    version: Number(projectID ? (projectRecord?.version ?? 0) : (kabiroPayload?.version ?? 0)),
  };
}

export type CurrentMonthUsageRow = {
  kabiroCost: string;
  kabiroUnknown: boolean;
  kabiroCodingCost: string;
  kabiroAgentCost: string;
  projectCost: string;
  projectUnknown: boolean;
  projectCodingCost: string;
  projectAgentCost: string;
  userGlobalCost: string;
  userGlobalUnknown: boolean;
  userProjectCost: string;
  userProjectUnknown: boolean;
  currentMonth: string;
  reset: Date;
};

export async function queryCurrentMonthUsageIn(
  sql: UsageSQL,
  projectID: string | null,
  userID: string | null,
  timezone: string,
): Promise<CurrentMonthUsageRow | undefined> {
  const [usage] = await sql<CurrentMonthUsageRow[]>`
    WITH period AS (
      SELECT date_trunc('month',now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone} AS starts,
        (date_trunc('month',now() AT TIME ZONE ${timezone})+interval '1 month') AT TIME ZONE ${timezone} AS ends,
        to_char(now() AT TIME ZONE ${timezone}, 'YYYY-MM') AS current_month
    ),
    rows AS (
      SELECT operation.id, operation.project_id, operation.user_id, operation.purpose,
        operation.known_nano_usd,
        ${usageIncompleteExpr(sql)} AS unknown
      FROM period
      LEFT JOIN kabiro.usage_operation operation
        ON operation.created_at >= period.starts
        AND operation.created_at < period.ends
        AND operation.purpose <> 'probe'
    )
    SELECT
      coalesce(sum(known_nano_usd), 0)::text AS "kabiroCost",
      coalesce(bool_or(unknown) FILTER (WHERE id IS NOT NULL), false) AS "kabiroUnknown",
      coalesce(sum(known_nano_usd) FILTER (WHERE purpose = 'coding'), 0)::text AS "kabiroCodingCost",
      coalesce(sum(known_nano_usd) FILTER (WHERE purpose <> 'coding'), 0)::text AS "kabiroAgentCost",
      coalesce(sum(known_nano_usd) FILTER (WHERE project_id = ${projectID}::uuid), 0)::text AS "projectCost",
      coalesce(bool_or(unknown) FILTER (WHERE id IS NOT NULL AND project_id = ${projectID}::uuid), false) AS "projectUnknown",
      coalesce(sum(known_nano_usd) FILTER (WHERE purpose = 'coding' AND project_id = ${projectID}::uuid), 0)::text AS "projectCodingCost",
      coalesce(sum(known_nano_usd) FILTER (WHERE purpose <> 'coding' AND project_id = ${projectID}::uuid), 0)::text AS "projectAgentCost",
      coalesce(sum(known_nano_usd) FILTER (
        WHERE user_id = ${userID}::uuid
          AND purpose IN ('coding', 'requirements', 'wiki', 'setup')
      ), 0)::text AS "userGlobalCost",
      coalesce(bool_or(unknown) FILTER (
        WHERE id IS NOT NULL
          AND user_id = ${userID}::uuid
          AND purpose IN ('coding', 'requirements', 'wiki', 'setup')
      ), false) AS "userGlobalUnknown",
      coalesce(sum(known_nano_usd) FILTER (
        WHERE project_id = ${projectID}::uuid
          AND user_id = ${userID}::uuid
          AND purpose IN ('coding', 'requirements', 'wiki', 'setup')
      ), 0)::text AS "userProjectCost",
      coalesce(bool_or(unknown) FILTER (
        WHERE id IS NOT NULL
          AND project_id = ${projectID}::uuid
          AND user_id = ${userID}::uuid
          AND purpose IN ('coding', 'requirements', 'wiki', 'setup')
      ), false) AS "userProjectUnknown",
      (SELECT current_month FROM period) AS "currentMonth",
      (SELECT ends FROM period) AS reset
    FROM rows`;
  return usage;
}

async function readUserCapOverridesIn(
  sql: UsageSQL,
  projectID: string | null,
  userID: string | null,
) {
  if (!userID) {
    return {
      globalOverride: null as SpendingCapOverride,
      projectOverride: null as SpendingCapOverride,
    };
  }
  const db = drizzleTransaction(sql);
  const [accountRow] = await db
    .select({ spendingCap: accountAccess.spendingCap })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID));
  const [memberRow] = projectID
    ? await db
        .select({ spendingCap: projectMembership.spendingCap })
        .from(projectMembership)
        .where(
          and(eq(projectMembership.projectId, projectID), eq(projectMembership.userId, userID)),
        )
    : [];
  return {
    globalOverride: parseMemberSpendingCap(accountRow?.spendingCap).cap,
    projectOverride: parseMemberSpendingCap(memberRow?.spendingCap).cap,
  };
}

export function buildSpendingBudget(input: {
  policy: Awaited<ReturnType<typeof policyIn>>;
  usage: CurrentMonthUsageRow | undefined;
  projectID: string | null;
  userID: string | null;
  includeUserCaps: boolean;
  globalOverride: SpendingCapOverride;
  projectOverride: SpendingCapOverride;
}) {
  const { policy, usage, projectID, userID, includeUserCaps, globalOverride, projectOverride } =
    input;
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

  if (includeUserCaps && userID) {
    const globalUserCap = resolveEffectiveMemberCap(policy.kabiro.defaultUserUSD, globalOverride);
    entries.push({
      kind: "installation-user",
      scope: userID,
      capUSD: globalUserCap,
      cost: usage?.userGlobalCost ?? "0",
      unknown: usage?.userGlobalUnknown ?? false,
    });
    if (projectID) {
      const projectMemberCap = resolveEffectiveMemberCap(
        policy.project?.defaultUserUSD ?? null,
        projectOverride,
      );
      entries.push({
        kind: "project-member",
        scope: projectID,
        capUSD: projectMemberCap,
        cost: usage?.userProjectCost ?? "0",
        unknown: usage?.userProjectUnknown ?? false,
      });
    }
  }

  const scopes: UsageScopeDecision[] = entries.map((entry) => ({
    ...spendingDecision({
      capUSD: entry.capUSD,
      knownNanoUSD: BigInt(entry.cost),
      unknown: entry.unknown,
    }),
    kind: entry.kind,
    scope: entry.scope,
    capUSD: entry.capUSD,
    incomplete: entry.unknown,
    knownNanoUSD: entry.cost,
    reset,
  }));

  const priority: readonly SpendingCapScope[] = [
    "installation-user",
    "project-member",
    "project",
    "installation",
  ];
  const byPriority = (predicate: (value: UsageScopeDecision) => boolean) => {
    for (const kind of priority) {
      const match = scopes.find((value) => value.kind === kind && predicate(value));
      if (match) return match;
    }
    return null;
  };
  const blocking = byPriority((value) => !value.allowed);
  const warningScope = byPriority((value) => value.warning);
  const hasActiveCap = scopes.some((value) => value.capUSD !== null);

  return {
    ...policy,
    scopes,
    allowed: blocking === null,
    warning: warningScope !== null,
    reason: blocking?.reason ?? null,
    blockingKind: blocking?.kind ?? null,
    warningKind: warningScope?.kind ?? null,
    hasActiveCap,
    reset,
  };
}

export async function spendingBudgetIn(
  sql: UsageSQL,
  input: {
    projectID: string | null;
    userID?: string | null;
    purpose?: UsagePurpose;
  },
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
  const includeUserCaps = isUserAttributedUsagePurpose(purpose) && Boolean(input.userID);
  const userID = includeUserCaps ? (input.userID ?? null) : null;
  const [usage, overrides] = await Promise.all([
    queryCurrentMonthUsageIn(sql, input.projectID, userID, policy.timezone),
    readUserCapOverridesIn(sql, input.projectID, userID),
  ]);
  return buildSpendingBudget({
    policy,
    usage,
    projectID: input.projectID,
    userID,
    includeUserCaps,
    globalOverride: overrides.globalOverride,
    projectOverride: overrides.projectOverride,
  });
}

function spendingDenialMessage(blockingKind: SpendingCapScope | null): string {
  switch (blockingKind) {
    case "installation-user":
      return "Your personal monthly spending cap is used. New work can start after reset or an allowance increase.";
    case "project-member":
      return "Your monthly spending cap for this Project is used. New work can start after reset or an allowance increase.";
    case "project":
      return "This Project's monthly spending cap is used. New work can start after reset or an allowance increase.";
    case "installation":
      return "The installation monthly spending cap is used. Ask a System Manager to review Usage & limits.";
    default:
      return "The monthly spending cap is used. New work can start after reset or an allowance increase.";
  }
}

async function resolveConnectionProviderIn(
  sql: UsageSQL,
  connection: { connectionID: string; version: number } | undefined,
  role?: "planning" | "build",
): Promise<ModelProvider | undefined> {
  const db = drizzleTransaction(sql);
  let target = connection;
  if (!target && role) {
    const [roleRow] = await db
      .select({
        connectionID: modelSettings.connectionId,
        version: modelSettings.connectionVersion,
      })
      .from(modelSettings)
      .where(and(eq(modelSettings.scopeType, "role_connection"), eq(modelSettings.scopeKey, role)));
    if (roleRow?.connectionID && roleRow.version !== null) {
      target = { connectionID: roleRow.connectionID, version: roleRow.version };
    }
  }
  if (!target) return undefined;
  const [row] = await db
    .select({
      settings: modelSettings.settings,
    })
    .from(modelSettings)
    .where(
      and(
        eq(modelSettings.scopeType, "connection"),
        eq(modelSettings.connectionId, target.connectionID),
        eq(modelSettings.connectionVersion, target.version),
      ),
    );
  const provider = row?.settings?.["provider"];
  return typeof provider === "string" ? (provider as ModelProvider) : undefined;
}

export async function assertSpendingBudgetIn(
  database: Pick<ReturnType<typeof createDatabase>, "client" | "db">,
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
  if (!budget.allowed) {
    throw new CommandError("conflict", spendingDenialMessage(budget.blockingKind));
  }
  if (budget.hasActiveCap && input.modelID) {
    const role = input.role ?? (input.purpose === "coding" ? "build" : "planning");
    const envProvider = process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai";
    const provider =
      input.provider ??
      (await resolveConnectionProviderIn(sql, input.modelConnection, role)) ??
      envProvider;
    const tx = sql === database.client ? undefined : (sql as DatabaseTransaction);
    const rate = await createContractRates(database as ReturnType<typeof createDatabase>).get(
      provider,
      input.modelID,
      tx,
    );
    if (!rate || rate.tiers.some((tier) => tier.input === null || tier.output === null)) {
      throw new CommandError(
        "conflict",
        "A monthly spending cap is active, so this model needs known input and output prices before starting. Set contract prices in Usage & limits.",
      );
    }
  }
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
  const toCap = (scope: UsageScopeDecision | undefined, maskSpend = false) =>
    scope && scope.capUSD !== null
      ? {
          usedNanoUSD: maskSpend ? "0" : scope.knownNanoUSD,
          capUSD: scope.capUSD,
          warning: scope.warning,
          blocked: !scope.allowed,
        }
      : null;
  const inst = byKind("installation");

  return {
    allowed: budget.allowed,
    warning: budget.warning,
    blockingKind: budget.blockingKind,
    warningKind: budget.warningKind,
    reset: budget.reset,
    personal: toCap(byKind("installation-user")),
    projectMember: toCap(byKind("project-member")),
    // Non-managers see project cap limit & warning/blocked state; managers also see exact project dollar spend.
    project: toCap(byKind("project"), !isProjectManager),
    installationBlocked: inst ? !inst.allowed : false,
    installationWarning: inst ? inst.warning : false,
  };
}
