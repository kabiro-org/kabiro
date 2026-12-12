import { and, eq, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  installationSetting,
  type ProjectExecutionPolicyRecord,
  project as projectTable,
  usageOperation,
} from "#db/schema";
import {
  codingDecision,
  defaultExecutionPolicy,
  type ExecutionPolicy,
  effectiveExecutionPolicy,
  executionPolicy,
  executionPolicyCommand,
  tighterExecutionPolicy,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn, requireActiveAccountIn } from "../access/authority";

const EXECUTION_POLICY_SETTING_KEY = "execution_policy";

type GlobalExecutionPolicyPayload = {
  version: number;
  policy: ExecutionPolicy;
  timezone: string;
  updatedBy: string;
  updatedAt: string;
};

export type ComputeResources = { cpuMilli: number; memoryMiB: number };
export type ComputeAllocation = ComputeResources & { sandboxes: number };
type SQL = ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;

export async function computeAllocationIn(sql: SQL, projectID: string | null) {
  const [allocation] = await sql<ComputeAllocation[]>`
    WITH allocations AS (
      SELECT coalesce((attempt.meta#>>'{bindingIntent,resources,cpuMilli}')::int,1500) AS cpu,
        coalesce((attempt.meta#>>'{bindingIntent,resources,memoryMiB}')::int,1024) AS memory
      FROM kabiro.runtime_attempt attempt
      WHERE attempt.atespace IS NOT NULL AND attempt.deleted_at IS NULL
        AND attempt.state <> 'paused'
        AND NOT COALESCE((attempt.meta->>'createRejected')::boolean, false)
        AND NOT COALESCE((attempt.state='failed' AND attempt.observation->>'state'='ACTOR_STATE_CRASHED'
          AND NOT COALESCE((attempt.observation->>'hasWorkerAssignment')::boolean, false)),false)
        AND (${projectID}::uuid IS NULL OR project_id=${projectID})
      UNION ALL
      SELECT coalesce((session.native->>'reservedCpuMilli')::int,(session.native->>'cpuMilli')::int) AS cpu,
        coalesce((session.native->>'reservedMemoryMiB')::int,(session.native->>'memoryMiB')::int) AS memory
      FROM kabiro.browser_session session
      WHERE session.native IS NOT NULL
        AND (session.native->>'actorDeletedAt') IS NULL
        AND (${projectID}::uuid IS NULL OR session.project_id=${projectID})
      UNION ALL
      SELECT coalesce((attempt.preview_desktop->>'reservedCpuMilli')::int,(attempt.preview_desktop->>'cpuMilli')::int) AS cpu,
        coalesce((attempt.preview_desktop->>'reservedMemoryMiB')::int,(attempt.preview_desktop->>'memoryMiB')::int) AS memory
      FROM kabiro.runtime_attempt attempt
      WHERE attempt.preview_desktop IS NOT NULL
        AND (attempt.preview_desktop->>'actorDeletedAt') IS NULL
        AND (${projectID}::uuid IS NULL OR attempt.project_id=${projectID})
      UNION ALL
      SELECT coalesce((orphan->>'reservedCpuMilli')::int,(orphan->>'cpuMilli')::int) AS cpu,
        coalesce((orphan->>'reservedMemoryMiB')::int,(orphan->>'memoryMiB')::int) AS memory
      FROM kabiro.runtime_attempt attempt
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(attempt.preview_desktop->'orphans', '[]'::jsonb)) AS orphan
      WHERE attempt.preview_desktop IS NOT NULL
        AND (orphan->>'actorDeletedAt') IS NULL
        AND (${projectID}::uuid IS NULL OR attempt.project_id=${projectID})
    ) SELECT count(*)::int AS sandboxes,coalesce(sum(cpu),0)::int AS "cpuMilli",coalesce(sum(memory),0)::int AS "memoryMiB" FROM allocations`;
  if (!allocation) throw new Error("Compute allocation is unavailable");
  return allocation;
}

export async function computeScopedAllocationsIn(
  sql: SQL,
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
        AND NOT COALESCE((attempt.meta->>'createRejected')::boolean, false)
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
      UNION ALL
      SELECT attempt.project_id,
        coalesce((orphan->>'reservedCpuMilli')::int,(orphan->>'cpuMilli')::int) AS cpu,
        coalesce((orphan->>'reservedMemoryMiB')::int,(orphan->>'memoryMiB')::int) AS memory
      FROM kabiro.runtime_attempt attempt
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(attempt.preview_desktop->'orphans', '[]'::jsonb)) AS orphan
      WHERE attempt.preview_desktop IS NOT NULL
        AND (orphan->>'actorDeletedAt') IS NULL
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

