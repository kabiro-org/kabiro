import { and, asc, eq, gte, lt, ne, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { usageOperation } from "#db/schema";
import { type UsageSettingsView, type UsageSummaryRow, usageMonth } from "#domain/usage";
import type { policyIn } from "./policy";

export function monthLocalBounds(month: string): { startLocal: string; endLocal: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const nextYear = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  return {
    startLocal: `${month}-01 00:00:00`,
    endLocal: `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01 00:00:00`,
  };
}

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
  const conditions = [
    gte(usageOperation.createdAt, starts),
    lt(usageOperation.createdAt, ends),
    ne(usageOperation.purpose, "probe"),
  ];
  if (input.projectID) conditions.push(eq(usageOperation.projectId, input.projectID));
  if (!input.manager) conditions.push(eq(usageOperation.userId, input.actorID));

  return db
    .select({
      provider: usageOperation.provider,
      model: usageOperation.model,
      purpose: usageOperation.purpose,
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
}

function sumTotalTokens(summary: readonly UsageSummaryRow[]) {
  let input = 0n;
  let output = 0n;
  let cacheRead = 0n;
  let cacheWrite = 0n;
  let steps = 0;
  for (const row of summary) {
    input += BigInt(row.input);
    output += BigInt(row.output);
    cacheRead += BigInt(row.cacheRead);
    cacheWrite += BigInt(row.cacheWrite);
    steps += row.steps;
  }
  return {
    input: input.toString(),
    output: output.toString(),
    cacheRead: cacheRead.toString(),
    cacheWrite: cacheWrite.toString(),
    steps,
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
  const [period] = await client<Array<{ currentMonth: string }>>`
    SELECT to_char(now() AT TIME ZONE ${policy.timezone}, 'YYYY-MM') AS "currentMonth"`;
  const currentMonth = period?.currentMonth ?? new Date().toISOString().slice(0, 7);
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

  return {
    selectedMonth,
    currentMonth,
    availableMonths,
    isCurrentMonth: selectedMonth === currentMonth,
    totalTokens: sumTotalTokens(summary),
    kabiro: policy.kabiro,
    project: policy.project,
    effective: policy.effective,
    timezone: policy.timezone,
    version: policy.version,
    canEdit: rights.manager,
    summary,
    detailScope: !projectID ? "kabiro" : rights.manager ? "project" : "own",
    allocation: input.allocation,
  };
}
