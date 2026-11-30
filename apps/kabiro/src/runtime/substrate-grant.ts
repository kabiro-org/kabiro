import {
  and,
  desc,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  notExists,
} from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  change,
  changeAgentSession,
  changeAgentTurnIntent,
  changeCommitOperation,
  developmentWorkspace,
  runtimeAttempt,
  substrateSource,
} from "#db/schema";
import { projectAuthorityIn } from "../access/authority";
import { lockChangeWriterIn, workspaceWriteAuthorityIn } from "../access/change-writer";
import { createAgentTurnStore } from "../agent/turns-api";
import { CommandError } from "../command-error";
import { retainedSourcePreparationIn } from "../workspace/source-role-fence";

export const substrateBootstrapContinuationBlocked =
  "Initial startup has an unsettled outcome with Source retained in its original Actor. Reconcile the startup outcome before continuing; no Feature or lifecycle hook was repeated.";

export async function substrateUnsettledBootstrapIn(
  sql: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
  workspaceID: string,
  attemptID: string,
) {
  const [row] = await drizzleTransaction(sql)
    .select({ state: runtimeAttempt.state })
    .from(runtimeAttempt)
    .innerJoin(
      developmentWorkspace,
      and(
        eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
        eq(developmentWorkspace.projectId, runtimeAttempt.projectId),
      ),
    )
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(developmentWorkspace.id, workspaceID),
        eq(developmentWorkspace.kind, "personal"),
        isNull(runtimeAttempt.changeId),
        isNull(developmentWorkspace.changeId),
        isNull(runtimeAttempt.readyAt),
        isNotNull(runtimeAttempt.failure),
        inArray(runtimeAttempt.state, ["failed", "pausing", "paused"]),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  return row;
}

// Derived retention facts, not another runtime or input-settlement state.
export async function substrateBootstrapRetentionIn(
  sql: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
  workspaceID: string,
  attemptID: string,
) {
  const db = drizzleTransaction(sql);
  const [row] = await db
    .select({ state: runtimeAttempt.state })
    .from(runtimeAttempt)
    .innerJoin(
      developmentWorkspace,
      and(
        eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
        eq(developmentWorkspace.projectId, runtimeAttempt.projectId),
      ),
    )
    .innerJoin(
      substrateSource,
      and(
        eq(substrateSource.workspaceId, developmentWorkspace.id),
        eq(substrateSource.actorUid, runtimeAttempt.actorUid),
      ),
    )
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(developmentWorkspace.id, workspaceID),
        eq(developmentWorkspace.kind, "personal"),
        isNull(runtimeAttempt.changeId),
        isNull(developmentWorkspace.changeId),
        isNull(runtimeAttempt.readyAt),
        inArray(runtimeAttempt.state, ["starting", "failed", "pausing", "paused"]),
        isNull(runtimeAttempt.stopIntendedAt),
        eq(substrateSource.owner, "actor"),
        eq(substrateSource.writable, true),
        eq(substrateSource.writerEpoch, 1),
        eq(substrateSource.generation, 0),
        isNull(substrateSource.checkpointId),
        isNull(substrateSource.checkpoint),
        notExists(
          db
            .select({ attemptID: changeAgentTurnIntent.runtimeAttemptId })
            .from(changeAgentTurnIntent)
            .where(eq(changeAgentTurnIntent.runtimeAttemptId, runtimeAttempt.id)),
        ),
      ),
    );
  return row;
}

