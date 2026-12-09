import { and, eq, inArray, isNotNull, ne, notInArray, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  developmentWorkspace,
  runtimeAttempt,
  ticket,
  workspaceSharedDocument,
} from "#db/schema";
import { CommandError } from "../../shared/command-error";
import { projectDevelopmentAuthorityIn } from "./authority";
import { workspaceAuthorityIn } from "./workspace";

export async function lockChangeWriterIn(sql: DatabaseTransaction, changeID: string) {
  // Admission already orders Change before membership. Source and handoff use
  // the same order, including when a save waits for an admitted Agent turn.
  const db = drizzleTransaction(sql);
  const lockedChange = alias(change, "change");
  const lockedTicket = alias(ticket, "ticket");
  const [locked] = await db
    .select({
      projectID: lockedChange.projectId,
      available: query<boolean>`${lockedChange.state} IN ('starting','active','failed') AND ${lockedChange.cancelRequestedAt} IS NULL AND ${lockedTicket.trashedAt} IS NULL`,
      state: lockedChange.writerState,
      epoch: query<string>`${lockedChange.writerEpoch}::text`,
      userID: lockedChange.writerUserId,
      turnID: query<string | null>`${lockedChange.meta}->>'writerTurnId'`,
      fenceAttemptID: lockedChange.writerFenceAttemptId,
      fenceRequired: query<boolean>`COALESCE((${lockedChange.meta}->>'writerFenceRequired')::boolean, false)`,
      requestedBy: lockedChange.writerRequestedBy,
      requestID: query<string | null>`${lockedChange.meta}->>'writerRequestId'`,
      handoffKind: query<
        "takeover" | "release"
      >`COALESCE(${lockedChange.meta}->>'writerHandoffKind', 'takeover')`,
    })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });
  if (!locked) throw new CommandError("not-found", "Change not found");
  return locked;
}

