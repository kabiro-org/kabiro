import { and, eq, ne, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import {
  accountAccess,
  installationSetting,
  type ProjectExecutionPolicyRecord,
  projectMembership,
  project as projectTable,
  usageOperation,
} from "#db/schema";
import {
  type ExecutionPolicy,
  executionPolicyCommand,
  type MemberSpendingCapRecord,
  type SpendingCapOverride,
  type SpendingStatusView,
  spendingCapOverrideCommand,
  tighterExecutionPolicy,
  type UsageSettingsView,
  usageMonth,
  validateMemberCapOverride,
  validExecutionPolicy,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  authorizeUsageScopeIn,
  EXECUTION_POLICY_SETTING_KEY,
  type GlobalExecutionPolicyPayload,
  parseMemberSpendingCap,
  policyIn,
  spendingStatusForUser,
  type UsageSQL,
} from "./budget";
import { readUsageSettingsView } from "./policy-views";

export { policyIn };

export type ComputeResources = { cpuMilli: number; memoryMiB: number };
export type ComputeAllocation = ComputeResources & { sandboxes: number };

export async function computeAllocationIn(
  sql: UsageSQL,
  projectID: string | null,
): Promise<ComputeAllocation> {
  const allocations = await computeScopedAllocationsIn(sql, projectID);
  return projectID ? allocations.project : allocations.kabiro;
}

export async function computeScopedAllocationsIn(
  sql: UsageSQL,
  projectID: string | null,
): Promise<{ kabiro: ComputeAllocation; project: ComputeAllocation }> {
  const [row] = await sql<
    Array<{
      kabiroSandboxes: number;
      kabiroCpuMilli: number;
      kabiroMemoryMiB: number;
      projectSandboxes: number;
      projectCpuMilli: number;
      projectMemoryMiB: number;
    }>
  >`
    WITH allocations AS (
      SELECT attempt.project_id,
        coalesce((attempt.meta#>>'{bindingIntent,resources,cpuMilli}')::int,1500) AS cpu,
        coalesce((attempt.meta#>>'{bindingIntent,resources,memoryMiB}')::int,1024) AS memory
      FROM kabiro.runtime_attempt attempt
      WHERE attempt.atespace IS NOT NULL AND attempt.deleted_at IS NULL
        AND attempt.state <> 'paused'
        AND NOT COALESCE((attempt.state='failed' AND attempt.observation->>'state'='ACTOR_STATE_CRASHED'
          AND NOT COALESCE((attempt.observation->>'hasWorkerAssignment')::boolean, false)),false)
      UNION ALL
      SELECT session.project_id,
        coalesce((session.native->>'reservedCpuMilli')::int,(session.native->>'cpuMilli')::int) AS cpu,
        coalesce((session.native->>'reservedMemoryMiB')::int,(session.native->>'memoryMiB')::int) AS memory
      FROM kabiro.browser_session session
      WHERE session.native IS NOT NULL
        AND (session.native->>'actorDeletedAt') IS NULL
      UNION ALL
      SELECT attempt.project_id,
        coalesce((attempt.preview_desktop->>'reservedCpuMilli')::int,(attempt.preview_desktop->>'cpuMilli')::int) AS cpu,
        coalesce((attempt.preview_desktop->>'reservedMemoryMiB')::int,(attempt.preview_desktop->>'memoryMiB')::int) AS memory
      FROM kabiro.runtime_attempt attempt
      WHERE attempt.preview_desktop IS NOT NULL
        AND (attempt.preview_desktop->>'actorDeletedAt') IS NULL
    )
    SELECT
      count(*)::int AS "kabiroSandboxes",
      coalesce(sum(cpu),0)::int AS "kabiroCpuMilli",
      coalesce(sum(memory),0)::int AS "kabiroMemoryMiB",
      count(*) FILTER (WHERE project_id=${projectID}::uuid)::int AS "projectSandboxes",
      coalesce(sum(cpu) FILTER (WHERE project_id=${projectID}::uuid),0)::int AS "projectCpuMilli",
      coalesce(sum(memory) FILTER (WHERE project_id=${projectID}::uuid),0)::int AS "projectMemoryMiB"
    FROM allocations`;
  if (!row) throw new Error("Compute allocation is unavailable");
  return {
    kabiro: {
      sandboxes: row.kabiroSandboxes,
      cpuMilli: row.kabiroCpuMilli,
      memoryMiB: row.kabiroMemoryMiB,
    },
    project: {
      sandboxes: row.projectSandboxes,
      cpuMilli: row.projectCpuMilli,
      memoryMiB: row.projectMemoryMiB,
    },
  };
}

function notifyUsageInvalidationIn(
  db: ReturnType<typeof drizzleTransaction>,
  projectID: string | null,
) {
  return notifyInvalidation(db, [
    { projectId: projectID ?? SYSTEM_PROJECT_ID, scope: "usage" },
    ...(projectID ? [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }] : []),
  ]);
}

