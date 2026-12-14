import type { createDatabase } from "#db/client";
import {
  type ExecutionPolicy,
  parseStoredExecutionPolicy,
  resolveEffectiveMemberCap,
  spendingDecision,
  type UsageDeveloperBreakdownRow,
  type UsageProjectBreakdownRow,
  type UsageSettingsView,
  type UsageSummaryRow,
  usageMonth,
} from "#domain/usage";
import {
  buildSpendingBudget,
  minNullable,
  monthLocalBounds,
  parseMemberSpendingCap,
  type policyIn,
  queryCurrentMonthUsageIn,
  usageCoalescedColumns,
  usageIncompleteExpr,
  usageMetricColumns,
  usagePeriodCte,
  usageScopeWhere,
} from "./budget";

type DB = ReturnType<typeof createDatabase>["client"];

type UsageMetricFields = {
  knownNanoUSD: string;
  codingNanoUSD: string;
  agentNanoUSD: string;
  incomplete: boolean;
  steps: number;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
};

export function buildAvailableMonths(currentMonth: string, count = 13): string[] {
  const [yStr, mStr] = currentMonth.split("-");
  let year = Number(yStr);
  let month = Number(mStr);
  const months: string[] = [];
  for (let i = 0; i < count; i++) {
    months.push(`${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`);
    if (--month === 0) {
      month = 12;
      year -= 1;
    }
  }
  return months;
}

const pickMetrics = (row: UsageMetricFields): UsageMetricFields => ({
  knownNanoUSD: row.knownNanoUSD,
  codingNanoUSD: row.codingNanoUSD,
  agentNanoUSD: row.agentNanoUSD,
  incomplete: row.incomplete,
  steps: row.steps,
  input: row.input,
  output: row.output,
  cacheRead: row.cacheRead,
  cacheWrite: row.cacheWrite,
});

async function querySelectedMonthTotals(
  client: DB,
  projectID: string | null,
  actorID: string,
  manager: boolean,
  timezone: string,
  month: string,
) {
  const { startLocal, endLocal } = monthLocalBounds(month);
  const [row] = await client<
    Array<Pick<UsageMetricFields, "knownNanoUSD" | "codingNanoUSD" | "agentNanoUSD" | "incomplete">>
  >`
    WITH ${usagePeriodCte(client, startLocal, endLocal, timezone)}
    SELECT
      coalesce(sum(operation.known_nano_usd), 0)::text AS "knownNanoUSD",
      coalesce(sum(operation.known_nano_usd) FILTER (WHERE operation.purpose = 'coding'), 0)::text AS "codingNanoUSD",
      coalesce(sum(operation.known_nano_usd) FILTER (WHERE operation.purpose <> 'coding'), 0)::text AS "agentNanoUSD",
      coalesce(bool_or(${usageIncompleteExpr(client)}), false) AS incomplete
    FROM kabiro.usage_operation operation
    CROSS JOIN period
    WHERE ${usageScopeWhere(client, projectID, actorID, manager)}`;
  return row ?? { knownNanoUSD: "0", codingNanoUSD: "0", agentNanoUSD: "0", incomplete: false };
}

async function queryProjectBreakdowns(
  client: DB,
  kabiroPolicy: ExecutionPolicy,
  timezone: string,
  month: string,
): Promise<UsageProjectBreakdownRow[]> {
  const { startLocal, endLocal } = monthLocalBounds(month);
  const rows = await client<
    Array<
      UsageMetricFields & {
        projectID: string;
        projectName: string;
        projectSlug: string;
        executionPolicy: { policy?: unknown } | null;
      }
    >
  >`
    WITH ${usagePeriodCte(client, startLocal, endLocal, timezone)},
    agg AS (
      SELECT operation.project_id, ${usageMetricColumns(client)}
      FROM kabiro.usage_operation operation
      CROSS JOIN period
      WHERE operation.created_at >= period.starts
        AND operation.created_at < period.ends
        AND operation.purpose <> 'probe'
        AND operation.project_id IS NOT NULL
      GROUP BY operation.project_id
    )
    SELECT
      proj.id AS "projectID",
      proj.name AS "projectName",
      proj.slug AS "projectSlug",
      proj.execution_policy AS "executionPolicy",
      ${usageCoalescedColumns(client)}
    FROM kabiro.project proj
    LEFT JOIN agg ON agg.project_id = proj.id
    ORDER BY coalesce(agg.known_nano_usd, '0')::bigint DESC, proj.name ASC`;

  return rows.map((row) => {
    const projectPolicy = row.executionPolicy?.policy
      ? parseStoredExecutionPolicy(row.executionPolicy.policy)
      : null;
    const effectiveCapUSD = minNullable(
      kabiroPolicy.spendingUSD,
      projectPolicy?.spendingUSD ?? null,
    );
    const decision = spendingDecision({
      capUSD: effectiveCapUSD,
      knownNanoUSD: BigInt(row.knownNanoUSD),
      unknown: row.incomplete,
    });
    return {
      projectID: row.projectID,
      projectName: row.projectName,
      projectSlug: row.projectSlug,
      ...pickMetrics(row),
      effectiveCapUSD,
      warning: decision.warning,
      blocked: !decision.allowed,
    };
  });
}