export async function claimAgentWriterIn(
  sql: DatabaseTransaction,
  changeID: string,
  turnID: string,
  commissionerID: string,
) {
  const writer = await lockChangeWriterIn(sql, changeID);
  const db = drizzleTransaction(sql);
  const [sharedDraft] = await db
    .select({ path: workspaceSharedDocument.path })
    .from(workspaceSharedDocument)
    .innerJoin(
      developmentWorkspace,
      eq(developmentWorkspace.id, workspaceSharedDocument.workspaceId),
    )
    .where(
      and(
        eq(developmentWorkspace.changeId, changeID),
        ne(workspaceSharedDocument.syncState, "clean"),
      ),
    )
    .limit(1);
  if (sharedDraft)
    throw new CommandError(
      "conflict",
      "Save or resolve shared editor buffers before commissioning background Coding.",
    );
  const [integration] = await db
    .select({ id: changeCommitOperation.id })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, changeID),
        eq(changeCommitOperation.source, "integration"),
        notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
      ),
    )
    .limit(1);
  if (integration)
    throw new CommandError(
      "conflict",
      "Wait for the retained integration outcome before starting another Agent turn.",
    );
  if (writer.state === "human" && writer.userID !== commissionerID) {
    let activeHolder = true;
    try {
      if (!writer.userID)
        throw new CommandError("conflict", "Human writer identity is unavailable");
      await projectDevelopmentAuthorityIn(sql, writer.userID, writer.projectID);
    } catch (cause) {
      if (!(cause instanceof CommandError) || !["forbidden", "not-found"].includes(cause.code))
        throw cause;
      activeHolder = false;
    }
    if (activeHolder)
      throw new CommandError(
        "conflict",
        "Another developer holds editing. Wait for release before commissioning Coding. Your draft is unchanged.",
      );
  }
  let fencePrevious = writer.state === "human";
  if (writer.state === "handoff")
    throw new CommandError("conflict", "Wait for editing takeover before starting the Agent");
  if (["agent", "agent-preparing"].includes(writer.state) && writer.turnID !== turnID) {
    const [settled] = await sql<{ requiresFence: boolean | null }[]>`SELECT previous.id,
        ((session.session_state='failed' AND previous.state='failed')
          OR (session.session_state IS NOT NULL AND previous.coding_runtime_attempt_id IS NULL
            AND previous.state IN ('failed','stopped'))
          OR (session.session_state='waiting' AND previous.state='completed')) AS "requiresFence"
        FROM kabiro.agent_turn previous
        JOIN kabiro.change session ON session.id=previous.change_id
        WHERE previous.id=${writer.turnID} AND previous.change_id=${changeID}
          AND ((NOT session.session_stop_pending AND (session.session_state IN ('committed','stopped')
          OR (session.session_state='failed' AND session.session_active_turn_id=${writer.turnID}
            AND previous.state='failed')
          OR (session.session_state='waiting' AND session.session_active_turn_id=previous.id
            AND previous.state='completed' AND session.session_runtime_attempt_id=previous.coding_runtime_attempt_id
            AND session.opencode_session_id=previous.coding_session_id
            AND EXISTS(SELECT 1 FROM kabiro.change_commit_operation operation
              WHERE operation.id=previous.id AND operation.change_id=${changeID}
                AND operation.source='agent' AND operation.runtime_attempt_id=previous.coding_runtime_attempt_id
                AND operation.state='failed' AND operation.commit_sha IS NULL AND operation.completed_at IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation operation
              WHERE operation.change_id=${changeID} AND operation.state NOT IN ('succeeded','failed')))))
          OR (previous.state IN ('failed','stopped')
            AND previous.coding_prompt_id IS NOT NULL AND previous.coding_runtime_attempt_id IS NULL
            AND (session.session_state IS NULL OR NOT session.session_stop_pending)))
          AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE change_id=${changeID} AND id<>${turnID} AND state IN ('pending','dispatching','running','uncertain'))`;
    // Known failures and completed empty turns can still own hooks or background
    // processes. A completed no-change commit permits another explicit prompt,
    // but its previous runtime must be fully fenced before the next writer grant.
    // Uncertain work and unconfirmed Stop remain ineligible.
    const [previous] = writer.turnID
      ? await db
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.id, writer.turnID),
              inArray(agentTurn.state, ["completed", "stopped", "failed"]),
            ),
          )
      : [];
    if (!settled || !previous)
      throw new CommandError("conflict", "The previous Agent writer has not been safely released");
    fencePrevious ||= Boolean(settled.requiresFence);
  }
  await db
    .update(change)
    .set({
      writerState: "agent-preparing",
      writerUserId: null,
      writerFenceAttemptId: query`CASE WHEN COALESCE((${change.meta}->>'writerFenceRequired')::boolean, false) THEN ${change.writerFenceAttemptId}
      ELSE ${change.runtimeAttemptId} END`,
      writerRequestedBy: null,
      writerEpoch: query`${change.writerEpoch}+1`,
      writerUpdatedAt: query`now()`,
      meta: query`${change.meta} || jsonb_build_object(
        'writerTurnId', ${turnID}::text,
        'writerFenceRequired', COALESCE((${change.meta}->>'writerFenceRequired')::boolean, false) OR ${fencePrevious}::boolean,
        'writerRequestId', NULL::text,
        'writerHandoffKind', 'takeover'::text
      )`,
    })
    .where(eq(change.id, changeID));
}

export async function workspaceWriteAuthorityIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
) {
  const [workspace] = await drizzleTransaction(sql)
    .select({
      projectID: developmentWorkspace.projectId,
      kind: developmentWorkspace.kind,
      ownerID: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace) throw new CommandError("not-found", "Workspace not found");
  const writer = workspace.changeID ? await lockChangeWriterIn(sql, workspace.changeID) : null;
  const access = await workspaceAuthorityIn(sql, workspaceID, userID, true);
  if (
    writer &&
    (!writer.available ||
      writer.state !== "human" ||
      (!access.collaborative && writer.userID !== userID))
  )
    throw new CommandError(
      "conflict",
      "This Workspace is observation-only. Take over editing before changing files or running commands.",
    );
  if (writer && workspace.changeID)
    writerActivity.observe(workspace.changeID, userID, writer.epoch, "edit");
  return { ...workspace, writerEpoch: writer?.epoch, accessVersion: access.accessVersion };
}

export async function runtimeWriteAuthorityIn(
  sql: DatabaseTransaction,
  attemptID: string,
  userID: string,
) {
  const [attempt] = await drizzleTransaction(sql)
    .select({ workspaceID: runtimeAttempt.workspaceId })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.state, "ready"),
        isNotNull(runtimeAttempt.workspaceId),
      ),
    );
  if (!attempt?.workspaceID)
    throw new CommandError("conflict", "Runtime writing authority is unavailable");
  return workspaceWriteAuthorityIn(sql, attempt.workspaceID, userID);
}

export const writerIdleMilliseconds = 5 * 60_000;
type Activity = {
  userID: string;
  epoch: string;
  observed: number;
  edited: number | null;
  seen: number | null;
  touched: number;
};

/** Ephemeral display/courtesy signals. Never a lease or a writing grant. */
export class WriterActivity {
  readonly #items = new Map<string, Activity>();
  #swept = 0;
  constructor(private readonly now: () => number = () => performance.now()) {}

  #entry(changeID: string, userID: string, epoch: string) {
    const now = this.now();
    if (now - this.#swept > 60_000) {
      this.#swept = now;
      for (const [id, item] of this.#items)
        if (now - item.touched > 24 * 60 * 60_000) this.#items.delete(id);
    }
    let entry = this.#items.get(changeID);
    if (!entry || entry.userID !== userID || entry.epoch !== epoch) {
      entry = { userID, epoch, observed: now, edited: null, seen: null, touched: now };
      this.#items.set(changeID, entry);
    } else entry.touched = now;
    return entry;
  }

  observe(changeID: string, userID: string, epoch: string, kind: "edit" | "heartbeat") {
    const entry = this.#entry(changeID, userID, epoch);
    entry.touched = this.now();
    entry.seen = entry.touched;
    if (kind === "edit") entry.edited = entry.touched;
  }

  snapshot(changeID: string, userID: string, epoch: string) {
    const entry = this.#entry(changeID, userID, epoch);
    const elapsed = Math.max(0, this.now() - (entry.edited ?? entry.observed));
    return {
      idle: elapsed >= writerIdleMilliseconds,
      secondsSinceEdit: entry.edited === null ? null : Math.floor(elapsed / 1000),
      connected: entry.seen !== null && this.now() - entry.seen < 45_000,
    };
  }

  clear(changeID: string) {
    this.#items.delete(changeID);
  }
}