export async function policyIn(sql: SQL, projectID: string | null) {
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
    ? executionPolicy.parse(kabiroPayload.policy)
    : defaultExecutionPolicy();
  const projectPolicy = projectRecord ? executionPolicy.parse(projectRecord.policy) : null;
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

async function queryCodingUsageIn(sql: SQL, projectID: string | null, timezone: string) {
  const [usage] = await sql<
    Array<{
      kabiroCost: string;
      kabiroUnknown: boolean;
      projectCost: string;
      projectUnknown: boolean;
      reset: Date;
    }>
  >`
    WITH period AS (
      SELECT date_trunc('month',now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone} AS starts,
        (date_trunc('month',now() AT TIME ZONE ${timezone})+interval '1 month') AT TIME ZONE ${timezone} AS ends
    ),
    rows AS (
      SELECT operation.id, operation.project_id,
        operation.known_nano_usd,
        (operation.rate IS NULL
          OR operation.has_unknown
          OR (operation.steps = 0 AND operation.settled_at IS NOT NULL)) AS is_unknown
      FROM period
      LEFT JOIN kabiro.usage_operation operation
        ON operation.purpose='coding'
        AND operation.created_at>=period.starts
        AND operation.created_at<period.ends
    )
    SELECT coalesce(sum(known_nano_usd),0)::text AS "kabiroCost",
      coalesce(bool_or(id IS NOT NULL AND is_unknown),false) AS "kabiroUnknown",
      coalesce(sum(known_nano_usd) FILTER (WHERE project_id=${projectID}::uuid),0)::text AS "projectCost",
      coalesce(bool_or(is_unknown) FILTER (WHERE id IS NOT NULL AND project_id=${projectID}::uuid),false) AS "projectUnknown",
      (SELECT ends FROM period) AS reset
    FROM rows`;
  return usage;
}

function buildCodingBudget(
  policy: Awaited<ReturnType<typeof policyIn>>,
  usage: Awaited<ReturnType<typeof queryCodingUsageIn>>,
  projectID: string | null,
) {
  const reset = usage?.reset ? new Date(usage.reset).toISOString() : null;
  const scopeEntries = [
    {
      scope: null as string | null,
      policy: policy.kabiro,
      cost: usage?.kabiroCost ?? "0",
      unknown: usage?.kabiroUnknown ?? false,
    },
    ...(projectID
      ? [
          {
            scope: projectID as string | null,
            policy: policy.effective,
            cost: usage?.projectCost ?? "0",
            unknown: usage?.projectUnknown ?? false,
          },
        ]
      : []),
  ];
  const scopes = scopeEntries.map((entry) => ({
    ...codingDecision({
      policy: entry.policy,
      knownNanoUSD: BigInt(entry.cost),
      unknown: entry.unknown,
    }),
    scope: entry.scope,
    incomplete: entry.unknown,
    knownNanoUSD: entry.cost,
    reset,
  }));
  return {
    ...policy,
    scopes,
    allowed: scopes.every((value) => value.allowed),
    reason: scopes.find((value) => !value.allowed)?.reason ?? null,
  };
}

export async function codingBudgetIn(
  sql: SQL,
  projectID: string | null,
  _continuation = false,
  _options: { lock?: boolean } = {},
) {
  const policy = await policyIn(sql, projectID);
  const usage = await queryCodingUsageIn(sql, projectID, policy.timezone);
  return buildCodingBudget(policy, usage, projectID);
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

export function createUsagePolicy(database: ReturnType<typeof createDatabase>) {
  async function authorize(
    sql: DatabaseTransaction,
    actorID: string,
    projectID: string | null,
    manage: boolean,
  ) {
    await requireActiveAccountIn(sql, actorID);
    const admin = await drizzleTransaction(sql)
      .select({ userId: accountAccess.userId })
      .from(accountAccess)
      .where(and(eq(accountAccess.userId, actorID), isNotNull(accountAccess.administratorSince)))
      .for("share");
    if (!projectID && !admin.length)
      throw new CommandError("forbidden", "Kabiro usage requires System management");
    const manager = projectID ? await projectAuthorityIn(sql, actorID, projectID) : true;
    if (manage && !manager) throw new CommandError("forbidden", "Project management is required");
    return { systemManager: Boolean(admin.length), manager };
  }

  return {
    async get(actorID: string, projectID: string | null) {
      const [rights, policy] = await Promise.all([
        database.client.begin((sql) => authorize(sql, actorID, projectID, false)),
        policyIn(database.client, projectID),
      ]);
      const [usage, summary, [projectAgentTotal], allocation] = await Promise.all([
        queryCodingUsageIn(database.client, projectID, policy.timezone),
        database.client<
          Array<{
            provider: string;
            model: string;
            purpose: string;
            knownNanoUSD: string;
            incomplete: boolean;
            steps: number;
            input: string;
            output: string;
            cacheRead: string;
            cacheWrite: string;
          }>
        >`
          WITH period AS (
            SELECT date_trunc('month',now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone} AS starts,
              (date_trunc('month',now() AT TIME ZONE ${policy.timezone})+interval '1 month') AT TIME ZONE ${policy.timezone} AS ends
          )
          SELECT operation.provider,operation.model,operation.purpose,
            coalesce(sum(operation.known_nano_usd),0)::text AS "knownNanoUSD",
            coalesce(bool_or(operation.has_unknown OR operation.steps = 0),false) AS incomplete,
            coalesce(sum(operation.steps),0)::int AS steps,
            coalesce(sum(operation.input_tokens),0)::text AS input,
            coalesce(sum(operation.output_tokens),0)::text AS output,
            coalesce(sum(operation.cache_read_tokens),0)::text AS "cacheRead",
            coalesce(sum(operation.cache_write_tokens),0)::text AS "cacheWrite"
          FROM kabiro.usage_operation operation
          CROSS JOIN period
          WHERE operation.created_at>=period.starts
            AND operation.created_at<period.ends
            AND (${projectID}::uuid IS NULL OR operation.project_id=${projectID})
            AND (${rights.manager} OR operation.user_id=${actorID})
          GROUP BY operation.provider,operation.model,operation.purpose ORDER BY operation.purpose,operation.provider,operation.model`,
        database.client<Array<{ knownNanoUSD: string; incomplete: boolean }>>`
          WITH period AS (
            SELECT date_trunc('month',now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone} AS starts,
              (date_trunc('month',now() AT TIME ZONE ${policy.timezone})+interval '1 month') AT TIME ZONE ${policy.timezone} AS ends
          )
          SELECT coalesce(sum(operation.known_nano_usd),0)::text AS "knownNanoUSD",
            coalesce(bool_or(operation.has_unknown OR operation.steps = 0),false) AS incomplete
          FROM kabiro.usage_operation operation
          CROSS JOIN period
          WHERE operation.purpose<>'coding'
            AND operation.created_at>=period.starts
            AND operation.created_at<period.ends
            AND (${projectID}::uuid IS NULL OR operation.project_id=${projectID})`,
        computeAllocationIn(database.client, projectID),
      ]);
      const budget = buildCodingBudget(policy, usage, projectID);
      // Members may see inherited restrictions, never another Project's consumption.
      return {
        ...budget,
        scopes: rights.systemManager
          ? budget.scopes
          : budget.scopes.filter((scope) => scope.scope === projectID),
        canEdit: rights.manager,
        summary,
        detailScope: !projectID ? "kabiro" : rights.manager ? "project" : "own",
        allocation,
        projectAgentTotal: projectAgentTotal ?? { knownNanoUSD: "0", incomplete: false },
      };
    },
    async set(actorID: string, projectID: string | null, raw: unknown): Promise<unknown> {
      const input = executionPolicyCommand.parse(raw);
      return database.client.begin(async (sql) => {
        await authorize(sql, actorID, projectID, true);
        const db = drizzleTransaction(sql);
        const current = await policyIn(sql, projectID);
        if (current.version !== input.version)
          throw new CommandError("conflict", "Usage settings changed; reload before saving");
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
            .where(eq(usageOperation.purpose, "coding"))
            .limit(1);
          if (existing.length)
            throw new CommandError(
              "conflict",
              "The installation timezone is fixed once Coding usage exists",
            );
        }
        await persistExecutionPolicyIn(db, {
          projectID,
          actorID,
          expectedVersion: current.version,
          policy: input.policy,
          timezone: timezone ?? current.timezone,
        });
        return policyIn(sql, projectID);
      });
    },
  };
}