async function persistExecutionPolicyIn(
  db: ReturnType<typeof drizzleTransaction>,
  input: {
    projectID: string | null;
    actorID: string;
    expectedVersion: number;
    policy: ExecutionPolicy;
    timezone: string;
  },
) {
  const updatedAt = new Date().toISOString();
  if (input.projectID) {
    const record: ProjectExecutionPolicyRecord = {
      version: input.expectedVersion + 1,
      policy: input.policy,
      updatedBy: input.actorID,
      updatedAt,
    };
    const [updated] = await db
      .update(projectTable)
      .set({ executionPolicy: record, updatedAt: query`now()` })
      .where(
        and(
          eq(projectTable.id, input.projectID),
          query`COALESCE((${projectTable.executionPolicy}->>'version')::int, 0) = ${input.expectedVersion}`,
        ),
      )
      .returning({ id: projectTable.id });
    if (!updated)
      throw new CommandError("conflict", "Usage settings changed; reload before saving");
    return;
  }
  const payload: GlobalExecutionPolicyPayload = {
    version: input.expectedVersion + 1,
    policy: input.policy,
    timezone: input.timezone,
    updatedBy: input.actorID,
    updatedAt,
  };
  const [updated] = await db
    .insert(installationSetting)
    .values({
      key: EXECUTION_POLICY_SETTING_KEY,
      state: "ready",
      payload,
      updatedBy: input.actorID,
    })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { state: "ready", payload, updatedBy: input.actorID, updatedAt: query`now()` },
      where: query`COALESCE((${installationSetting.payload}->>'version')::int, 0) = ${input.expectedVersion}`,
    })
    .returning({ key: installationSetting.key });
  if (!updated) throw new CommandError("conflict", "Usage settings changed; reload before saving");
}

async function persistMemberSpendingCapIn(
  db: ReturnType<typeof drizzleTransaction>,
  input: {
    projectID: string | null;
    targetUserID: string;
    actorID: string;
    expectedVersion: number;
    cap: SpendingCapOverride;
  },
) {
  const record: MemberSpendingCapRecord = {
    version: input.expectedVersion + 1,
    cap: input.cap,
    updatedBy: input.actorID,
    updatedAt: new Date().toISOString(),
  };
  const [existing] = input.projectID
    ? await db
        .select({ spendingCap: projectMembership.spendingCap })
        .from(projectMembership)
        .where(
          and(
            eq(projectMembership.projectId, input.projectID),
            eq(projectMembership.userId, input.targetUserID),
          ),
        )
        .for("update")
    : await db
        .select({ spendingCap: accountAccess.spendingCap })
        .from(accountAccess)
        .where(eq(accountAccess.userId, input.targetUserID))
        .for("update");
  if (!existing) {
    throw new CommandError(
      "not-found",
      input.projectID ? "Project member not found" : "User account not found",
    );
  }
  if (parseMemberSpendingCap(existing.spendingCap).version !== input.expectedVersion) {
    throw new CommandError("conflict", "Developer spending cap changed; reload before saving");
  }
  if (input.projectID) {
    await db
      .update(projectMembership)
      .set({ spendingCap: record })
      .where(
        and(
          eq(projectMembership.projectId, input.projectID),
          eq(projectMembership.userId, input.targetUserID),
        ),
      );
    return;
  }
  await db
    .update(accountAccess)
    .set({ spendingCap: record, updatedAt: query`now()` })
    .where(eq(accountAccess.userId, input.targetUserID));
}