// Cleanup authority for one already frozen Ticket handoff, never execution
// authority for its current Change writer. The storage and Change epochs are
// separate; a failed Retry cannot replace this original Source checkpoint.
// Application readiness is not Source liveness: a failed first startup must
// reconnect its exact Parent before the saved checkpoint can be confirmed.
export async function substrateTicketSourcePauseIn(sql: DatabaseTransaction, attemptID: string) {
  const [pause] = await sql<{ userID: string; projectID: string }[]>`
    SELECT original.created_by AS "userID",a.project_id AS "projectID"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
      AND w.kind='ticket' AND w.change_id=a.change_id
    JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
      AND c.project_id=a.project_id AND c.state IN ('starting','active','failed')
      AND c.cancel_requested_at IS NULL
    JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id AND ticket.id=w.ticket_id
      AND ticket.trashed_at IS NULL
    JOIN kabiro.requirement_approval approval ON approval.id=c.requirement_approval_id
    JOIN kabiro.change_agent_session session ON session.change_id=c.id AND session.runtime_attempt_id=a.id
      AND NOT session.stop_pending AND session.state IN ('failed','waiting','committed','stopped')
    JOIN kabiro.agent_turn original ON original.id=session.active_turn_id AND original.change_id=c.id
      AND original.project_id=a.project_id AND original.ticket_id=ticket.id
      AND original.created_by=a.created_by AND original.authority->>'mode'='build'
      AND original.authority->>'requirementRevisionId'=approval.requirement_revision_id::text
      AND original.state IN ('failed','completed','stopped')
    JOIN kabiro.change_agent_turn_intent input ON input.turn_id=original.id
      AND input.runtime_attempt_id=a.id AND input.session_id=session.opencode_session_id
    JOIN kabiro.substrate_source s ON s.workspace_id=w.id AND s.actor_uid=a.actor_uid
      AND s.owner='actor' AND s.writable AND s.checkpoint_id IS NULL
    JOIN kabiro.operation pause ON pause.kind='runtime.actor_rpc'
      AND pause.scope_type='runtime_attempt' AND pause.scope_id=a.id::text
      AND pause.idempotency_key='runtime.actor_rpc:'||a.id::text||':suspend:'||COALESCE(a.checkpoint->>'uuid','initial')
      AND pause.payload->>'action'='suspend'
      AND (pause.payload->>'actorUid')::uuid=a.actor_uid AND (pause.payload->>'stopId') IS NULL
      AND (pause.payload->>'attemptedAt') IS NULL
      AND pause.payload->>'originKey'=COALESCE(a.checkpoint->>'uuid','initial')
      AND NULLIF(pause.payload->'originCheckpoint','null'::jsonb) IS NOT DISTINCT FROM a.checkpoint
      AND pause.payload->>'nativeVersion'=a.observation#>>'{metadata,version}'
    JOIN kabiro.operation resumed ON resumed.kind='runtime.actor_rpc'
      AND resumed.scope_type='runtime_attempt' AND resumed.scope_id=a.id::text
      AND resumed.idempotency_key='runtime.actor_rpc:'||a.id::text||':resume:'||(pause.payload->>'originKey')
      AND resumed.payload->>'action'='resume'
      AND resumed.payload->>'originKey'=pause.payload->>'originKey'
      AND (resumed.payload->>'actorUid')::uuid=a.actor_uid
      AND (resumed.payload->>'attemptedAt') IS NOT NULL AND resumed.result->>'state'='ACTOR_STATE_RUNNING'
    WHERE a.id=${attemptID} AND a.state='pausing'
      AND a.stop_intended_at IS NULL AND a.actor_uid IS NOT NULL
      AND a.create_attempted_at IS NOT NULL AND NOT a.create_rejected
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND a.observation#>>'{status,state}'='ACTOR_STATE_RUNNING'
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=w.id AND newer.generation>a.generation)
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=c.id
        AND active.state IN ('pending','dispatching','running','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation operation
        WHERE operation.change_id=c.id AND operation.state NOT IN ('succeeded','failed'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.operation stopped
        WHERE stopped.kind='runtime.input_stop' AND stopped.scope_type='runtime_attempt'
          AND stopped.scope_id=a.id::text)`;
  if (pause) await projectAuthorityIn(sql, pause.userID, pause.projectID);
  return pause ?? null;
}

