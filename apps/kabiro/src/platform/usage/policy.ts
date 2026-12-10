import { createHash } from "node:crypto";
import { and, eq, isNotNull, or, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  auditEvent,
  executionPolicy as policyTable,
  usageOperation,
} from "#db/schema";
import {
  codingDecision,
  defaultExecutionPolicy,
  effectiveExecutionPolicy,
  executionPolicy,
  executionPolicyCommand,
  tighterExecutionPolicy,
} from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn, requireActiveAccountIn } from "../access/authority";

export type ComputeResources = { cpuMilli: number; memoryMiB: number };
export type ComputeAllocation = ComputeResources & { sandboxes: number };
type AllocationSQL = ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;

// Caller holds kabiro-execution-capacity until the native Attempt/Browser intent is inserted.
export async function computeAllocationIn(sql: AllocationSQL, projectID: string | null) {
  const [allocation] = await sql<ComputeAllocation[]>`
    WITH allocations AS (
      SELECT coalesce((attempt.meta#>>'{bindingIntent,resources,cpuMilli}')::int,1500) AS cpu,
        coalesce((attempt.meta#>>'{bindingIntent,resources,memoryMiB}')::int,1024) AS memory
      FROM kabiro.runtime_attempt attempt
      WHERE attempt.atespace IS NOT NULL AND attempt.deleted_at IS NULL
        AND attempt.state <> 'paused'
        AND NOT COALESCE((attempt.meta->>'createRejected')::boolean, false)
        AND NOT COALESCE((attempt.state='failed' AND attempt.observation#>>'{status,state}'='ACTOR_STATE_CRASHED'
          AND attempt.observation#>'{status,workerAssignment}' IS NULL),false)
        AND (${projectID}::uuid IS NULL OR project_id=${projectID})
      UNION ALL
      SELECT coalesce((browser.payload->>'reservedCpuMilli')::int,(browser.payload->>'cpuMilli')::int) AS cpu,
        coalesce((browser.payload->>'reservedMemoryMiB')::int,(browser.payload->>'memoryMiB')::int) AS memory
      FROM kabiro.operation browser
        JOIN kabiro.build_browser_session session ON session.id=browser.id
        JOIN kabiro.runtime_attempt attempt ON attempt.id=session.runtime_attempt_id
      WHERE browser.kind='runtime.browser'
        AND (browser.payload->>'actorDeletedAt') IS NULL
        AND (${projectID}::uuid IS NULL OR attempt.project_id=${projectID})
      UNION ALL
      SELECT coalesce((preview.payload->>'reservedCpuMilli')::int,(preview.payload->>'cpuMilli')::int) AS cpu,
        coalesce((preview.payload->>'reservedMemoryMiB')::int,(preview.payload->>'memoryMiB')::int) AS memory
      FROM kabiro.operation preview
        JOIN kabiro.runtime_attempt attempt ON attempt.id::text=preview.scope_id
      WHERE preview.kind='runtime.preview_desktop'
        AND preview.scope_type='runtime_attempt'
        AND (preview.payload->>'actorDeletedAt') IS NULL
        AND (${projectID}::uuid IS NULL OR attempt.project_id=${projectID})
    ) SELECT count(*)::int AS sandboxes,coalesce(sum(cpu),0)::int AS "cpuMilli",coalesce(sum(memory),0)::int AS "memoryMiB" FROM allocations`;
  if (!allocation) throw new Error("Compute allocation is unavailable");
  return allocation;
}

function fingerprint(value: unknown) {
  const normalize = (input: unknown): unknown =>
    Array.isArray(input)
      ? input.map(normalize)
      : input && typeof input === "object"
        ? Object.fromEntries(
            Object.entries(input)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, value]) => [key, normalize(value)]),
          )
        : input;
  return createHash("sha256")
    .update(JSON.stringify(normalize(value)))
    .digest("hex");
}