async function queryAutomatedRow(
  client: DB,
  projectID: string | null,
  timezone: string,
  month: string,
): Promise<UsageDeveloperBreakdownRow | null> {
  const { startLocal, endLocal } = monthLocalBounds(month);
  const [row] = await client<Array<UsageMetricFields & { rowCount: number }>>`
    WITH ${usagePeriodCte(client, startLocal, endLocal, timezone)},
    agg AS (
      SELECT count(*)::int AS row_count, ${usageMetricColumns(client)}
      FROM kabiro.usage_operation operation
      CROSS JOIN period
      WHERE operation.created_at >= period.starts
        AND operation.created_at < period.ends
        AND operation.purpose <> 'probe'
        AND (operation.purpose IN ('research', 'learning') OR operation.user_id IS NULL)
        AND (${projectID}::uuid IS NULL OR operation.project_id = ${projectID}::uuid)
    )
    SELECT agg.row_count AS "rowCount", ${usageCoalescedColumns(client)} FROM agg`;
  if (!row || row.rowCount === 0) return null;
  return {
    kind: "automated",
    userID: null,
    name: "Automated / System",
    email: null,
    active: true,
    formerMember: false,
    ...pickMetrics(row),
    capOverride: null,
    capVersion: 0,
    effectiveCapUSD: null,
    warning: false,
    blocked: false,
  };
}

