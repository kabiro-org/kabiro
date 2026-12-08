import type { createDatabase, DatabaseTransaction } from "#db/client";

export type ComputeResources = { cpuMilli: number; memoryMiB: number };
export type ComputeAllocation = ComputeResources & { sandboxes: number };
type SQL = ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;

// Caller holds kabiro-execution-capacity until the native Attempt/Browser intent is inserted.
export async function computeAllocationIn(sql: SQL, projectID: string | null) {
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
