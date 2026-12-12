import {
  and,
  desc,
  eq,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  type SQL,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  developmentWorkspace,
  runtimeAttempt,
  substrateProvision,
} from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity } from "#domain/runtime";
import { createAgentTurnStore } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import {
  lockChangeIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
import {
  withRuntimeSingleflight,
  withTryRuntimeSingleflight,
} from "../../platform/installation/maintenance";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "./git-http";
import type { ProjectConfigurationReader } from "./substrate-configuration";
import { substrateIsolatedGrantIn, substrateIsolatedPrincipalIn } from "./substrate-isolated-grant";
import {
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
} from "./substrate-verification-grant";

export { withRuntimeSingleflight, withTryRuntimeSingleflight };

export const substrateBootstrapContinuationBlocked =
  "Initial startup has an unsettled outcome with Source retained in its original Actor. Reconcile the startup outcome before continuing; no Feature or lifecycle hook was repeated.";

type RuntimeAttemptActorColumns = {
  actorUid: AnyPgColumn;
  meta: AnyPgColumn;
  deleteIntendedAt: AnyPgColumn;
  deletedAt: AnyPgColumn;
};

type RuntimeAttemptGenerationColumns = {
  workspaceId: AnyPgColumn;
  generation: AnyPgColumn;
};

const attemptAlias = alias(runtimeAttempt, "a");
const namedAttemptAlias = alias(runtimeAttempt, "attempt");

/** True when a runtime_attempt owns a live, non-rejected, undeleted native Actor. */
export function liveNativeActorWhere(table: RuntimeAttemptActorColumns = runtimeAttempt): SQL {
  return expression`(${table.actorUid} IS NOT NULL AND (${table.meta}->>'createAttemptedAt') IS NOT NULL AND NOT COALESCE((${table.meta}->>'createRejected')::boolean, false) AND ${table.deleteIntendedAt} IS NULL AND ${table.deletedAt} IS NULL)`;
}

/** True when no newer generation exists for the same workspace. */
export function latestWorkspaceAttemptWhere(
  table: RuntimeAttemptGenerationColumns = runtimeAttempt,
  workspace: AnyPgColumn | SQL | string = table.workspaceId,
): SQL {
  return expression`NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=${workspace} AND newer.generation>${table.generation})`;
}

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
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(developmentWorkspace.id, workspaceID),
        eq(developmentWorkspace.kind, "personal"),
        isNull(runtimeAttempt.changeId),
        isNull(developmentWorkspace.changeId),
        isNotNull(runtimeAttempt.actorUid),
        isNull(runtimeAttempt.readyAt),
        inArray(runtimeAttempt.state, ["starting", "failed", "pausing", "paused"]),
        isNull(runtimeAttempt.stopIntendedAt),
        notExists(
          db
            .select({ attemptID: agentTurn.codingRuntimeAttemptId })
            .from(agentTurn)
            .where(eq(agentTurn.codingRuntimeAttemptId, runtimeAttempt.id)),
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
  const [pause] = await drizzleTransaction(sql).execute<{ userID: string; projectID: string }>(
    expression`
      SELECT original.created_by AS "userID",a.project_id AS "projectID"
      FROM kabiro.runtime_attempt a
      JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
        AND w.kind='ticket' AND w.change_id=a.change_id
      JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
        AND c.project_id=a.project_id AND c.state IN ('starting','active','failed')
        AND c.cancel_requested_at IS NULL
        AND c.session_runtime_attempt_id=a.id
        AND NOT c.session_stop_pending AND c.session_state IN ('failed','waiting','committed','stopped')
      JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id AND ticket.id=w.ticket_id
        AND ticket.trashed_at IS NULL
        AND ticket.requirement_approval_id=c.requirement_approval_id
      JOIN kabiro.agent_turn original ON original.id=c.session_active_turn_id AND original.change_id=c.id
        AND original.project_id=a.project_id AND original.ticket_id=ticket.id
        AND original.created_by=a.created_by AND original.authority->>'mode'='build'
        AND original.authority->>'requirementRevisionId'=ticket.approved_requirement_revision_id::text
        AND original.state IN ('failed','completed','stopped')
        AND original.coding_prompt_id IS NOT NULL
        AND original.coding_runtime_attempt_id=a.id AND original.coding_session_id=c.opencode_session_id
      CROSS JOIN LATERAL (
        SELECT
          a.meta->'actorRpcs'->('suspend:'||COALESCE(a.meta#>>'{checkpoint,uuid}','initial')) AS pause,
          a.meta->'actorRpcs'->('resume:'||COALESCE(a.meta#>>'{checkpoint,uuid}','initial')) AS resumed
      ) rpc
      WHERE a.id=${attemptID} AND a.state='pausing'
        AND rpc.pause IS NOT NULL AND rpc.resumed IS NOT NULL
        AND rpc.pause->>'action'='suspend'
        AND (rpc.pause->>'actorUid')::uuid=a.actor_uid
        AND (rpc.pause->>'attemptedAt') IS NULL
        AND rpc.pause->>'originKey'=COALESCE(a.meta#>>'{checkpoint,uuid}','initial')
        AND NULLIF(rpc.pause->'originCheckpoint','null'::jsonb) IS NOT DISTINCT FROM NULLIF(a.meta->'checkpoint','null'::jsonb)
        AND rpc.pause->>'nativeVersion'=a.observation#>>'{metadata,version}'
        AND rpc.resumed->>'action'='resume'
        AND rpc.resumed->>'originKey'=rpc.pause->>'originKey'
        AND (rpc.resumed->>'actorUid')::uuid=a.actor_uid
        AND (rpc.resumed->>'attemptedAt') IS NOT NULL AND rpc.resumed->'outcome'->>'state'='ACTOR_STATE_RUNNING'
        AND a.stop_intended_at IS NULL
        AND ${liveNativeActorWhere(attemptAlias)}
        AND a.observation#>>'{status,state}'='ACTOR_STATE_RUNNING'
        AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`w.id`)}
        AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=c.id
          AND active.state IN ('pending','dispatching','running','uncertain'))`,
  );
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
  const [principal] = await drizzleTransaction(sql).execute<{ userID: string | null }>(expression`
    SELECT COALESCE(
      CASE WHEN w.kind='personal' THEN w.owner_user_id END,
      (SELECT turn.created_by FROM kabiro.agent_turn turn
        WHERE turn.change_id=c.id AND turn.state IN ('pending','dispatching','running')
        ORDER BY turn.created_at DESC LIMIT 1),
      a.created_by,
      c.created_by
    ) AS "userID"
    FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w
      ON w.id=a.workspace_id AND w.project_id=a.project_id
        AND w.change_id IS NOT DISTINCT FROM a.change_id
    LEFT JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
    WHERE a.id=${attemptID} AND a.stop_intended_at IS NULL
       AND (a.state IN ('starting','ready') OR (${retainedSourceParent} AND a.state IN ('failed','pausing')
         AND w.kind='personal'
         AND a.actor_uid IS NOT NULL
         AND ((a.ready_at IS NULL AND a.failure IS NOT NULL)
           OR (a.state='pausing' AND a.ready_at IS NOT NULL))))
      AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`w.id`)}`);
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
  const [source] = await drizzleTransaction(sql).execute<{ projectID: string }>(expression`
    SELECT a.project_id AS "projectID"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
      AND w.change_id IS NOT DISTINCT FROM a.change_id AND w.kind IN ('personal','ticket')
    JOIN kabiro.substrate_provision provision ON provision.owner_id=w.id
      AND provision.kind='workspace' AND provision.generation=a.generation
    WHERE w.id=${workspaceID} AND a.id=${attemptID}
      AND ${liveNativeActorWhere(attemptAlias)}
      AND a.meta#>>'{checkpoint,actorUID}'=a.actor_uid::text
      AND a.meta#>>'{checkpoint,durableSnapshot,state}'='SNAPSHOT_STORAGE_STATE_COMPLETED'
      AND a.state IN ('paused','resuming','starting','ready')
      AND a.ready_at IS NOT NULL AND a.stop_intended_at IS NULL
      AND (w.kind='personal' OR EXISTS(
        SELECT 1 FROM kabiro.change c JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id
        WHERE c.id=w.change_id AND c.runtime_attempt_id=a.id AND c.project_id=a.project_id
          AND ticket.id=w.ticket_id AND ticket.trashed_at IS NULL
          AND (c.cancel_requested_at IS NULL OR c.state='delivered')))
      AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`w.id`)}
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=a.change_id
        AND active.state IN ('pending','dispatching','running','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change session
        WHERE session.session_runtime_attempt_id=a.id
          AND (session.session_stop_pending OR session.session_state IN ('starting','working')))`);
  return source ?? null;
}

// Runtime access is not permission to dispatch a prompt. Fresh Ticket execution
// additionally uses the existing commissioned turn's authority and live lease.
// Read-only source access (sourceOnly = true) allows any Developer with project
// access to start a brand-new or stopped Ticket Workspace without starting inference.
export async function substrateWorkspaceGrantIn(
  database: ReturnType<typeof createDatabase>,
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
  newExecution = false,
  sourceOnly = false,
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
  const locked = await lockChangeIn(sql, workspace.changeID);
  if (!locked.available) throw new CommandError("conflict", "Ticket execution is no longer active");
  if (newExecution) {
    const [pendingStop] = await db
      .select({ changeID: change.id })
      .from(change)
      .where(and(eq(change.id, workspace.changeID), eq(change.sessionStopPending, true)));
    if (pendingStop)
      throw new CommandError(
        "conflict",
        "Confirm the recorded Agent Stop before restarting Ticket compute",
      );
  }
  if (sourceOnly) {
    await workspaceAuthorityIn(sql, workspaceID, userID, true);
    return workspace;
  }
  const [activeTurn] = await sql<{ id: string; createdBy: string; ownerToken: string | null }[]>`
    SELECT t.id,t.created_by AS "createdBy",t.owner_token AS "ownerToken"
    FROM kabiro.agent_turn t
    WHERE t.change_id=${workspace.changeID}
      AND t.state IN ('pending','dispatching','running')
    ORDER BY t.created_at DESC
    LIMIT 1`;
  if (activeTurn) {
    await projectAuthorityIn(sql, userID, workspace.projectID);
    if (
      activeTurn.createdBy !== userID ||
      (newExecution &&
        (!activeTurn.ownerToken ||
          !(await createAgentTurnStore(database).validateExecutionIn(
            sql,
            activeTurn.id,
            activeTurn.ownerToken,
          ))))
    )
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
    return workspace;
  }
  const [integration] = await db.execute<{ id: string }>(expression`
    SELECT c.id FROM kabiro.change c
    JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id AND ticket.trashed_at IS NULL
      AND ticket.requirement_approval_id=c.requirement_approval_id
    JOIN kabiro.runtime_attempt attempt ON attempt.id=c.runtime_attempt_id
    JOIN kabiro.project project ON project.id=c.project_id
      AND project.delivery_queue_change_id=c.id
    WHERE c.id=${workspace.changeID} AND c.project_id=${workspace.projectID}
      AND c.state='active' AND c.cancel_requested_at IS NULL
      AND c.created_by=${userID} AND c.head_sha IS NOT NULL
      AND attempt.workspace_id=${workspaceID}
      AND attempt.stop_intended_at IS NULL
      AND attempt.state IN ('starting','ready','paused','resuming')
      AND ${liveNativeActorWhere(namedAttemptAlias)}
      AND c.session_runtime_attempt_id=attempt.id AND c.session_state='committed' AND NOT c.session_stop_pending
      AND ticket.approved_requirement_revision_id=(SELECT id FROM kabiro.requirement_revision
        WHERE ticket_id=ticket.id ORDER BY ordinal DESC LIMIT 1)
      AND ${latestWorkspaceAttemptWhere(namedAttemptAlias, workspaceID)}`);
  if (integration) {
    await projectAuthorityIn(sql, userID, workspace.projectID);
    return workspace;
  }
  await workspaceWriteAuthorityIn(sql, workspaceID, userID);
  return workspace;
}

// Call after the Workspace grant has locked its Change. The retained Source
// basis never changes, but a new Ticket execution starts at its latest submission.
export async function substrateWorkspaceRevisionIn(sql: DatabaseTransaction, workspaceID: string) {
  const db = drizzleTransaction(sql);
  const [workspace] = await db
    .select({
      revision: expression<string>`COALESCE(${change.headSha},${change.baseSha},${developmentWorkspace.sourceRevision})`,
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
  const [scope] = await drizzleTransaction(sql).execute<{
    workspaceID: string;
    repository: string;
    sourceOnlyStart: boolean;
    createdBy: string;
  }>(expression`
    SELECT w.id AS "workspaceID",project.repository_url AS repository,
      COALESCE((a.meta->>'sourceOnlyStart')::boolean, false) AS "sourceOnlyStart",
      a.created_by AS "createdBy"
    FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w
      ON w.id=a.workspace_id AND w.kind IN ('personal','ticket')
        AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id
    JOIN kabiro.project project ON project.id=a.project_id
    JOIN kabiro.substrate_provision provision ON provision.owner_id=w.id AND provision.kind='workspace' AND provision.generation=a.generation
    WHERE a.id=${attemptID} AND a.state='starting' AND a.ready_at IS NULL AND a.stop_intended_at IS NULL
      AND provision.intent->>'repositoryURL'=project.repository_url
      AND provision.intent->>'revision'=a.revision AND provision.intent->>'branch'=w.source_branch
      AND ${liveNativeActorWhere(attemptAlias)}
      AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`w.id`)}`);
  if (!scope) throw new CommandError("forbidden", "Current native Workspace Source grant required");
  if (scope.sourceOnlyStart) {
    await substrateWorkspaceGrantIn(database, sql, scope.workspaceID, scope.createdBy, true, true);
    return scope.repository;
  }
  const principal = await substrateRuntimePrincipalIn(sql, attemptID);
  await substrateWorkspaceGrantIn(database, sql, scope.workspaceID, principal, true);
  return scope.repository;
}

type ProjectEntry = {
  projectTemplate: unknown;
  actorUID: string;
  workspaceID: string | null;
};

// Resolve only the admitted native owner's immutable bytes. Provisioning is not
// product authority: isolated owners must still pass their existing exact-job
// grants. Workspace writer/Source grants remain with the caller, which has its
// database owner and must distinguish a pending Source lease from revocation.
export async function nativeProjectEntryIn(
  sql: DatabaseTransaction,
  attemptID: string,
): Promise<ProjectEntry> {
  const denied = () =>
    new CommandError("forbidden", "Current native Project entry grant is unavailable");
  const db = drizzleTransaction(sql);
  const attempt = alias(runtimeAttempt, "attempt");
  const [binding] = await db
    .select({
      projectID: attempt.projectId,
      generation: expression<number>`${attempt.generation}::float8`,
      actorUID: expression<string>`${attempt.actorUid}`,
      workspaceID: attempt.workspaceId,
      isolatedKind: attempt.isolatedKind,
      verificationID: attempt.verificationId,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.id, attemptID),
        inArray(attempt.state, ["starting", "ready"]),
        isNull(attempt.stopIntendedAt),
        liveNativeActorWhere(attempt),
        latestWorkspaceAttemptWhere(attempt),
      ),
    );
  if (!binding) throw denied();
  const result = (projectTemplate: unknown): ProjectEntry => ({
    projectTemplate,
    actorUID: binding.actorUID,
    workspaceID: binding.workspaceID,
  });
  if (binding.workspaceID) {
    const [provision] = await db
      .select({
        projectTemplate: expression<unknown>`${substrateProvision.intent}->'projectTemplate'`,
      })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, binding.workspaceID),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, binding.generation),
        ),
      );
    if (!provision) throw denied();
    return result(provision.projectTemplate);
  }
  if (binding.isolatedKind === "verification" && binding.verificationID) {
    const provisionRow = alias(substrateProvision, "provision");
    const newerProvision = alias(substrateProvision, "newer");
    const [provision] = await db
      .select({
        projectTemplate: expression<unknown>`${provisionRow.intent}->'projectTemplate'`,
      })
      .from(provisionRow)
      .where(
        and(
          eq(provisionRow.kind, "verification"),
          eq(provisionRow.runtimeAttemptId, attemptID),
          eq(provisionRow.ownerId, binding.verificationID),
          eq(provisionRow.generation, binding.generation),
          notExists(
            db
              .select({ id: newerProvision.runtimeAttemptId })
              .from(newerProvision)
              .where(
                and(
                  eq(newerProvision.ownerId, provisionRow.ownerId),
                  eq(newerProvision.kind, "verification"),
                  gt(newerProvision.generation, provisionRow.generation),
                ),
              ),
          ),
        ),
      );
    if (!provision) throw denied();
    const principal = await substrateVerificationPrincipalIn(sql, attemptID);
    await substrateVerificationGrantIn(
      sql,
      binding.projectID,
      binding.verificationID,
      attemptID,
      principal,
    );
    return result(provision.projectTemplate);
  }
  if (binding.isolatedKind === "staging" || binding.isolatedKind === "publication") {
    const provisionRow = alias(substrateProvision, "provision");
    const newerProvision = alias(substrateProvision, "newer");
    const [provision] = await db
      .select({
        projectTemplate: expression<unknown>`${provisionRow.intent}->'projectTemplate'`,
        isolatedID: provisionRow.ownerId,
        promotionID: expression<string | null>`${provisionRow.intent}->>'promotionID'`,
      })
      .from(provisionRow)
      .where(
        and(
          eq(provisionRow.runtimeAttemptId, attemptID),
          eq(provisionRow.projectId, binding.projectID),
          eq(provisionRow.kind, binding.isolatedKind),
          eq(provisionRow.generation, binding.generation),
          notExists(
            db
              .select({ id: newerProvision.runtimeAttemptId })
              .from(newerProvision)
              .where(
                and(
                  eq(newerProvision.ownerId, provisionRow.ownerId),
                  eq(newerProvision.kind, provisionRow.kind),
                  gt(newerProvision.generation, provisionRow.generation),
                ),
              ),
          ),
        ),
      );
    if (!provision) throw denied();
    const principal = await substrateIsolatedPrincipalIn(sql, attemptID);
    await substrateIsolatedGrantIn(
      sql,
      binding.projectID,
      {
        isolatedKind: binding.isolatedKind,
        isolatedID: provision.isolatedID,
        promotionID: provision.promotionID,
      },
      attemptID,
      principal,
    );
    return result(provision.projectTemplate);
  }
  throw denied();
}

