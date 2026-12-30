import { and, asc, eq, gte, isNotNull, lt, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import {
  installationSetting,
  type ProjectExecutionPolicyRecord,
  project as projectTable,
  usageOperation,
  workspace,
} from "#db/schema";
import {
  defaultExecutionPolicy,
  effectiveExecutionPolicy,
  executionPolicyCommand,
  parseStoredExecutionPolicy,
  tighterExecutionPolicy,
  type UsageSettingsView,
  type UsageSummaryRow,
  usageMonth,
} from "#domain/usage";
import {
  cachedPersistentControl,
  configuredSubstrateInstallation,
} from "../../coding/runtime/substrate-config";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { projectAccessIn, requireActiveAccountIn } from "../access/authority";

const EXECUTION_POLICY_KEY = "execution_policy";
type GlobalExecutionPolicyPayload = ProjectExecutionPolicyRecord & { timezone: string };

export class ComputeCapacityError extends CommandError {
  constructor(
    message = "Compute allowance is occupied. Existing work and source editing remain available.",
  ) {
    super("conflict", message);
  }
}

export class TokenQuotaError extends CommandError {
  constructor() {
    super(
      "conflict",
      "Monthly token quota has been reached. Adjust the limit in Usage settings or wait until the next billing month.",
    );
  }
}

export async function admitTokenUsageIn(sql: DbExecutor, projectID: string | null): Promise<void> {
  const policy = await policyIn(sql, projectID);
  const globalCap = policy.kabiro.monthlyTokens;
  const projectCap = projectID ? policy.effective.monthlyTokens : null;
  if (globalCap === null && projectCap === null) return;
  const totalIn = async (id: string | null) => {
    const [row] = await sql
      .select({
        tokens: query<string>`coalesce(sum(coalesce(${usageOperation.inputTokens}, 0) + coalesce(${usageOperation.outputTokens}, 0)), 0)::text`,
      })
      .from(usageOperation)
      .where(
        and(
          query`${usageOperation.createdAt} >= (date_trunc('month', now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone})`,
          query`${usageOperation.createdAt} < ((date_trunc('month', now() AT TIME ZONE ${policy.timezone}) + interval '1 month') AT TIME ZONE ${policy.timezone})`,
          id ? eq(usageOperation.projectId, id) : undefined,
        ),
      );
    return BigInt(row?.tokens ?? "0");
  };
  const [globalUsed, projectUsed] = await Promise.all([
    globalCap !== null ? totalIn(null) : 0n,
    projectCap !== null && projectID ? totalIn(projectID) : 0n,
  ]);
  if (
    (globalCap !== null && globalUsed >= BigInt(globalCap)) ||
    (projectCap !== null && projectUsed >= BigInt(projectCap))
  )
    throw new TokenQuotaError();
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

export async function activeSandboxesIn(
  sql: DbExecutor,
  projectID: string | null,
  control?: Pick<ReturnType<typeof cachedPersistentControl>, "listActors">,
): Promise<number> {
  const rows = await sql
    .selectDistinct({ atespace: workspace.atespace })
    .from(workspace)
    .where(
      projectID
        ? and(eq(workspace.projectId, projectID), isNotNull(workspace.actorUid))
        : isNotNull(workspace.actorUid),
    );
  if (!rows.length) return 0;
  const installation = configuredSubstrateInstallation();
  const native =
    control ?? (installation ? cachedPersistentControl(installation.connection) : null);
  if (!native) throw new CommandError("unavailable", "Substrate compute status is unavailable.");
  let count = 0;
  await runBounded(rows, 8, async (row) => {
    const actors = await native.listActors(row.atespace);
    count += actors.filter((actor) =>
      ["ACTOR_STATE_RUNNING", "ACTOR_STATE_RESUMING", "ACTOR_STATE_SUSPENDING"].includes(
        actor.status.state,
      ),
    ).length;
  });
  return count;
}

export async function admitComputeIn(
  sql: DbExecutor,
  projectID: string | null,
  control?: Pick<ReturnType<typeof cachedPersistentControl>, "listActors">,
): Promise<void> {
  const policy = await policyIn(sql, projectID);
  const [kLim, pLim] = [policy.kabiro.sandboxes, projectID ? policy.effective.sandboxes : null];
  if (kLim === null && pLim === null) return;
  const [kUsed, pUsed] = await Promise.all([
    kLim !== null ? activeSandboxesIn(sql, null, control) : 0,
    pLim !== null && projectID ? activeSandboxesIn(sql, projectID, control) : 0,
  ]);
  if ((kLim !== null && kUsed + 1 > kLim) || (pLim !== null && pUsed + 1 > pLim))
    throw new ComputeCapacityError();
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
  const summary: UsageSummaryRow[] = await db
    .select({
      provider: usageOperation.provider,
      model: usageOperation.model,
      purpose: usageOperation.purpose,
      input: query<string>`coalesce(sum(${usageOperation.inputTokens}), 0)::text`,
      output: query<string>`coalesce(sum(${usageOperation.outputTokens}), 0)::text`,
      cacheRead: query<string>`coalesce(sum(${usageOperation.cacheReadTokens}), 0)::text`,
    })
    .from(usageOperation)
    .where(
      and(
        gte(usageOperation.createdAt, period?.starts ? new Date(period.starts) : new Date()),
        lt(usageOperation.createdAt, period?.ends ? new Date(period.ends) : new Date()),
        ...(projectID ? [eq(usageOperation.projectId, projectID)] : []),
        ...(!rights.manager ? [eq(usageOperation.userId, actorID)] : []),
      ),
    )
    .groupBy(usageOperation.provider, usageOperation.model, usageOperation.purpose)
    .orderBy(asc(usageOperation.purpose), asc(usageOperation.provider), asc(usageOperation.model));

  const totals = summary.reduce(
    (a, r) => ({
      input: a.input + BigInt(r.input),
      output: a.output + BigInt(r.output),
      cacheRead: a.cacheRead + BigInt(r.cacheRead),
    }),
    { input: 0n, output: 0n, cacheRead: 0n },
  );
  const [cy, cm] = currentMonth.split("-").map(Number) as [number, number];
  const months = Array.from({ length: 13 }, (_, i) => {
    const total = cy * 12 + (cm - 1) - i;
    return fmtMonth(Math.floor(total / 12), (total % 12) + 1);
  });
  if (!months.includes(selectedMonth)) months.push(selectedMonth);
  months.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));

  return {
    selectedMonth,
    currentMonth,
    availableMonths: months,
    isCurrentMonth: selectedMonth === currentMonth,
    totalTokens: {
      input: totals.input.toString(),
      output: totals.output.toString(),
      cacheRead: totals.cacheRead.toString(),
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
    async set(actorID: string, projectID: string | null, raw: unknown): Promise<UsageSettingsView> {
      const input = executionPolicyCommand.parse(raw);
      const saved = await database.db.transaction(async (db) => {
        const rights = await authorizeUsageScopeIn(db, actorID, projectID, true);
        const cur = await policyIn(db, projectID);
        if (
          projectID &&
          (input.timezone !== undefined || !tighterExecutionPolicy(cur.kabiro, input.policy))
        )
          throw new CommandError(
            "forbidden",
            "Project settings may only tighten Kabiro restrictions",
          );
        const record: ProjectExecutionPolicyRecord = {
          version: cur.version + 1,
          policy: input.policy,
          updatedBy: actorID,
          updatedAt: new Date().toISOString(),
        };
        if (projectID) {
          await db
            .update(projectTable)
            .set({ executionPolicy: record, updatedAt: query`now()` })
            .where(eq(projectTable.id, projectID));
        } else {
          const payload: GlobalExecutionPolicyPayload = {
            ...record,
            timezone: input.timezone ?? cur.timezone,
          };
          await db
            .insert(installationSetting)
            .values({ key: EXECUTION_POLICY_KEY, payload, updatedBy: actorID })
            .onConflictDoUpdate({
              target: installationSetting.key,
              set: { payload, updatedBy: actorID, updatedAt: query`now()` },
            });
        }
        await notifyInvalidation(db, [
          { projectId: projectID ?? SYSTEM_PROJECT_ID, scope: "usage" },
          ...(projectID ? [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }] : []),
        ]);
        return { rights, policy: await policyIn(db, projectID) };
      });
      return readUsageSettingsView({ db: database.db, actorID, projectID, ...saved });
    },
  };
}