// Connector/restore capabilities identify an Attempt, not its original creator
// as a permanent writer. A recorded handoff keeps creation attribution immutable
// while the existing Change writer determines the current execution principal.
export async function substrateRuntimePrincipalIn(
  sql: DatabaseTransaction,
  attemptID: string,
  retainedSourceParent = false,
) {
  const preparation = await retainedSourcePreparationIn(sql, attemptID);
  if (preparation) return preparation.userID;
  const [principal] = await sql<{ userID: string | null }[]>`
    SELECT CASE WHEN w.kind='personal' THEN w.owner_user_id
      WHEN writer.state='human' THEN writer.user_id
      WHEN writer.state='agent' THEN turn.created_by END AS "userID"
    FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w
      ON w.id=a.workspace_id AND w.project_id=a.project_id
        AND w.change_id IS NOT DISTINCT FROM a.change_id
    LEFT JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
    LEFT JOIN kabiro.change_writer writer ON writer.change_id=c.id
    LEFT JOIN kabiro.agent_turn turn ON turn.id=writer.turn_id AND turn.change_id=c.id
    WHERE a.id=${attemptID} AND a.stop_intended_at IS NULL
       AND (a.state IN ('starting','ready') OR (${retainedSourceParent} AND a.state IN ('failed','pausing')
         AND w.kind='personal'
         AND EXISTS(SELECT 1 FROM kabiro.substrate_source s
           WHERE s.workspace_id=w.id AND s.actor_uid=a.actor_uid AND s.owner='actor'
             AND ((a.ready_at IS NULL AND a.failure IS NOT NULL)
               OR (a.state='pausing' AND a.ready_at IS NOT NULL AND NOT s.writable AND s.checkpoint_id IS NOT NULL)))))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation)`;
  if (!principal?.userID)
    throw new CommandError("forbidden", "Current native execution principal is unavailable");
  return principal.userID;
}

// Read-only control admission for an already started, durably paused canonical
// Actor. No writer/turn is acquired; no initial import or Stop-only wake qualifies.
// The native Parent capability may reconnect Source under these same retained
// facts, but Project entry and Child execution keep their separate writer grant.
// Successful Delivery's inference-stop marker does not cancel retained file access.
export async function substrateRetainedSourceIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  attemptID: string,
) {
  const [source] = await sql<{ projectID: string }[]>`
    SELECT a.project_id AS "projectID"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
      AND w.change_id IS NOT DISTINCT FROM a.change_id AND w.kind IN ('personal','ticket')
    JOIN kabiro.substrate_provision provision ON provision.owner_id=w.id
      AND provision.kind='workspace' AND provision.generation=a.generation
    JOIN kabiro.substrate_source s ON s.workspace_id=w.id AND s.actor_uid=a.actor_uid
      AND s.owner='actor' AND s.writable AND s.checkpoint_id IS NULL
    WHERE w.id=${workspaceID} AND a.id=${attemptID}
      AND a.actor_uid IS NOT NULL AND a.create_attempted_at IS NOT NULL AND NOT a.create_rejected
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND a.checkpoint->>'actorUID'=a.actor_uid::text
      AND a.checkpoint#>>'{durableSnapshot,state}'='SNAPSHOT_STORAGE_STATE_COMPLETED'
      AND a.state IN ('paused','resuming','starting','ready')
      AND a.ready_at IS NOT NULL AND a.stop_intended_at IS NULL
      AND (w.kind='personal' OR EXISTS(
        SELECT 1 FROM kabiro.change c JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id
        WHERE c.id=w.change_id AND c.runtime_attempt_id=a.id AND c.project_id=a.project_id
          AND ticket.id=w.ticket_id AND ticket.trashed_at IS NULL
          AND (c.cancel_requested_at IS NULL OR c.state='delivered')))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=w.id AND newer.generation>a.generation)
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=a.change_id
        AND active.state IN ('pending','dispatching','running','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change_agent_session session
        WHERE session.runtime_attempt_id=a.id
          AND (session.stop_pending OR session.state IN ('starting','working')))
      AND NOT EXISTS(SELECT 1 FROM kabiro.operation stopped
        WHERE stopped.kind='runtime.input_stop' AND stopped.scope_type='runtime_attempt'
          AND stopped.scope_id=a.id::text AND stopped.completed_at IS NULL)`;
  return source ?? null;
}