async function queryDeveloperBreakdowns(
  client: DB,
  input: {
    actorID: string;
    projectID: string | null;
    manager: boolean;
    defaultCapUSD: number | null;
    scopeTotalCapUSD: number | null;
    timezone: string;
    month: string;
  },
): Promise<UsageDeveloperBreakdownRow[]> {
  const { startLocal, endLocal } = monthLocalBounds(input.month);
  type DevDbRow = UsageMetricFields & {
    userID: string;
    name: string;
    email: string;
    active: boolean;
    formerMember: boolean;
    spendingCap: unknown;
  };

  const rows = !input.projectID
    ? // Installation scope (System Manager only): all active users + any user with spend in period.
      await client<DevDbRow[]>`
        WITH ${usagePeriodCte(client, startLocal, endLocal, input.timezone)},
        agg AS (
          SELECT operation.user_id, ${usageMetricColumns(client)}
          FROM kabiro.usage_operation operation
          CROSS JOIN period
          WHERE operation.created_at >= period.starts
            AND operation.created_at < period.ends
            AND operation.purpose IN ('coding', 'requirements', 'wiki', 'setup')
            AND operation.user_id IS NOT NULL
          GROUP BY operation.user_id
        )
        SELECT
          usr.id AS "userID", usr.name, usr.email,
          (acc.disabled_at IS NULL AND acc.directory_disabled_at IS NULL) AS active,
          false AS "formerMember",
          acc.spending_cap AS "spendingCap",
          ${usageCoalescedColumns(client)}
        FROM auth."user" usr
        LEFT JOIN kabiro.account_access acc ON acc.user_id = usr.id
        LEFT JOIN agg ON agg.user_id = usr.id
        WHERE (acc.disabled_at IS NULL AND acc.directory_disabled_at IS NULL)
           OR agg.user_id IS NOT NULL
           OR acc.spending_cap IS NOT NULL
        ORDER BY coalesce(agg.known_nano_usd, '0')::bigint DESC, usr.name ASC`
    : // Project scope: managers see all project members + former members with spend; regular members see self only.
      await client<DevDbRow[]>`
        WITH ${usagePeriodCte(client, startLocal, endLocal, input.timezone)},
        agg AS (
          SELECT operation.user_id, ${usageMetricColumns(client)}
          FROM kabiro.usage_operation operation
          CROSS JOIN period
          WHERE operation.created_at >= period.starts
            AND operation.created_at < period.ends
            AND operation.project_id = ${input.projectID}::uuid
            AND operation.purpose IN ('coding', 'requirements', 'wiki', 'setup')
            AND operation.user_id IS NOT NULL
            AND (${input.manager} OR operation.user_id = ${input.actorID}::uuid)
          GROUP BY operation.user_id
        ),
        people AS (
          SELECT pm.user_id, false AS former_member, pm.spending_cap
          FROM kabiro.project_membership pm
          WHERE pm.project_id = ${input.projectID}::uuid
            AND (${input.manager} OR pm.user_id = ${input.actorID}::uuid)
          UNION ALL
          SELECT agg.user_id, true AS former_member, NULL::jsonb AS spending_cap
          FROM agg
          WHERE NOT EXISTS (
            SELECT 1 FROM kabiro.project_membership pm
            WHERE pm.project_id = ${input.projectID}::uuid AND pm.user_id = agg.user_id
          )
        )
        SELECT
          usr.id AS "userID", usr.name, usr.email,
          (acc.disabled_at IS NULL AND acc.directory_disabled_at IS NULL) AS active,
          people.former_member AS "formerMember",
          people.spending_cap AS "spendingCap",
          ${usageCoalescedColumns(client)}
        FROM people
        JOIN auth."user" usr ON usr.id = people.user_id
        LEFT JOIN kabiro.account_access acc ON acc.user_id = usr.id
        LEFT JOIN agg ON agg.user_id = people.user_id
        ORDER BY coalesce(agg.known_nano_usd, '0')::bigint DESC, people.former_member ASC, usr.name ASC`;

  const mapped: UsageDeveloperBreakdownRow[] = rows.map((row) => {
    const parsed = parseMemberSpendingCap(row.spendingCap);
    const resolvedCap = row.formerMember
      ? null
      : resolveEffectiveMemberCap(input.defaultCapUSD, parsed.cap);
    const effectiveCapUSD =
      resolvedCap === null ? null : minNullable(resolvedCap, input.scopeTotalCapUSD);
    const decision = spendingDecision({
      capUSD: effectiveCapUSD,
      knownNanoUSD: BigInt(row.knownNanoUSD),
      unknown: row.incomplete,
    });
    return {
      kind: "user",
      userID: row.userID,
      name: row.name,
      email: row.email,
      active: row.active,
      formerMember: row.formerMember,
      ...pickMetrics(row),
      capOverride: parsed.cap,
      capVersion: parsed.version,
      effectiveCapUSD,
      warning: decision.warning,
      blocked: !decision.allowed,
    };
  });

  if (input.manager) {
    const automated = await queryAutomatedRow(client, input.projectID, input.timezone, input.month);
    if (automated) mapped.push(automated);
  }
  return mapped;
}

async function querySummaryRows(
  client: DB,
  projectID: string | null,
  actorID: string,
  manager: boolean,
  timezone: string,
  month: string,
): Promise<UsageSummaryRow[]> {
  const { startLocal, endLocal } = monthLocalBounds(month);
  return client<UsageSummaryRow[]>`
    WITH ${usagePeriodCte(client, startLocal, endLocal, timezone)}
    SELECT operation.provider, operation.model, operation.purpose,
      coalesce(sum(operation.known_nano_usd), 0)::text AS "knownNanoUSD",
      coalesce(bool_or(${usageIncompleteExpr(client)}), false) AS incomplete,
      coalesce(sum(operation.steps), 0)::int AS steps,
      coalesce(sum(operation.input_tokens), 0)::text AS input,
      coalesce(sum(operation.output_tokens), 0)::text AS output,
      coalesce(sum(operation.cache_read_tokens), 0)::text AS "cacheRead",
      coalesce(sum(operation.cache_write_tokens), 0)::text AS "cacheWrite"
    FROM kabiro.usage_operation operation
    CROSS JOIN period
    WHERE ${usageScopeWhere(client, projectID, actorID, manager)}
    GROUP BY operation.provider, operation.model, operation.purpose
    ORDER BY operation.purpose, operation.provider, operation.model`;
}

