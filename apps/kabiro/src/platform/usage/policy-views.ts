import { and, asc, eq, gte, lt, ne, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { usageOperation } from "#db/schema";
import { type UsageSettingsView, type UsageSummaryRow, usageMonth } from "#domain/usage";
import type { policyIn } from "./policy";

const fmtMonth = (y: number, m: number) =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;

export function monthLocalBounds(month: string): { startLocal: string; endLocal: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return {
    startLocal: `${month}-01 00:00:00`,
    endLocal: `${fmtMonth(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1)}-01 00:00:00`,
  };
}

function buildAvailableMonths(currentMonth: string, selectedMonth: string, count = 13): string[] {
  let [year, month] = currentMonth.split("-").map(Number) as [number, number];
  const months: string[] = [];
  for (let i = 0; i < count; i++) {
    months.push(fmtMonth(year, month));
    if (--month === 0) [month, year] = [12, year - 1];
  }
  if (!months.includes(selectedMonth)) months.push(selectedMonth);
  return months.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
}

export async function readUsageSettingsView(input: {
  db: DbExecutor;
  actorID: string;
  projectID: string | null;
  rights: { systemManager: boolean; manager: boolean };
  policy: Awaited<ReturnType<typeof policyIn>>;
  month?: string | undefined;
}): Promise<UsageSettingsView> {
  const { db, actorID, projectID, rights, policy } = input;
  const requestedMonth = input.month ? usageMonth.parse(input.month) : null;
  const boundsSql = requestedMonth
    ? (() => {
        const { startLocal, endLocal } = monthLocalBounds(requestedMonth);
        return query`
          SELECT to_char(now() AT TIME ZONE ${policy.timezone}, 'YYYY-MM') AS "currentMonth",
                 (${startLocal}::timestamp) AT TIME ZONE ${policy.timezone} AS starts,
                 (${endLocal}::timestamp) AT TIME ZONE ${policy.timezone} AS ends`;
      })()
    : query`
        SELECT to_char(now() AT TIME ZONE ${policy.timezone}, 'YYYY-MM') AS "currentMonth",
               date_trunc('month', now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone} AS starts,
               (date_trunc('month', now() AT TIME ZONE ${policy.timezone}) + interval '1 month') AT TIME ZONE ${policy.timezone} AS ends`;
  const [period] = await db.execute<{
    currentMonth: string;
    starts: Date | string;
    ends: Date | string;
  }>(boundsSql);
  const currentMonth = period?.currentMonth ?? new Date().toISOString().slice(0, 7);
  const selectedMonth = requestedMonth ?? currentMonth;
  const summary: UsageSummaryRow[] = await db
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
    .where(
      and(
        gte(usageOperation.createdAt, period?.starts ? new Date(period.starts) : new Date()),
        lt(usageOperation.createdAt, period?.ends ? new Date(period.ends) : new Date()),
        ne(usageOperation.purpose, "probe"),
        ...(projectID ? [eq(usageOperation.projectId, projectID)] : []),
        ...(!rights.manager ? [eq(usageOperation.userId, actorID)] : []),
      ),
    )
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
  };
}
