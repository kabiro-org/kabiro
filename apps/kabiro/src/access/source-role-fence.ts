import { z } from "zod";
import type { DatabaseTransaction } from "#db/client";

// Internal commissions bind the current Turn. Reconnection waits outside SQL;
// real role acknowledgements share the caller's validated Turn/Change transaction.
// Ordinary human handoff has no mode and always needs its real fence.
export type SourceRoleFence =
  | {
      mode: "retained-preparation";
      turnID: string;
      ownerToken: string;
      attemptID: string;
    }
  | {
      mode: "initial-bootstrap";
      sql: DatabaseTransaction;
      turnID: string;
      ownerToken: string;
    }
  | {
      mode: "dispatch";
      sql: DatabaseTransaction;
      turnID: string;
      ownerToken: string;
      attemptID: string;
      sessionID: string;
    };

// A pending repair/review may reconnect ONLY its already admitted canonical
// Actor. This is read-only Source preparation, not a writer grant, bootstrap
// exemption or permission to replay the previous Session's input.
export async function retainedSourcePreparationIn(sql: DatabaseTransaction, attemptID: string) {
  const [row] = await sql<
    {
      changeID: string;
      workspaceID: string;
      userID: string;
      turnID: string;
      ownerToken: string;
      epoch: string;
      state: string;
    }[]
  >`SELECT c.id AS "changeID",w.id AS "workspaceID",turn.created_by AS "userID",
      turn.id AS "turnID",turn.owner_token AS "ownerToken",c.writer_epoch::text AS epoch,a.state
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
      AND w.change_id=a.change_id AND w.kind='ticket'
      AND w.source_actor_uid=a.actor_uid AND w.source_owner='actor'
      AND w.source_writable AND w.source_checkpoint_id IS NULL
    JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
      AND c.project_id=a.project_id AND c.state='active' AND c.cancel_requested_at IS NULL
      AND c.writer_state='agent-preparing'
      AND NOT c.writer_fence_required AND c.writer_fence_attempt_id=a.id
      AND c.session_runtime_attempt_id=a.id AND c.session_state='committed' AND NOT c.session_stop_pending
      AND c.session_native_session_confirmed_at IS NOT NULL
    JOIN kabiro.agent_turn turn ON turn.id=c.writer_turn_id AND turn.change_id=c.id
      AND turn.project_id=a.project_id AND turn.ticket_id=c.ticket_id
      AND turn.state='pending' AND turn.owner_token IS NOT NULL
      AND turn.owner_expires_at>clock_timestamp() AND turn.authority->>'mode'='build'
      AND turn.input->>'kind' IN ('change-repair','change-review')
      AND turn.coding_prompt_id IS NOT NULL AND turn.coding_runtime_attempt_id IS NULL
    JOIN kabiro.agent_turn previous ON previous.id=c.session_active_turn_id
      AND previous.change_id=c.id AND previous.state='completed' AND previous.id<>turn.id
      AND previous.coding_prompt_id IS NOT NULL
      AND previous.coding_runtime_attempt_id=a.id AND previous.coding_session_id=c.opencode_session_id
      AND previous.coding_prompt_id<>turn.coding_prompt_id
    WHERE a.id=${attemptID} AND a.state IN ('paused','starting','ready')
      AND a.actor_uid IS NOT NULL AND a.create_attempted_at IS NOT NULL AND NOT a.create_rejected
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND a.binding_intent->>'sourceRestoreProtocol'='2'
      AND a.observation#>>'{metadata,uid}'=a.actor_uid::text
      AND a.observation#>>'{status,state}' IN ('ACTOR_STATE_SUSPENDED','ACTOR_STATE_RESUMING','ACTOR_STATE_RUNNING')
      AND a.checkpoint->>'actorUID'=a.actor_uid::text
      AND a.checkpoint#>>'{durableSnapshot,state}'='SNAPSHOT_STORAGE_STATE_COMPLETED'
      AND a.ready_at IS NOT NULL AND a.failure IS NULL AND a.stop_intended_at IS NULL
      AND ((turn.input->>'kind'='change-repair' AND NOT (turn.authority ? 'review')
        AND NOT turn.coding_bootstrap
        AND turn.coding_session_id=COALESCE(c.session_implementation_session_id,previous.coding_session_id)
        AND EXISTS(SELECT 1 FROM kabiro.agent_turn coding
          WHERE coding.change_id=c.id AND coding.state='completed'
            AND coding.authority->>'mode'='build' AND NOT (coding.authority ? 'review')
            AND coding.coding_prompt_id IS NOT NULL
            AND coding.coding_runtime_attempt_id=a.id
            AND coding.coding_session_id=turn.coding_session_id
            AND coding.coding_prompt_id<>turn.coding_prompt_id))
        OR (turn.input->>'kind'='change-review' AND turn.authority ? 'review'
          AND turn.coding_bootstrap AND turn.coding_session_id<>previous.coding_session_id))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=w.id AND newer.generation>a.generation)
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn other WHERE other.change_id=c.id AND other.id<>turn.id
        AND other.state IN ('pending','dispatching','running','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation operation
        WHERE operation.change_id=c.id AND operation.state NOT IN ('succeeded','failed'))`;
  return row ?? null;
}