export async function resolveWorkspaceTarget(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  userID: string,
  changeID: string | undefined,
  selectedWorkspaceID: string | undefined,
): Promise<string> {
  if (!selectedWorkspaceID)
    return changeID
      ? ticketWorkspaceIdentity(changeID).workspaceID
      : personalWorkspaceIdentity(projectID, userID).workspaceID;
  if (changeID)
    throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Change");
  const selected = await database.client.begin((sql) =>
    workspaceWriteAuthorityIn(sql, selectedWorkspaceID, userID),
  );
  if (
    selected.kind !== "personal" ||
    selected.projectID !== projectID ||
    !selected.ownerID ||
    selectedWorkspaceID !== personalWorkspaceIdentity(projectID, selected.ownerID).workspaceID
  )
    throw new CommandError("not-found", "Personal Workspace not found");
  return selectedWorkspaceID;
}

async function loadCrashedBootstrapProvision<
  Provision extends { atespace: unknown; policy: unknown; template: unknown },
>(options: {
  sql: ReturnType<typeof createDatabase>["client"];
  deployment: string;
  workspaceID: string;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: ReturnType<typeof createDatabase>["client"],
  ): Promise<Provision>;
}): Promise<Provision | undefined> {
  if (options.deployment !== "fresh-workspaces") return undefined;
  const db = drizzleTransaction(options.sql);
  const [latest] = await db
    .select({ generation: substrateProvision.generation })
    .from(substrateProvision)
    .where(
      and(
        eq(substrateProvision.ownerId, options.workspaceID),
        eq(substrateProvision.kind, "workspace"),
      ),
    )
    .orderBy(desc(substrateProvision.generation))
    .limit(1);
  if (!latest) return undefined;
  const attemptID = runtimeIdentity(options.workspaceID, latest.generation).attemptID;
  const [crashed] = await db
    .select({ id: runtimeAttempt.id })
    .from(runtimeAttempt)
    .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.workspaceId, options.workspaceID),
        eq(runtimeAttempt.generation, latest.generation),
        inArray(runtimeAttempt.state, ["starting", "failed"]),
        isNotNull(runtimeAttempt.actorUid),
        isNull(runtimeAttempt.stopIntendedAt),
        isNull(runtimeAttempt.deletedAt),
        expression`${runtimeAttempt.observation}#>>'{status,state}' = 'ACTOR_STATE_CRASHED'`,
        // Retire crashed initial bootstraps (any workspace) AND crashed Personal Workspaces
        // (e.g. post-restore OOM kill) so the next generation can step up RAM cleanly;
        // never silently retire a Ticket Workspace that already reached ready/checkpoint.
        expression`(
          (${runtimeAttempt.readyAt} IS NULL AND NULLIF(${runtimeAttempt.meta}->'checkpoint', 'null'::jsonb) IS NULL)
          OR (${developmentWorkspace.kind} = 'personal' AND ${developmentWorkspace.changeId} IS NULL AND ${runtimeAttempt.state} = 'failed')
        )`,
      ),
    );
  if (!crashed) return undefined;
  const prior = await options.loadSaved(options.workspaceID, latest.generation, options.sql);
  if (!prior.atespace || !prior.policy || !prior.template) return undefined;
  return prior;
}