export function createUsagePolicy(database: ReturnType<typeof createDatabase>) {
  const authorize = (
    sql: UsageSQL,
    actorID: string,
    projectID: string | null,
    manage: boolean,
    lock = false,
  ) => authorizeUsageScopeIn(sql, actorID, projectID, { manage, lock });

  async function readView(
    actorID: string,
    projectID: string | null,
    rights: { systemManager: boolean; manager: boolean },
    policy: Awaited<ReturnType<typeof policyIn>>,
    month?: string,
  ): Promise<UsageSettingsView> {
    const db = drizzleTransaction(database.client);
    const [allocation, accountRow, memberRow] = await Promise.all([
      computeAllocationIn(database.client, projectID),
      db
        .select({ spendingCap: accountAccess.spendingCap })
        .from(accountAccess)
        .where(eq(accountAccess.userId, actorID))
        .then((rows) => rows[0]),
      projectID
        ? db
            .select({ spendingCap: projectMembership.spendingCap })
            .from(projectMembership)
            .where(
              and(
                eq(projectMembership.projectId, projectID),
                eq(projectMembership.userId, actorID),
              ),
            )
            .then((rows) => rows[0])
        : Promise.resolve(undefined),
    ]);
    return readUsageSettingsView({
      client: database.client,
      actorID,
      projectID,
      rights,
      policy,
      month,
      allocation,
      globalOverride: parseMemberSpendingCap(accountRow?.spendingCap).cap,
      projectOverride: parseMemberSpendingCap(memberRow?.spendingCap).cap,
    });
  }

  return {
    async get(
      actorID: string,
      projectID: string | null,
      month?: string,
    ): Promise<UsageSettingsView> {
      const normalizedMonth = month ? usageMonth.parse(month) : undefined;
      const [rights, policy] = await Promise.all([
        authorize(database.client, actorID, projectID, false, false),
        policyIn(database.client, projectID),
      ]);
      return readView(actorID, projectID, rights, policy, normalizedMonth);
    },
    async set(actorID: string, projectID: string | null, raw: unknown): Promise<UsageSettingsView> {
      const input = executionPolicyCommand.parse(raw);
      const saved = await database.client.begin(async (sql) => {
        const rights = await authorize(sql, actorID, projectID, true, true);
        const db = drizzleTransaction(sql);
        const current = await policyIn(sql, projectID);
        if (current.version !== input.version)
          throw new CommandError("conflict", "Usage settings changed; reload before saving");
        if (!validExecutionPolicy(input.policy))
          throw new CommandError(
            "invalid",
            "Default per-developer cap cannot exceed the monthly spending cap",
          );
        if (
          projectID &&
          (input.timezone !== undefined || !tighterExecutionPolicy(current.kabiro, input.policy))
        )
          throw new CommandError(
            "forbidden",
            "Project settings may only tighten Kabiro restrictions",
          );
        const timezone = projectID ? null : (input.timezone ?? current.timezone);
        if (!projectID && timezone !== current.timezone) {
          const existing = await db
            .select({ id: usageOperation.id })
            .from(usageOperation)
            .where(ne(usageOperation.purpose, "probe"))
            .limit(1);
          if (existing.length)
            throw new CommandError(
              "conflict",
              "The installation timezone is fixed once LLM usage exists",
            );
        }
        await persistExecutionPolicyIn(db, {
          projectID,
          actorID,
          expectedVersion: current.version,
          policy: input.policy,
          timezone: timezone ?? current.timezone,
        });
        await notifyUsageInvalidationIn(db, projectID);
        return { rights, policy: await policyIn(sql, projectID) };
      });
      return readView(actorID, projectID, saved.rights, saved.policy);
    },
    async setMemberCap(
      actorID: string,
      projectID: string | null,
      raw: unknown,
    ): Promise<UsageSettingsView> {
      const input = spendingCapOverrideCommand.parse(raw);
      const saved = await database.client.begin(async (sql) => {
        const rights = await authorize(sql, actorID, projectID, true, true);
        const db = drizzleTransaction(sql);
        const current = await policyIn(sql, projectID);
        const scopeTotalCap = projectID
          ? current.effective.spendingUSD
          : current.kabiro.spendingUSD;
        if (!validateMemberCapOverride(scopeTotalCap, input.cap)) {
          throw new CommandError(
            "forbidden",
            projectID
              ? "Member spending cap cannot exceed the Project's monthly spending cap"
              : "Developer spending cap cannot exceed the Installation monthly spending cap",
          );
        }
        await persistMemberSpendingCapIn(db, {
          projectID,
          targetUserID: input.userID,
          actorID,
          expectedVersion: input.version,
          cap: input.cap,
        });
        await notifyUsageInvalidationIn(db, projectID);
        return { rights, policy: current };
      });
      return readView(actorID, projectID, saved.rights, saved.policy);
    },
    async status(actorID: string, projectID: string): Promise<SpendingStatusView> {
      const rights = await authorize(database.client, actorID, projectID, false, false);
      return spendingStatusForUser(database.client, actorID, projectID, rights.manager);
    },
  };
}