const retainedBootstrapTemplate = z.object({
  metadata: z.object({ uid: z.string(), version: z.string(), atespace: z.string() }),
  containers: z.array(
    z.object({
      name: z.string(),
      image: z.string(),
      env: z.array(z.object({ name: z.string(), value: z.string() })),
    }),
  ),
});
const sourceBootstrap = z.object({
  sourceHandoff: z.literal(true),
  assignment: z.object({
    runtimeAttemptId: z.string(),
    generation: z.number().int().positive(),
    repositoryIdentity: z.string(),
    workspaceFolder: z.literal("/var/lib/kabiro/source/project"),
    connectorStateDir: z.literal("/var/lib/kabiro/control"),
    preserveWorkspace: z.literal(true),
  }),
  source: z.object({ workspaceId: z.string(), projectId: z.string() }),
});

// Called only after the native owner verified the template's immutable profile.
// Never persist or return the credential-bearing bootstrap body.
export function templateInitialSourceRole(
  value: unknown,
  identity: {
    attemptID: string;
    generation: number;
    workspaceID: string;
    projectID: string;
    workloadImage: string;
  },
) {
  const parsed = retainedBootstrapTemplate.safeParse(value);
  if (!parsed.success) return false;
  const workload = parsed.data.containers.filter(
    (container) => container.name === "kabiro-control",
  );
  const container = workload[0];
  if (workload.length !== 1 || !container || container.image !== identity.workloadImage)
    return false;
  const environment = container.env.filter((item) => item.name === "KABIRO_SUBSTRATE_BOOTSTRAP");
  if (environment.length !== 1) return false;
  let bootstrap: z.infer<typeof sourceBootstrap>;
  try {
    bootstrap = sourceBootstrap.parse(JSON.parse(environment[0]?.value ?? ""));
  } catch {
    return false;
  }
  return (
    bootstrap.assignment.runtimeAttemptId === identity.attemptID &&
    bootstrap.assignment.generation === identity.generation &&
    bootstrap.assignment.repositoryIdentity === identity.projectID &&
    bootstrap.source.workspaceId === identity.workspaceID &&
    bootstrap.source.projectId === identity.projectID
  );
}

