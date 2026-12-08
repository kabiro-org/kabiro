import { z } from "zod";
import type { createDatabase } from "#db/client";
import { runtimeIdentity } from "#domain/runtime/identity";
import { developerIDEIdentity } from "#domain/workspace/developer-ide";
import {
  createSubstrateControl,
  type SubstrateCall,
  SubstrateRPCError,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";

const kubernetesName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/);
export const resetResources = z.strictObject({
  nativeScopes: z.array(
    z.strictObject({
      name: z.string().regex(/^fa-[a-f0-9]{32}$/),
      connection: substrateConnection,
    }),
  ),
  editorNamespaces: z.array(z.string().regex(/^kabiro-editor-[a-f0-9]{32}$/)),
  capacityPools: z.array(z.strictObject({ namespace: kubernetesName, name: kubernetesName })),
});
export type ResetResources = z.infer<typeof resetResources>;

/** Read the disposable database, never a cluster-wide ownership guess. */
export async function readResetResources(database: ReturnType<typeof createDatabase>) {
  return database.client.begin(async (sql) => {
    const pending = await sql`SELECT id FROM kabiro.runtime_attempt
      WHERE state NOT IN ('stopped','failed') LIMIT 1`;
    const unsettled = await sql`SELECT id AS change_id FROM kabiro.change
      WHERE session_stop_pending OR session_state IN ('starting','working')
      UNION ALL SELECT change_id FROM kabiro.agent_turn
      WHERE state IN ('pending','dispatching','running','uncertain')
      UNION ALL SELECT change_id FROM kabiro.change_commit_operation
      WHERE state NOT IN ('succeeded','failed') LIMIT 1`;
    if (pending.length || unsettled.length)
      throw new Error("Reset refused: finish active runtimes and unconfirmed Coding Stop first");
    const uncertain = await sql`SELECT 1 FROM kabiro.runtime_attempt
      WHERE atespace IS NOT NULL AND (meta->>'createAttemptedAt') IS NOT NULL
        AND actor_uid IS NULL AND NOT COALESCE((meta->>'createRejected')::boolean, false)
      UNION ALL SELECT 1 FROM kabiro.substrate_provision p,
        LATERAL (VALUES (p.resources->'atespace'), (p.resources->'policy'), (p.resources->'template')) AS r(entry)
      WHERE r.entry->>'attemptedAt' IS NOT NULL
        AND NULLIF(r.entry->'value','null'::jsonb) IS NULL
        AND NOT COALESCE((r.entry->>'rejected')::boolean, false)
      UNION ALL SELECT 1 FROM kabiro.installation_setting
      WHERE key LIKE 'runtime_worker_capacity:%'
        AND payload#>>'{payload,attemptedAt}' IS NOT NULL
        AND NULLIF(payload#>'{result,pool}','null'::jsonb) IS NULL
        AND NOT COALESCE((payload#>>'{payload,rejected}')::boolean, false) LIMIT 1`;
    if (uncertain.length)
      throw new Error(
        "Reset refused: a native create outcome is unconfirmed; its original intent was retained",
      );
    // Include provisioning intents that never reached an Actor binding. An
    // uncertain create or partially created template is not an empty runtime.
    const scopes = await sql<{ name: string; connection: unknown }[]>`
      SELECT atespace AS name,meta#>'{bindingIntent,connection}' AS connection FROM kabiro.runtime_attempt
      WHERE atespace IS NOT NULL
      UNION
      SELECT 'fa-'||replace(runtime_attempt_id::text,'-',''),intent#>'{configuration,connection}'
        FROM kabiro.substrate_provision WHERE runtime_attempt_id IS NOT NULL`;
    const workspaces = await sql<
      { workspaceID: string; generation: number; connection: unknown }[]
    >`SELECT owner_id::text AS "workspaceID",generation::float8 AS generation,
      intent#>'{configuration,connection}' AS connection FROM kabiro.substrate_provision
      WHERE kind='workspace'`;
    const editors = await sql<{ userID: string; resourceID: string; epoch: number }[]>`
      SELECT scope_id AS "userID",payload->>'resourceId' AS "resourceID",
        (payload->>'serviceEpoch')::float8 AS epoch
      FROM kabiro.operation
      WHERE kind='workspace.developer_ide' AND scope_type='user'`;
    const pools = await sql<{ namespace: string; name: string }[]>`
      SELECT payload#>>'{payload,intent,pool,metadata,namespace}' AS namespace,
        payload#>>'{payload,intent,pool,metadata,name}' AS name FROM kabiro.installation_setting
      WHERE key LIKE 'runtime_worker_capacity:%'`;
    return resetResources.parse({
      nativeScopes: [
        ...scopes,
        ...workspaces.map((workspace) => ({
          name: `fa-${runtimeIdentity(workspace.workspaceID, workspace.generation).attemptID.replaceAll("-", "")}`,
          connection: workspace.connection,
        })),
      ],
      editorNamespaces: editors.map(
        (editor) => developerIDEIdentity(editor.userID, editor.epoch, editor.resourceID).namespace,
      ),
      capacityPools: pools,
    });
  });
}

/** Read-only. Reset never deletes native resources on the operator's behalf. */
export async function requireResetResourcesAbsent(
  input: ResetResources,
  observeKubernetes: (
    kind: "namespace" | "workerpool",
    name: string,
    namespace?: string,
  ) => Promise<boolean>,
  native: (
    connection: ResetResources["nativeScopes"][number]["connection"],
  ) => SubstrateCall = createSubstrateControl,
) {
  const resources = resetResources.parse(input);
  for (const scope of resources.nativeScopes) {
    let absent = false;
    try {
      await native(scope.connection)("GetAtespace", { atespace: { name: scope.name } });
    } catch (error) {
      if (!(error instanceof SubstrateRPCError) || error.code !== "NotFound") throw error;
      absent = true;
    }
    if (!absent)
      throw new Error(
        `Reset refused: native scope ${scope.name} still exists. Finish its exactly owned Substrate cleanup first`,
      );
  }
  for (const namespace of resources.editorNamespaces)
    if (await observeKubernetes("namespace", namespace))
      throw new Error(`Reset refused: Developer IDE Namespace ${namespace} still exists`);
  for (const pool of resources.capacityPools)
    if (await observeKubernetes("workerpool", pool.name, pool.namespace))
      throw new Error(
        `Reset refused: native capacity WorkerPool ${pool.namespace}/${pool.name} still exists`,
      );
}