export async function retireCrashedBootstrapAttempt<
  Provision extends { atespace: unknown; policy: unknown; template: unknown },
>(options: {
  database: ReturnType<typeof createDatabase>;
  deployment: string;
  workspaceID: string;
  userID: string;
  sourceOnly: boolean;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: ReturnType<typeof createDatabase>["client"],
  ): Promise<Provision>;
  stopProvision(
    workspaceID: string,
    provision: Provision,
    sql: ReturnType<typeof createDatabase>["client"],
  ): Promise<unknown>;
}): Promise<boolean> {
  if (options.sourceOnly || options.deployment !== "fresh-workspaces") return false;
  return withRuntimeSingleflight(`runtime:${options.workspaceID}`, async () => {
    const sql = options.database.client;
    const crashed = await loadCrashedBootstrapProvision({
      sql,
      deployment: options.deployment,
      workspaceID: options.workspaceID,
      loadSaved: options.loadSaved,
    });
    if (!crashed) return false;
    await sql.begin((tx) =>
      substrateWorkspaceGrantIn(
        options.database,
        tx,
        options.workspaceID,
        options.userID,
        true,
        false,
      ),
    );
    await options.stopProvision(options.workspaceID, crashed, sql);
    return true;
  });
}

export async function advanceUnstartedPersonalWorkspaceRevision(input: {
  sql: ReturnType<typeof createDatabase>["client"];
  workspace: { owner: string | null; changeID: string | null; branch: string } | undefined;
  hasPriorProvision: boolean;
  workspaceID: string;
  repository: string;
  branch: string;
  revision: string;
  actorTemplatePath: string;
  readConfiguration: ProjectConfigurationReader | undefined;
}): Promise<{
  revision: string;
  startup?: Awaited<ReturnType<ProjectConfigurationReader>> | undefined;
}> {
  if (
    !input.workspace ||
    input.workspace.changeID ||
    input.hasPriorProvision ||
    !input.readConfiguration
  )
    return { revision: input.revision };
  const currentConfig = await input.readConfiguration(
    input.repository,
    input.revision,
    input.actorTemplatePath,
  );
  if (currentConfig.actorTemplate) {
    return { revision: input.revision, startup: currentConfig };
  }
  const latestRevision = await resolveRepositoryRevision(input.repository, input.branch).catch(
    () => null,
  );
  if (!latestRevision || latestRevision === input.revision) {
    return { revision: input.revision, startup: currentConfig };
  }
  const latestConfig = await input
    .readConfiguration(input.repository, latestRevision, input.actorTemplatePath)
    .catch(() => null);
  if (!latestConfig?.actorTemplate) {
    return { revision: input.revision, startup: currentConfig };
  }
  const updated = await input.sql.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    const [existingAttempt] = await db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.workspaceId, input.workspaceID))
      .limit(1);
    if (existingAttempt) return [];
    return db
      .update(developmentWorkspace)
      .set({ sourceRevision: latestRevision, updatedAt: expression`now()` })
      .where(
        and(
          eq(developmentWorkspace.id, input.workspaceID),
          eq(developmentWorkspace.kind, "personal"),
          isNull(developmentWorkspace.changeId),
          eq(developmentWorkspace.sourceRevision, input.revision),
        ),
      )
      .returning({ id: developmentWorkspace.id });
  });
  return updated.length === 1
    ? { revision: latestRevision, startup: latestConfig }
    : { revision: input.revision, startup: currentConfig };
}