type SQL = DatabaseTransaction | ReturnType<typeof createDatabase>["client"];
const usageAdmissionLock = "kabiro-usage-admission";
export async function lockUsageIn(sql: SQL) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${usageAdmissionLock}, 0))`;
}
export async function policyIn(sql: SQL, projectID: string | null) {
  const rows = await drizzleTransaction(sql)
    .select({
      scope: policyTable.scope,
      version: policyTable.version,
      policy: policyTable.policy,
      timezone: policyTable.timezone,
    })
    .from(policyTable)
    .where(or(eq(policyTable.scope, "kabiro"), eq(policyTable.scope, projectID ?? query`NULL`)));
  const kabiro = rows.find((row) => row.scope === "kabiro");
  const project = rows.find((row) => row.scope === projectID);
  const kabiroPolicy = kabiro ? executionPolicy.parse(kabiro.policy) : defaultExecutionPolicy();
  const projectPolicy = project ? executionPolicy.parse(project.policy) : null;
  return {
    kabiro: kabiroPolicy,
    project: projectPolicy,
    effective: effectiveExecutionPolicy(kabiroPolicy, projectPolicy),
    timezone: kabiro?.timezone ?? "UTC",
    version: Number(projectID ? (project?.version ?? 0) : (kabiro?.version ?? 0)),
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
    WITH period AS (SELECT date_trunc('month',now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone} AS starts,
      (date_trunc('month',now() AT TIME ZONE ${timezone})+interval '1 month') AT TIME ZONE ${timezone} AS ends)
    SELECT coalesce(sum(entry.known_nano_usd),0)::text AS "kabiroCost",
      coalesce(bool_or(operation.id IS NOT NULL AND ((operation.rate IS NULL AND operation.created_at>=period.starts) OR (entry.event_id IS NOT NULL AND entry.nano_usd IS NULL) OR
        (entry.event_id IS NULL AND operation.settled_at IS NOT NULL AND operation.created_at>=period.starts))),false) AS "kabiroUnknown",
      coalesce(sum(entry.known_nano_usd) FILTER (WHERE operation.project_id=${projectID}::uuid),0)::text AS "projectCost",
      coalesce(bool_or((operation.rate IS NULL AND operation.created_at>=period.starts) OR (entry.event_id IS NOT NULL AND entry.nano_usd IS NULL) OR
        (entry.event_id IS NULL AND operation.settled_at IS NOT NULL AND operation.created_at>=period.starts))
        FILTER (WHERE operation.id IS NOT NULL AND operation.project_id=${projectID}::uuid),false) AS "projectUnknown",
      (SELECT ends FROM period) AS reset FROM period
    LEFT JOIN kabiro.usage_operation operation ON operation.purpose='coding'
    LEFT JOIN kabiro.usage_entry entry ON entry.operation_id=operation.id
      AND entry.occurred_at>=period.starts AND entry.occurred_at<period.ends
    WHERE operation.id IS NULL OR entry.event_id IS NOT NULL OR operation.created_at>=period.starts`;
  return usage;
}

function buildCodingBudget(
  policy: Awaited<ReturnType<typeof policyIn>>,
  usage: Awaited<ReturnType<typeof queryCodingUsageIn>>,
  projectID: string | null,
  continuation: boolean,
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
  const results = scopeEntries.map((entry) => {
    const decision = codingDecision({
      policy: entry.policy,
      knownNanoUSD: BigInt(entry.cost),
      unknown: entry.unknown,
      continuation,
    });
    return {
      ...decision,
      scope: entry.scope,
      incomplete: entry.unknown,
      knownNanoUSD: entry.cost,
      reset,
    };
  });
  return {
    ...policy,
    scopes: results,
    allowed: results.every((value) => value.allowed),
    reason: results.find((value) => !value.allowed)?.reason ?? null,
  };
}

export async function codingBudgetIn(
  sql: SQL,
  projectID: string | null,
  continuation: boolean,
  options: { lock?: boolean } = {},
) {
  if (options.lock ?? true) await lockUsageIn(sql);
  const policy = await policyIn(sql, projectID);
  const usage = await queryCodingUsageIn(sql, projectID, policy.timezone);
  return buildCodingBudget(policy, usage, projectID, continuation);
}
type PolicyCommandInput = typeof executionPolicyCommand._output;
type TransactionDB = ReturnType<typeof drizzleTransaction>;

async function findPolicyCommandReplayIn(
  db: TransactionDB,
  dedupeKey: string,
  actorID: string,
  scope: string,
  input: PolicyCommandInput,
): Promise<{ found: true; result: unknown } | { found: false }> {
  const [old] = await db
    .select({
      actorId: auditEvent.actorId,
      input: query`${auditEvent.payload}->'input'`,
      result: query`${auditEvent.payload}->'result'`,
      scope: auditEvent.scopeId,
    })
    .from(auditEvent)
    .where(eq(auditEvent.dedupeKey, dedupeKey));
  if (!old) return { found: false };
  if (
    old.actorId !== actorID ||
    old.scope !== scope ||
    fingerprint(old.input) !== fingerprint(input)
  )
    throw new CommandError("conflict", "Policy command changed input");
  return { found: true, result: old.result };
}