// Runtime access is not permission to dispatch a prompt. Fresh Ticket execution
// additionally uses the existing commissioned turn's authority and live lease.
export async function substrateWorkspaceGrantIn(
  database: ReturnType<typeof createDatabase>,
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
  newExecution = false,
) {
  const db = drizzleTransaction(sql);
  const [workspace] = await db
    .select({
      projectID: developmentWorkspace.projectId,
      kind: developmentWorkspace.kind,
      ownerID: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace) throw new CommandError("forbidden", "Current native Workspace grant required");
  if (workspace.kind === "personal") {
    await workspaceWriteAuthorityIn(sql, workspaceID, userID);
    return workspace;
  }
  if (!workspace.changeID) throw new CommandError("forbidden", "Ticket Workspace identity missing");
  const writer = await lockChangeWriterIn(sql, workspace.changeID);
  if (!writer.available) throw new CommandError("conflict", "Ticket execution is no longer active");
  if (newExecution) {
    const [pendingStop] = await db
      .select({ changeID: changeAgentSession.changeId })
      .from(changeAgentSession)
      .where(
        and(
          eq(changeAgentSession.changeId, workspace.changeID),
          eq(changeAgentSession.stopPending, true),
        ),
      );
    if (pendingStop)
      throw new CommandError(
        "conflict",
        "Confirm the recorded Agent Stop before restarting Ticket compute",
      );
  }
  if (writer.state === "human") {
    await workspaceWriteAuthorityIn(sql, workspaceID, userID);
    return workspace;
  }
  await projectAuthorityIn(sql, userID, workspace.projectID);
  if (writer.state === "agent-preparing" && writer.fenceAttemptID) {
    const preparation = await retainedSourcePreparationIn(sql, writer.fenceAttemptID);
    if (
      preparation?.workspaceID === workspaceID &&
      preparation.userID === userID &&
      preparation.turnID === writer.turnID &&
      preparation.epoch === writer.epoch &&
      (await createAgentTurnStore(database).validateExecutionIn(
        sql,
        preparation.turnID,
        preparation.ownerToken,
      ))
    )
      return workspace;
  }
  const [turn] = await sql<{ id: string; ownerToken: string | null }[]>`
    SELECT t.id,t.owner_token AS "ownerToken" FROM kabiro.agent_turn t
    JOIN kabiro.change c ON c.id=t.change_id
    JOIN kabiro.requirement_approval approval ON approval.id=c.requirement_approval_id
    WHERE t.id=${writer.turnID} AND t.change_id=${workspace.changeID} AND t.created_by=${userID}
      AND t.project_id=${workspace.projectID} AND t.ticket_id=c.ticket_id
      AND t.authority->>'mode'='build'
      AND t.authority->>'requirementRevisionId'=approval.requirement_revision_id::text
      AND t.state IN ('pending','dispatching','running','completed')
      AND NOT EXISTS(SELECT 1 FROM kabiro.change_agent_session s WHERE s.change_id=c.id AND s.stop_pending)`;
  if (writer.state !== "agent" || !turn)
    throw new CommandError("forbidden", "Current commissioned Ticket writer required");
  if (
    newExecution &&
    (!turn.ownerToken ||
      !(await createAgentTurnStore(database).validateExecutionIn(sql, turn.id, turn.ownerToken)))
  ) {
    // Delivery's existing Git owner can reopen the SAME retained runtime after
    // inference completed. This is not a new Coding grant: require the exact
    // pending integration, submitted parent, queue and completed current writer.
    // Without an already confirmed Actor it cannot provision or adopt anything.
    const [integration] = await sql`
      SELECT operation.id FROM kabiro.change_commit_operation operation
      JOIN kabiro.change c ON c.id=operation.change_id
      JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id AND ticket.trashed_at IS NULL
      JOIN kabiro.requirement_approval approval ON approval.id=c.requirement_approval_id
      JOIN kabiro.change_agent_session session ON session.change_id=c.id
      JOIN kabiro.agent_turn completed ON completed.id=session.active_turn_id
      JOIN kabiro.runtime_attempt attempt ON attempt.id=c.runtime_attempt_id
      JOIN kabiro.operation queue ON queue.kind='project.delivery_queue'
        AND queue.scope_type='project' AND queue.scope_id=c.project_id::text
        AND queue.idempotency_key='project.delivery_queue:'||c.project_id::text
        AND queue.active_key='project.delivery_queue.change:'||c.id::text
      WHERE c.id=${workspace.changeID} AND c.project_id=${workspace.projectID}
        AND c.state='active' AND c.cancel_requested_at IS NULL
        AND operation.source='integration' AND operation.state IN ('commit-intended','push-intended')
        AND operation.created_by=${userID} AND operation.branch_name=c.branch_name
        AND operation.runtime_attempt_id=attempt.id AND attempt.workspace_id=${workspaceID}
 AND attempt.stop_intended_at IS NULL
        AND attempt.state IN ('starting','ready','paused','resuming')
        AND attempt.actor_uid IS NOT NULL AND attempt.create_attempted_at IS NOT NULL
        AND attempt.delete_intended_at IS NULL AND attempt.deleted_at IS NULL AND NOT attempt.create_rejected
        AND session.runtime_attempt_id=attempt.id AND session.state='committed' AND NOT session.stop_pending
        AND completed.id=${turn.id} AND completed.change_id=c.id AND completed.state='completed'
        AND operation.expected_parent_sha=(SELECT commit_sha FROM kabiro.change_commit_operation
          WHERE change_id=c.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1)
        AND approval.requirement_revision_id=(SELECT id FROM kabiro.requirement_revision
          WHERE ticket_id=ticket.id ORDER BY ordinal DESC LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=c.id
          AND active.state IN ('pending','dispatching','running','uncertain'))
        AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
          WHERE newer.workspace_id=${workspaceID} AND newer.generation>attempt.generation)`;
    if (!integration)
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
  }
  return workspace;
}

// Call after the Workspace grant has locked its Change. The retained Source
// basis never changes, but a new Ticket execution starts at its latest submission.
export async function substrateWorkspaceRevisionIn(sql: DatabaseTransaction, workspaceID: string) {
  const db = drizzleTransaction(sql);
  const submitted = db
    .select({ revision: changeCommitOperation.commitSha })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, developmentWorkspace.changeId),
        eq(changeCommitOperation.state, "succeeded"),
      ),
    )
    .orderBy(desc(changeCommitOperation.sequence))
    .limit(1);
  const [workspace] = await db
    .select({
      revision: expression<string>`COALESCE((${submitted}),${change.baseSha},${developmentWorkspace.sourceRevision})`,
    })
    .from(developmentWorkspace)
    .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace) throw new CommandError("not-found", "Native Workspace not found");
  return workspace.revision;
}