export const writerActivity = new WriterActivity();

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
    JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
      AND c.project_id=a.project_id AND c.state='active' AND c.cancel_requested_at IS NULL
      AND c.writer_state='agent-preparing'
      AND NOT COALESCE((c.meta->>'writerFenceRequired')::boolean, false) AND c.writer_fence_attempt_id=a.id
      AND c.session_runtime_attempt_id=a.id AND c.session_state='committed' AND NOT c.session_stop_pending
      AND (c.meta->>'sessionNativeSessionConfirmedAt') IS NOT NULL
    JOIN kabiro.agent_turn turn ON turn.id=(c.meta->>'writerTurnId')::uuid AND turn.change_id=c.id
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
      AND a.actor_uid IS NOT NULL AND (a.meta->>'createAttemptedAt') IS NOT NULL
      AND NOT COALESCE((a.meta->>'createRejected')::boolean, false)
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND a.observation#>>'{metadata,uid}'=a.actor_uid::text
      AND a.observation#>>'{status,state}' IN ('ACTOR_STATE_SUSPENDED','ACTOR_STATE_RESUMING','ACTOR_STATE_RUNNING')
      AND a.meta#>>'{checkpoint,actorUID}'=a.actor_uid::text
      AND a.meta#>>'{checkpoint,durableSnapshot,state}'='SNAPSHOT_STORAGE_STATE_COMPLETED'
      AND a.ready_at IS NOT NULL AND a.failure IS NULL AND a.stop_intended_at IS NULL
      AND ((turn.input->>'kind'='change-repair' AND NOT (turn.authority ? 'review')
        AND NOT (turn.meta->>'codingBootstrap')::boolean
        AND turn.coding_session_id=COALESCE(c.meta->>'sessionImplementationSessionId',previous.coding_session_id)
        AND EXISTS(SELECT 1 FROM kabiro.agent_turn coding
          WHERE coding.change_id=c.id AND coding.state='completed'
            AND coding.authority->>'mode'='build' AND NOT (coding.authority ? 'review')
            AND coding.coding_prompt_id IS NOT NULL
            AND coding.coding_runtime_attempt_id=a.id
            AND coding.coding_session_id=turn.coding_session_id
            AND coding.coding_prompt_id<>turn.coding_prompt_id))
        OR (turn.input->>'kind'='change-review' AND turn.authority ? 'review'
          AND (turn.meta->>'codingBootstrap')::boolean AND turn.coding_session_id<>previous.coding_session_id))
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
      a.meta#>>'{bindingIntent,templateUID}' AS "templateUID",
      a.meta#>>'{bindingIntent,templateVersion}' AS "templateVersion",
      a.meta#>>'{bindingIntent,templateSHA256}' AS "templateSHA256",
      provision.intent->>'templateSHA256' AS "provisionSHA256"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace workspace ON workspace.id=a.workspace_id
      AND workspace.project_id=a.project_id AND workspace.change_id=a.change_id
      AND workspace.kind='ticket'
    JOIN kabiro.change change ON change.id=a.change_id AND change.runtime_attempt_id=a.id
      AND change.project_id=a.project_id AND change.state='starting'
      AND change.writer_state='agent-preparing' AND change.writer_epoch=${epoch}::bigint
      AND NOT COALESCE((change.meta->>'writerFenceRequired')::boolean, false) AND change.writer_fence_attempt_id=a.id
      AND change.session_state IS NULL
    JOIN kabiro.agent_turn current ON current.id=(change.meta->>'writerTurnId')::uuid AND current.id=${commission.turnID}
      AND current.change_id=change.id AND current.state='pending'
      AND current.owner_token=${commission.ownerToken}
      AND current.owner_expires_at>clock_timestamp()
      AND current.input->>'kind'='change-start' AND current.authority->>'mode'='build'
      AND NOT (current.authority ? 'review')
      AND current.coding_prompt_id IS NOT NULL AND (current.meta->>'codingBootstrap')::boolean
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
      AND a.state='starting' AND a.ready_at IS NULL
      AND a.failure IS NULL AND a.stop_intended_at IS NULL
      AND a.actor_uid IS NOT NULL AND (a.meta->>'createAttemptedAt') IS NOT NULL
      AND NOT COALESCE((a.meta->>'createRejected')::boolean, false)
      AND NULLIF(a.meta->'checkpoint','null'::jsonb) IS NULL
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND a.observation#>>'{metadata,uid}'=a.actor_uid::text
      AND a.observation#>>'{status,state}'='ACTOR_STATE_RESUMING'
      AND a.meta#>>'{bindingIntent,deployment}'='fresh-workspaces'
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=workspace.id AND newer.generation>a.generation)
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt other
        WHERE other.workspace_id=workspace.id AND other.id<>a.id AND (
          other.generation<a.generation AND other.state='stopped'
          AND other.deleted_at IS NOT NULL
          AND other.meta#>>'{bindingIntent,projectID}'=a.project_id::text
          AND other.meta#>>'{bindingIntent,workspaceID}'=workspace.id::text
          AND other.meta#>>'{bindingIntent,generation}'=other.generation::text) IS NOT TRUE)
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
            OR NOT (previous.meta->>'codingBootstrap')::boolean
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
