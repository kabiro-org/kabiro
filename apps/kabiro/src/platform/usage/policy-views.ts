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

function buildAvailableMonths(currentMonth: string, selectedMonth: string, count = 13): string[] {
  let [year, month] = currentMonth.split("-").map(Number) as [number, number];
  const months: string[] = [];
  for (let i = 0; i < count; i++) {
    months.push(`${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`);
    if (--month === 0) {
      month = 12;
      year -= 1;
    }
  }
  if (!months.includes(selectedMonth)) {
    months.push(selectedMonth);
    months.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  }
  return months;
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
  const { startLocal, endLocal } = monthLocalBounds(selectedMonth);
  const [bounds] = await client<Array<{ starts: Date | string; ends: Date | string }>>`
    SELECT (${startLocal}::timestamp) AT TIME ZONE ${policy.timezone} AS starts,
           (${endLocal}::timestamp) AT TIME ZONE ${policy.timezone} AS ends`;
  const starts = bounds?.starts ? new Date(bounds.starts) : new Date();
  const ends = bounds?.ends ? new Date(bounds.ends) : new Date();

  const conditions = [
    gte(usageOperation.createdAt, starts),
    lt(usageOperation.createdAt, ends),
    ne(usageOperation.purpose, "probe"),
    ...(projectID ? [eq(usageOperation.projectId, projectID)] : []),
    ...(!rights.manager ? [eq(usageOperation.userId, actorID)] : []),
  ];
  const summary: UsageSummaryRow[] = await drizzleTransaction(client)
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

  let [inTok, outTok, readTok, writeTok, steps] = [0n, 0n, 0n, 0n, 0];
  for (const r of summary) {
    inTok += BigInt(r.input);
    outTok += BigInt(r.output);
    readTok += BigInt(r.cacheRead);
    writeTok += BigInt(r.cacheWrite);
    steps += r.steps;
  }

  return {
    selectedMonth,
    currentMonth,
    availableMonths: buildAvailableMonths(currentMonth, selectedMonth),
    isCurrentMonth: selectedMonth === currentMonth,
    totalTokens: {
      input: inTok.toString(),
      output: outTok.toString(),
      cacheRead: readTok.toString(),
      cacheWrite: writeTok.toString(),
      steps,
    },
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