async function resolveUpdatedPolicyTimezoneIn(
  db: TransactionDB,
  projectID: string | null,
  current: Awaited<ReturnType<typeof policyIn>>,
  input: PolicyCommandInput,
): Promise<string | null> {
  if (current.version !== input.version)
    throw new CommandError("conflict", "Usage settings changed; reload before saving");
  if (
    projectID &&
    (input.timezone !== undefined || !tighterExecutionPolicy(current.kabiro, input.policy))
  )
    throw new CommandError("forbidden", "Project settings may only tighten Kabiro restrictions");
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
  return timezone;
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
          WITH period AS (SELECT date_trunc('month',now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone} AS starts)
          SELECT operation.provider,operation.model,operation.purpose,
            coalesce(sum(entry.known_nano_usd),0)::text AS "knownNanoUSD",
            coalesce(bool_or(entry.nano_usd IS NULL),false) AS incomplete,
            count(entry.event_id)::int AS steps,
            coalesce(sum((entry.counters->>'input')::numeric),0)::text AS input,
            coalesce(sum((entry.counters->>'output')::numeric),0)::text AS output,
            coalesce(sum((entry.counters->>'cacheRead')::numeric),0)::text AS "cacheRead",
            coalesce(sum((entry.counters->>'cacheWrite')::numeric),0)::text AS "cacheWrite"
          FROM kabiro.usage_operation operation CROSS JOIN period LEFT JOIN kabiro.usage_entry entry ON entry.operation_id=operation.id
            AND entry.occurred_at>=period.starts AND entry.occurred_at<now()
          WHERE (entry.event_id IS NOT NULL OR operation.created_at>=period.starts)
            AND (${projectID}::uuid IS NULL OR operation.project_id=${projectID})
            AND (${rights.manager} OR operation.user_id=${actorID})
          GROUP BY operation.provider,operation.model,operation.purpose ORDER BY operation.purpose,operation.provider,operation.model`,
        database.client<Array<{ knownNanoUSD: string; incomplete: boolean }>>`
          SELECT coalesce(sum(entry.known_nano_usd),0)::text AS "knownNanoUSD",coalesce(bool_or(entry.nano_usd IS NULL),false) AS incomplete
          FROM kabiro.usage_operation operation LEFT JOIN kabiro.usage_entry entry ON entry.operation_id=operation.id
            AND entry.occurred_at>=date_trunc('month',now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone}
            AND entry.occurred_at<now()
          WHERE operation.purpose<>'coding' AND (${projectID}::uuid IS NULL OR operation.project_id=${projectID})
            AND (entry.event_id IS NOT NULL OR operation.created_at>=date_trunc('month',now() AT TIME ZONE ${policy.timezone}) AT TIME ZONE ${policy.timezone})`,
        computeAllocationIn(database.client, projectID),
      ]);
      const budget = buildCodingBudget(policy, usage, projectID, false);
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
    async set(actorID: string, projectID: string | null, raw: unknown) {
      const input = executionPolicyCommand.parse(raw);
      return database.client.begin(async (sql) => {
        await authorize(sql, actorID, projectID, true);
        await lockUsageIn(sql);
        const db = drizzleTransaction(sql);
        const scope = projectID ?? "kabiro";
        const dedupeKey = `usage.policy_command:${input.commandID}`;
        const replay = await findPolicyCommandReplayIn(db, dedupeKey, actorID, scope, input);
        if (replay.found) return replay.result;
        const current = await policyIn(sql, projectID);
        const timezone = await resolveUpdatedPolicyTimezoneIn(db, projectID, current, input);
        await db
          .insert(policyTable)
          .values({
            scope,
            version: current.version + 1,
            policy: input.policy,
            timezone,
            updatedBy: actorID,
          })
          .onConflictDoUpdate({
            target: policyTable.scope,
            set: {
              version: current.version + 1,
              policy: input.policy,
              timezone,
              updatedBy: actorID,
              updatedAt: query`now()`,
            },
          });
        const result = await policyIn(sql, projectID);
        await db.insert(auditEvent).values({
          id: input.commandID,
          kind: "usage.policy_command",
          scopeType: "execution_policy",
          scopeId: scope,
          actorId: actorID,
          dedupeKey,
          payload: {
            commandId: input.commandID,
            scope,
            actorId: actorID,
            input,
            result,
          },
        });
        return result;
      });
    },
  };
}