export async function initialSourceRoleIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  attemptID: string,
  epoch: string,
  commission: Extract<SourceRoleFence, { mode: "initial-bootstrap" }>,
) {
  const [row] = await sql<
    {
      atespace: string;
      template: unknown;
      templateUID: string;
      templateVersion: string;
      templateSHA256: string;
      provisionSHA256: string;
    }[]
  >`SELECT a.atespace,provision.resources->'template'->'value' AS template,
      a.binding_intent->>'templateUID' AS "templateUID",
      a.binding_intent->>'templateVersion' AS "templateVersion",
      a.binding_intent->>'templateSHA256' AS "templateSHA256",
      provision.intent->>'templateSHA256' AS "provisionSHA256"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace workspace ON workspace.id=a.workspace_id
      AND workspace.project_id=a.project_id AND workspace.change_id=a.change_id
      AND workspace.kind='ticket'
    JOIN kabiro.change change ON change.id=a.change_id AND change.runtime_attempt_id=a.id
      AND change.project_id=a.project_id AND change.state='starting'
      AND change.writer_state='agent-preparing' AND change.writer_epoch=${epoch}::bigint
      AND NOT change.writer_fence_required AND change.writer_fence_attempt_id=a.id
      AND change.session_state IS NULL
    JOIN kabiro.agent_turn current ON current.id=change.writer_turn_id AND current.id=${commission.turnID}
      AND current.change_id=change.id AND current.state='pending'
      AND current.owner_token=${commission.ownerToken}
      AND current.owner_expires_at>clock_timestamp()
      AND current.input->>'kind'='change-start' AND current.authority->>'mode'='build'
      AND NOT (current.authority ? 'review')
      AND current.coding_prompt_id IS NOT NULL AND current.coding_bootstrap
      AND current.coding_runtime_attempt_id IS NULL
    JOIN kabiro.operation resumed ON resumed.kind='runtime.actor_rpc'
      AND resumed.scope_type='runtime_attempt' AND resumed.scope_id=a.id::text
      AND resumed.idempotency_key='runtime.actor_rpc:'||a.id::text||':resume:initial'
      AND resumed.payload->>'action'='resume' AND resumed.payload->>'originKey'='initial'
      AND NULLIF(resumed.payload->'originCheckpoint','null'::jsonb) IS NULL
      AND (resumed.payload->>'actorUid')::uuid=a.actor_uid
      AND (resumed.payload->>'attemptedAt') IS NOT NULL AND resumed.result IS NULL
    JOIN kabiro.substrate_provision provision ON provision.owner_id=workspace.id
      AND provision.kind='workspace' AND provision.generation=a.generation
      AND jsonb_typeof(provision.resources->'template'->'value')='object'
      AND provision.intent#>>'{configuration,deployment}'='fresh-workspaces'
    WHERE workspace.id=${workspaceID} AND a.id=${attemptID}
      AND workspace.source_actor_uid=a.actor_uid AND workspace.source_owner='actor' AND workspace.source_writable
      AND workspace.source_checkpoint_id IS NULL AND workspace.source_seed_confirmed_at IS NOT NULL
      AND workspace.source_service_base::text=workspace.source_seed->>'id'
      AND workspace.source_seed->>'workspaceID'=workspace.id::text
      AND workspace.source_seed->>'projectID'=a.project_id::text AND workspace.source_seed->>'revision'=a.revision
      AND workspace.source_seed->>'repositoryURL'=provision.intent->>'repositoryURL'
      AND workspace.source_seed->>'branch'=provision.intent->>'branch'
      AND workspace.source_checkpoint->>'workspaceID'=workspace.id::text
      AND workspace.source_checkpoint->'actorUID'='null'::jsonb
      AND workspace.source_checkpoint->'seedID'=workspace.source_seed->'id'
      AND workspace.source_generation>0
      AND (workspace.source_checkpoint->>'generation')::bigint=workspace.source_generation
      AND (workspace.source_checkpoint->>'writerEpoch')::bigint+1=workspace.source_writer_epoch
      AND a.state='starting' AND a.ready_at IS NULL
      AND a.failure IS NULL AND a.stop_intended_at IS NULL
      AND a.actor_uid IS NOT NULL AND a.create_attempted_at IS NOT NULL
      AND NOT a.create_rejected AND a.checkpoint IS NULL
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND a.observation#>>'{metadata,uid}'=a.actor_uid::text
      AND a.observation#>>'{status,state}'='ACTOR_STATE_RESUMING'
      AND a.binding_intent->>'deployment'='fresh-workspaces'
      AND a.binding_intent->>'sourceRestoreProtocol'='2'
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=workspace.id AND newer.generation>a.generation)
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt other
        WHERE other.workspace_id=workspace.id AND other.id<>a.id AND (
          other.generation<a.generation AND other.state='stopped'
          AND other.deleted_at IS NOT NULL AND other.binding_intent->>'sourceRestoreProtocol'='2'
          AND other.binding_intent->>'projectID'=a.project_id::text
          AND other.binding_intent->>'workspaceID'=workspace.id::text
          AND other.binding_intent->>'generation'=other.generation::text) IS NOT TRUE)
      AND NOT EXISTS(SELECT 1 FROM kabiro.operation other
        WHERE other.kind='runtime.actor_rpc' AND other.scope_type='runtime_attempt'
          AND other.scope_id=a.id::text AND other.payload->>'action'='suspend')
      AND NOT EXISTS(SELECT 1 FROM kabiro.audit_event decision
        WHERE decision.kind='access.change_editing_decision'
          AND decision.scope_type='change' AND decision.scope_id=change.id::text)
      AND NOT EXISTS(SELECT 1 FROM kabiro.operation submission
        WHERE submission.kind='workspace.submission' AND submission.scope_type='workspace'
          AND submission.scope_id=workspace.id::text)
      AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation WHERE change_id=change.id)
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn previous
        WHERE previous.change_id=change.id AND previous.id<>current.id
          AND (previous.state NOT IN ('failed','stopped') OR previous.coding_prompt_id IS NULL
            OR NOT previous.coding_bootstrap
            OR previous.coding_runtime_attempt_id IS NOT NULL OR previous.authority ? 'review'))`;
  if (!row) return false;
  // Provisioning retains metadata only. Reading the credential-bearing native
  // specification belongs to its existing runtime owner, never this cache.
  const parsed = retainedBootstrapTemplate.pick({ metadata: true }).safeParse(row.template);
  if (!parsed.success) return false;
  const template = parsed.data;
  return (
    template.metadata.uid === row.templateUID &&
    template.metadata.version === row.templateVersion &&
    template.metadata.atespace === row.atespace &&
    row.templateSHA256 === row.provisionSHA256
  );
}
