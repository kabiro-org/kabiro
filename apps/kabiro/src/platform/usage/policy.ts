import { and, eq, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import {
  installationSetting,
  type ProjectExecutionPolicyRecord,
  project as projectTable,
} from "#db/schema";
import {
  defaultExecutionPolicy,
  effectiveExecutionPolicy,
  executionPolicyCommand,
  parseStoredExecutionPolicy,
  tighterExecutionPolicy,
  type UsageSettingsView,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { projectAccessIn, requireActiveAccountIn } from "../access/authority";
import { readUsageSettingsView } from "./policy-views";

const EXECUTION_POLICY_KEY = "execution_policy";
const STALE_POLICY = "Usage settings changed; reload before saving";
type GlobalExecutionPolicyPayload = ProjectExecutionPolicyRecord & { timezone: string };

export class ComputeCapacityError extends CommandError {
  constructor(
    message = "Compute allowance is occupied. Existing work and source editing remain available.",
  ) {
    super("conflict", message);
  }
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
  const access = await projectAccessIn(sql, actorID, projectID, { systemManager });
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
): Promise<number> {
  const scope = projectID ? query`project_id = ${projectID}::uuid AND ` : query``;
  const [row] = await sql.execute<{ count: number }>(
    query`SELECT (SELECT count(*) FROM kabiro.runtime_attempt WHERE ${scope} state NOT IN ('paused', 'stopped', 'failed'))::int AS count`,
  );
  return row?.count ?? 0;
}

export async function admitComputeIn(sql: DbExecutor, projectID: string | null): Promise<void> {
  const policy = await policyIn(sql, projectID);
  const [kLim, pLim] = [policy.kabiro.sandboxes, projectID ? policy.effective.sandboxes : null];
  if (kLim === null && pLim === null) return;
  const [kUsed, pUsed] = await Promise.all([
    kLim !== null ? activeSandboxesIn(sql, null) : 0,
    pLim !== null && projectID ? activeSandboxesIn(sql, projectID) : 0,
  ]);
  if ((kLim !== null && kUsed + 1 > kLim) || (pLim !== null && pUsed + 1 > pLim))
    throw new ComputeCapacityError();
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
        if (cur.version !== input.version) throw new CommandError("conflict", STALE_POLICY);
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
        const globalPayload: GlobalExecutionPolicyPayload = {
          ...record,
          timezone: projectID ? cur.timezone : (input.timezone ?? cur.timezone),
        };
        const [updated] = projectID
          ? await db
              .update(projectTable)
              .set({ executionPolicy: record, updatedAt: query`now()` })
              .where(
                and(
                  eq(projectTable.id, projectID),
                  query`COALESCE((${projectTable.executionPolicy}->>'version')::int, 0) = ${cur.version}`,
                ),
              )
              .returning({ key: projectTable.id })
          : await db
              .insert(installationSetting)
              .values({
                key: EXECUTION_POLICY_KEY,
                state: "ready",
                payload: globalPayload,
                updatedBy: actorID,
              })
              .onConflictDoUpdate({
                target: installationSetting.key,
                set: {
                  state: "ready",
                  payload: globalPayload,
                  updatedBy: actorID,
                  updatedAt: query`now()`,
                },
                where: query`COALESCE((${installationSetting.payload}->>'version')::int, 0) = ${cur.version}`,
              })
              .returning({ key: installationSetting.key });
        if (!updated) throw new CommandError("conflict", STALE_POLICY);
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