export async function substrateWorkspaceSourceIn(
  database: ReturnType<typeof createDatabase>,
  sql: DatabaseTransaction,
  attemptID: string,
) {
  const [scope] = await sql<{ workspaceID: string; repository: string }[]>`
    SELECT w.id AS "workspaceID",project.repository_url AS repository
    FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w
      ON w.id=a.workspace_id AND w.kind IN ('personal','ticket')
        AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id
    JOIN kabiro.project project ON project.id=a.project_id
    JOIN kabiro.substrate_provision provision ON provision.owner_id=w.id AND provision.kind='workspace' AND provision.generation=a.generation
    WHERE a.id=${attemptID} AND a.state='starting' AND a.ready_at IS NULL AND a.stop_intended_at IS NULL
      AND provision.intent->>'repositoryURL'=project.repository_url
      AND provision.intent->>'revision'=a.revision AND provision.intent->>'branch'=w.source_branch
      AND a.actor_uid IS NOT NULL AND a.create_attempted_at IS NOT NULL AND NOT a.create_rejected
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=w.id AND newer.generation>a.generation)`;
  if (!scope) throw new CommandError("forbidden", "Current native Workspace Source grant required");
  const principal = await substrateRuntimePrincipalIn(sql, attemptID);
  await substrateWorkspaceGrantIn(database, sql, scope.workspaceID, principal, true);
  return scope.repository;
}
