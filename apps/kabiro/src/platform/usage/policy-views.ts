import { and, asc, eq, gte, lt, ne, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { usageOperation } from "#db/schema";
import { type UsageSettingsView, type UsageSummaryRow, usageMonth } from "#domain/usage";
import {
  buildSpendingBudget,
  monthLocalBounds,
  type policyIn,
  queryCurrentMonthUsageIn,
} from "./budget";

type DB = ReturnType<typeof createDatabase>["client"];

function buildAvailableMonths(currentMonth: string, count = 13): string[] {
  let [year, month] = currentMonth.split("-").map(Number) as [number, number];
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

async function queryMonthSummary(
  client: DB,
  input: {
    projectID: string | null;
    actorID: string;
    manager: boolean;
    timezone: string;
    month: string;
  },
): Promise<UsageSummaryRow[]> {
  const { startLocal, endLocal } = monthLocalBounds(input.month);
  const [bounds] = await client<Array<{ starts: Date | string; ends: Date | string }>>`
    SELECT (${startLocal}::timestamp) AT TIME ZONE ${input.timezone} AS starts,
           (${endLocal}::timestamp) AT TIME ZONE ${input.timezone} AS ends`;
  const starts = bounds?.starts ? new Date(bounds.starts) : new Date();
  const ends = bounds?.ends ? new Date(bounds.ends) : new Date();

  const db = drizzleTransaction(client);
  const incompleteExpr = query<boolean>`(${usageOperation.rate} IS NULL OR ${usageOperation.hasUnknown} OR (${usageOperation.steps} = 0 AND ${usageOperation.settledAt} IS NOT NULL))`;

  const conditions = [
    gte(usageOperation.createdAt, starts),
    lt(usageOperation.createdAt, ends),
    ne(usageOperation.purpose, "probe"),
  ];
  if (input.projectID) conditions.push(eq(usageOperation.projectId, input.projectID));
  if (!input.manager) conditions.push(eq(usageOperation.userId, input.actorID));

  const rows = await db
    .select({
      provider: usageOperation.provider,
      model: usageOperation.model,
      purpose: usageOperation.purpose,
      knownNanoUSD: query<string>`coalesce(sum(${usageOperation.knownNanoUsd}), 0)::text`,
      incomplete: query<boolean>`coalesce(bool_or(${incompleteExpr}), false)`,
      steps: query<number>`coalesce(sum(${usageOperation.steps}), 0)::int`,
      input: query<string>`coalesce(sum(${usageOperation.inputTokens}), 0)::text`,
      output: query<string>`coalesce(sum(${usageOperation.outputTokens}), 0)::text`,
      cacheRead: query<string>`coalesce(sum(${usageOperation.cacheReadTokens}), 0)::text`,
      cacheWrite: query<string>`coalesce(sum(${usageOperation.cacheWriteTokens}), 0)::text`,
    })
    .from(usageOperation)
    .where(and(...conditions))
    .groupBy(usageOperation.provider, usageOperation.model, usageOperation.purpose)
    .orderBy(asc(usageOperation.purpose), asc(usageOperation.provider), asc(usageOperation.model));

  return rows;
}

function sumTotalSpend(summary: readonly UsageSummaryRow[]) {
  let known = 0n;
  let coding = 0n;
  let agent = 0n;
  let incomplete = false;
  for (const row of summary) {
    const nano = BigInt(row.knownNanoUSD);
    known += nano;
    if (row.purpose === "coding") coding += nano;
    else agent += nano;
    if (row.incomplete) incomplete = true;
  }
  return {
    knownNanoUSD: known.toString(),
    codingNanoUSD: coding.toString(),
    agentNanoUSD: agent.toString(),
    incomplete,
  };
}

export async function readUsageSettingsView(input: {
  client: DB;
  actorID: string;
  projectID: string | null;
  rights: { systemManager: boolean; manager: boolean };
  policy: Awaited<ReturnType<typeof policyIn>>;
  month?: string | undefined;
  allocation: { sandboxes: number; cpuMilli: number; memoryMiB: number };
}): Promise<UsageSettingsView> {
  const { client, actorID, projectID, rights, policy } = input;
  const requestedMonth = input.month ? usageMonth.parse(input.month) : null;

  const currentUsage = await queryCurrentMonthUsageIn(client, projectID, policy.timezone);
  const currentMonth = currentUsage.currentMonth;
  const selectedMonth = requestedMonth ?? currentMonth;
  const summary = await queryMonthSummary(client, {
    projectID,
    actorID,
    manager: rights.manager,
    timezone: policy.timezone,
    month: selectedMonth,
  });

  const availableMonths = buildAvailableMonths(currentMonth);
  if (!availableMonths.includes(selectedMonth)) {
    availableMonths.push(selectedMonth);
    availableMonths.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  }

  const budget = buildSpendingBudget({ policy, usage: currentUsage, projectID });
  const scopes = rights.systemManager
    ? budget.scopes
    : budget.scopes
        .filter((s) => s.kind !== "installation")
        .map((s) => (!rights.manager && s.kind === "project" ? { ...s, knownNanoUSD: "0" } : s));

  return {
    selectedMonth,
    currentMonth,
    availableMonths,
    isCurrentMonth: selectedMonth === currentMonth,
    totalSpend: sumTotalSpend(summary),
    kabiro:
      rights.systemManager || rights.manager
        ? policy.kabiro
        : { ...policy.kabiro, spendingUSD: null },
    project: policy.project,
    effective: policy.effective,
    timezone: policy.timezone,
    version: policy.version,
    canEdit: rights.manager,
    allowed: budget.allowed,
    reason: budget.reason,
    blockingKind: budget.blockingKind,
    scopes,
    summary,
    detailScope: !projectID ? "kabiro" : rights.manager ? "project" : "own",
    allocation: input.allocation,
  };
}