export async function readUsageSettingsView(input: {
  client: DB;
  actorID: string;
  projectID: string | null;
  rights: { systemManager: boolean; manager: boolean };
  policy: Awaited<ReturnType<typeof policyIn>>;
  month?: string | undefined;
  allocation: { sandboxes: number; cpuMilli: number; memoryMiB: number };
  globalOverride: ReturnType<typeof parseMemberSpendingCap>["cap"];
  projectOverride: ReturnType<typeof parseMemberSpendingCap>["cap"];
}): Promise<UsageSettingsView> {
  const { client, actorID, projectID, rights, policy } = input;
  const currentUsage = await queryCurrentMonthUsageIn(client, projectID, actorID, policy.timezone);
  const currentMonth = currentUsage?.currentMonth ?? new Date().toISOString().slice(0, 7);
  const selectedMonth = input.month ? usageMonth.parse(input.month) : currentMonth;
  const availableMonths = buildAvailableMonths(currentMonth);
  if (!availableMonths.includes(selectedMonth)) {
    availableMonths.push(selectedMonth);
    availableMonths.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  }

  const [totalSpend, summary, projects, developers] = await Promise.all([
    querySelectedMonthTotals(
      client,
      projectID,
      actorID,
      rights.manager,
      policy.timezone,
      selectedMonth,
    ),
    querySummaryRows(client, projectID, actorID, rights.manager, policy.timezone, selectedMonth),
    !projectID && rights.systemManager
      ? queryProjectBreakdowns(client, policy.kabiro, policy.timezone, selectedMonth)
      : Promise.resolve([]),
    queryDeveloperBreakdowns(client, {
      actorID,
      projectID,
      manager: rights.manager,
      defaultCapUSD: projectID
        ? (policy.project?.defaultUserUSD ?? null)
        : policy.kabiro.defaultUserUSD,
      scopeTotalCapUSD: projectID ? policy.effective.spendingUSD : policy.kabiro.spendingUSD,
      timezone: policy.timezone,
      month: selectedMonth,
    }),
  ]);

  const budget = buildSpendingBudget({
    policy,
    usage: currentUsage,
    projectID,
    userID: actorID,
    includeUserCaps: true,
    globalOverride: input.globalOverride,
    projectOverride: input.projectOverride,
  });

  // Non-System Managers may see inherited status, never Installation dollar totals or another Project's consumption.
  const visibleScopes = rights.systemManager
    ? budget.scopes.filter((scope) =>
        projectID ? true : scope.kind === "installation" || scope.kind === "installation-user",
      )
    : budget.scopes
        .filter((scope) => scope.kind !== "installation")
        .map((scope) =>
          !rights.manager && scope.kind === "project" ? { ...scope, knownNanoUSD: "0" } : scope,
        );

  // Regular members must never see installation-wide spending cap figures.
  const visibleKabiroPolicy =
    rights.systemManager || rights.manager
      ? policy.kabiro
      : { ...policy.kabiro, spendingUSD: null, defaultUserUSD: null };

  return {
    selectedMonth,
    currentMonth,
    availableMonths,
    isCurrentMonth: selectedMonth === currentMonth,
    totalSpend,
    kabiro: visibleKabiroPolicy,
    project: policy.project,
    effective: policy.effective,
    timezone: policy.timezone,
    version: policy.version,
    canEdit: rights.manager,
    canExport: true,
    allowed: budget.allowed,
    reason: budget.reason,
    blockingKind: budget.blockingKind,
    scopes: visibleScopes,
    projects,
    developers,
    summary,
    detailScope: !projectID ? "kabiro" : rights.manager ? "project" : "own",
    allocation: input.allocation,
  };
}
