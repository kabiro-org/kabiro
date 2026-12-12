import {
  and,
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
import { agentTurn, change, developmentWorkspace, runtimeAttempt } from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import { createAgentTurnStore } from "../../agents/agent/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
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

export { withRuntimeSingleflight, withTryRuntimeSingleflight };

export const substrateBootstrapContinuationBlocked =
  "Initial startup has an unsettled outcome with Source retained in its original Actor. Reconcile the startup outcome before continuing; no Feature or lifecycle hook was repeated.";

type Database = ReturnType<typeof createDatabase>;
type GrantSQL = Database["client"] | DatabaseTransaction;
type ActorColumns = {
  actorUid: AnyPgColumn;
  meta: AnyPgColumn;
  state: AnyPgColumn;
  deletedAt: AnyPgColumn;
};
type GenerationColumns = { workspaceId: AnyPgColumn; generation: AnyPgColumn };

export type SubstrateIsolatedOwner = {
  isolatedKind: "staging" | "publication";
  isolatedID: string;
  promotionID: string | null;
};

type SubstrateIsolatedScope = {
  revision: string;
  repository: string;
  actorTemplatePath: string;
  runnerUUID: string | null;
  runnerToken: string | null;
  jobHandle: string | null;
  version: string | null;
};

const attemptAlias = alias(runtimeAttempt, "a");
const namedAttemptAlias = alias(runtimeAttempt, "attempt");

export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`, 1).attemptID;

/** True when a runtime_attempt owns a live, non-rejected, undeleted native Actor. */
export function liveNativeActorWhere(table: ActorColumns = runtimeAttempt): SQL {
  return expression`(${table.actorUid} IS NOT NULL AND (${table.meta}->>'createAttemptedAt') IS NOT NULL AND NOT COALESCE((${table.meta}->>'createRejected')::boolean, false) AND ${table.state} NOT IN ('stopping', 'stopped') AND ${table.deletedAt} IS NULL)`;
}

/** True when no newer generation exists for the same workspace. */
export function latestWorkspaceAttemptWhere(
  table: GenerationColumns = runtimeAttempt,
  workspace: AnyPgColumn | SQL | string = table.workspaceId,
): SQL {
  return expression`NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=${workspace} AND newer.generation>${table.generation} AND newer.state <> 'provisioning')`;
}

export async function ensureLatestIsolatedAttemptIn(
  sql: DatabaseTransaction,
  attempt: {
    kind: "verification" | "staging" | "publication";
    ownerID: string;
    generation: number;
  },
  errorMessage: string,
) {
  const newer = alias(runtimeAttempt, "newer");
  const [hasNewer] = await drizzleTransaction(sql)
    .select({ id: newer.id })
    .from(newer)
    .where(
      and(
        attempt.kind === "verification"
          ? eq(newer.verificationId, attempt.ownerID)
          : eq(newer.isolatedOwnerId, attempt.ownerID),
        eq(newer.isolatedKind, attempt.kind),
        gt(newer.generation, attempt.generation),
      ),
    )
    .limit(1);
  if (hasNewer) throw new CommandError("forbidden", errorMessage);
}

export async function hasUnsettledBootstrapIn(
  sql: GrantSQL,
  deployment: string,
  workspaceID: string | undefined,
  attemptID: string,
  pausedOnly = false,
) {
  if (deployment !== "fresh-workspaces" || !workspaceID) return false;
  const db = drizzleTransaction(sql);
  const queryAttempt = (extra: SQL[]) =>
    db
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
          ...extra,
        ),
      );
  const [retained] = await queryAttempt([
    isNotNull(runtimeAttempt.actorUid),
    inArray(runtimeAttempt.state, ["starting", "failed", "pausing", "paused"]),
    notExists(
      db
        .select({ attemptID: agentTurn.codingRuntimeAttemptId })
        .from(agentTurn)
        .where(eq(agentTurn.codingRuntimeAttemptId, runtimeAttempt.id)),
    ),
  ]);
  if (retained && (!pausedOnly || ["failed", "pausing", "paused"].includes(retained.state)))
    return true;
  const [unsettled] = await queryAttempt([
    isNotNull(runtimeAttempt.failure),
    inArray(runtimeAttempt.state, ["failed", "pausing", "paused"]),
  ]);
  return Boolean(unsettled);
}

export async function substrateTicketSourcePauseIn(sql: DatabaseTransaction, attemptID: string) {
  const [pause] = await drizzleTransaction(sql).execute<{ userID: string; projectID: string }>(
    expression`
      SELECT original.created_by AS "userID",a.project_id AS "projectID"
      FROM kabiro.runtime_attempt a
      JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
        AND w.kind='ticket' AND w.change_id=a.change_id
      JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
        AND c.project_id=a.project_id AND c.state IN ('starting','active','failed')
        AND c.cancel_requested_at IS NULL AND c.session_runtime_attempt_id=a.id
        AND NOT c.session_stop_pending AND c.session_state IN ('failed','waiting','committed','stopped')
      JOIN kabiro.ticket ticket ON ticket.id=c.ticket_id AND ticket.id=w.ticket_id
        AND ticket.trashed_at IS NULL AND ticket.approved_requirement_revision_id=c.approved_requirement_revision_id
      JOIN kabiro.agent_turn original ON original.id=c.session_active_turn_id AND original.change_id=c.id
        AND original.project_id=a.project_id AND original.ticket_id=ticket.id
        AND original.created_by=a.created_by AND original.authority->>'mode'='build'
        AND original.authority->>'requirementRevisionId'=ticket.approved_requirement_revision_id::text
        AND original.state IN ('failed','completed','stopped') AND original.coding_prompt_id IS NOT NULL
        AND original.coding_runtime_attempt_id=a.id AND original.coding_session_id=c.opencode_session_id
      WHERE a.id=${attemptID} AND a.state='pausing' AND ${liveNativeActorWhere(attemptAlias)}
        AND a.observation->>'state'='ACTOR_STATE_RUNNING'
        AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`w.id`)}
        AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=c.id
          AND active.state IN ('pending','dispatching','running','uncertain'))`,
  );
  if (pause) await projectAuthorityIn(sql, pause.userID, pause.projectID);
  return pause ?? null;
}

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
      a.created_by, c.created_by
    ) AS "userID"
    FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w
      ON w.id=a.workspace_id AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id
    LEFT JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
    WHERE a.id=${attemptID}
      AND (a.state IN ('starting','ready') OR (${retainedSourceParent} AND a.state IN ('failed','pausing')
        AND w.kind='personal' AND a.actor_uid IS NOT NULL
        AND ((a.ready_at IS NULL AND a.failure IS NOT NULL) OR (a.state='pausing' AND a.ready_at IS NOT NULL))))
      AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`w.id`)}`);
  if (!principal?.userID)
    throw new CommandError("forbidden", "Current native execution principal is unavailable");
  return principal.userID;
}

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
    WHERE w.id=${workspaceID} AND a.id=${attemptID} AND a.provision_intent IS NOT NULL
      AND ${liveNativeActorWhere(attemptAlias)}
      AND a.meta#>>'{checkpoint,actorUID}'=a.actor_uid::text
      AND a.meta#>>'{checkpoint,durableSnapshot,state}'='SNAPSHOT_STORAGE_STATE_COMPLETED'
      AND a.state IN ('paused','resuming','starting','ready') AND a.ready_at IS NOT NULL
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

export async function substrateWorkspaceGrantIn(
  database: Database,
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
    WHERE t.change_id=${workspace.changeID} AND t.state IN ('pending','dispatching','running')
    ORDER BY t.created_at DESC LIMIT 1`;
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
      AND ticket.approved_requirement_revision_id=c.approved_requirement_revision_id
    JOIN kabiro.runtime_attempt attempt ON attempt.id=c.runtime_attempt_id
    JOIN kabiro.project project ON project.id=c.project_id AND project.delivery_queue_change_id=c.id
    WHERE c.id=${workspace.changeID} AND c.project_id=${workspace.projectID}
      AND c.state='active' AND c.cancel_requested_at IS NULL AND c.created_by=${userID}
      AND c.head_sha IS NOT NULL AND attempt.workspace_id=${workspaceID}
      AND attempt.state IN ('starting','ready','paused','resuming') AND ${liveNativeActorWhere(namedAttemptAlias)}
      AND c.session_runtime_attempt_id=attempt.id AND c.session_state='committed' AND NOT c.session_stop_pending
      AND ticket.approved_requirement_revision_id=(SELECT id FROM kabiro.ticket_revision
        WHERE ticket_id=ticket.id AND kind='requirement' ORDER BY ordinal DESC LIMIT 1)
      AND ${latestWorkspaceAttemptWhere(namedAttemptAlias, workspaceID)}`);
  if (integration) {
    await projectAuthorityIn(sql, userID, workspace.projectID);
    return workspace;
  }
  await workspaceWriteAuthorityIn(sql, workspaceID, userID);
  return workspace;
}

export async function substrateWorkspaceRevisionIn(sql: DatabaseTransaction, workspaceID: string) {
  const [workspace] = await drizzleTransaction(sql)
    .select({
      revision: expression<string>`COALESCE(${change.headSha},${change.baseSha},${developmentWorkspace.sourceRevision})`,
    })
    .from(developmentWorkspace)
    .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace) throw new CommandError("not-found", "Native Workspace not found");
  return workspace.revision;
}

async function selectIsolatedPrincipalIn(
  sql: DatabaseTransaction,
  attemptID: string,
  kinds: readonly ("verification" | "staging" | "publication")[],
  errorMessage: string,
) {
  const [attempt] = await drizzleTransaction(sql)
    .select({ userID: runtimeAttempt.createdBy })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        inArray(runtimeAttempt.isolatedKind, [...kinds]),
        isNull(runtimeAttempt.workspaceId),
        ...(kinds.includes("verification") ? [] : [isNull(runtimeAttempt.changeId)]),
        inArray(runtimeAttempt.state, ["starting", "ready"]),
      ),
    );
  if (!attempt) throw new CommandError("forbidden", errorMessage);
  return attempt.userID;
}

export const substrateIsolatedPrincipalIn = (sql: DatabaseTransaction, attemptID: string) =>
  selectIsolatedPrincipalIn(
    sql,
    attemptID,
    ["staging", "publication"],
    "Current native isolated execution principal is unavailable",
  );

export const substrateVerificationPrincipalIn = (sql: DatabaseTransaction, attemptID: string) =>
  selectIsolatedPrincipalIn(
    sql,
    attemptID,
    ["verification"],
    "Current native Verification principal is unavailable",
  );

export async function substrateIsolatedAuthorityIn(
  sql: DatabaseTransaction,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  userID: string,
  attemptID: string,
): Promise<SubstrateIsolatedScope> {
  if (owner.isolatedKind === "publication") {
    if (owner.promotionID) throw new CommandError("conflict", "Publication owner is invalid");
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
    const [scope] = await sql<SubstrateIsolatedScope[]>`
      SELECT release.commit_sha AS revision,project.repository_url AS repository,
        project.actor_template_path AS "actorTemplatePath",release.attempt->>'runnerUuid' AS "runnerUUID",
        release.attempt->>'runnerToken' AS "runnerToken",release.attempt->>'jobHandle' AS "jobHandle",release.version
      FROM kabiro.project_release release
      JOIN kabiro.project project ON project.id=release.project_id
      WHERE release.attempt IS NOT NULL
        AND release.attempt->>'id'=${owner.isolatedID} AND release.project_id=${projectID}
        AND release.created_by=${userID} AND release.state='running' AND release.attempt->>'state'='running'
        AND (release.attempt->>'dispatchIntendedAt') IS NOT NULL AND (release.attempt->>'runId') IS NOT NULL
        AND (release.attempt->>'runnerUuid') IS NOT NULL AND (release.attempt->>'runnerToken') IS NOT NULL
        AND (release.attempt->>'jobHandle') IS NOT NULL
        AND ((release.attempt->>'runtimeAttemptId') IS NULL OR release.attempt->>'runtimeAttemptId'=${attemptID})
      FOR NO KEY UPDATE OF release`;
    if (!scope)
      throw new CommandError("conflict", "Current exact native publication job is required");
    return scope;
  }
  await projectAuthorityIn(sql, userID, projectID);
  if (owner.promotionID) {
    const exactOwner = owner.isolatedID === owner.promotionID;
    const [scope] = await sql<SubstrateIsolatedScope[]>`
      SELECT promotion->>'commitSha' AS revision,project.repository_url AS repository,
        project.actor_template_path AS "actorTemplatePath",NULL::text AS "runnerUUID",
        NULL::text AS "runnerToken",NULL::text AS "jobHandle",NULL::text AS version
      FROM kabiro.change change
      JOIN LATERAL jsonb_array_elements(change.staging_promotions) AS promotion ON promotion->>'id'=${owner.promotionID}
      JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id JOIN kabiro.project project ON project.id=change.project_id
      JOIN LATERAL jsonb_array_elements(change.delivery_approvals) AS approval
        ON approval->>'id'=change.meta->'merge'->>'approvalId' AND approval->>'commitSha'=change.meta->'merge'->>'commitSha'
      JOIN kabiro.verification verification ON verification.id::text=approval->>'verificationId'
        AND verification.change_id=change.id AND verification.commit_sha=change.meta->'merge'->>'commitSha' AND verification.state='succeeded'
      JOIN kabiro.candidate_review review ON review.id::text=approval->>'candidateReviewId' AND review.verification_id=verification.id
        AND review.change_id=change.id AND review.commit_sha=change.meta->'merge'->>'commitSha' AND review.state='passed'
      WHERE change.project_id=${projectID} AND change.meta->'merge'->>'commitSha'=promotion->>'commitSha'
        AND change.meta->'merge'->>'state'='succeeded' AND change.meta->'merge'->>'mergeSha'=change.meta->'merge'->>'commitSha'
        AND ticket.trashed_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(change.staging_promotions) AS newer WHERE (newer->>'ordinal')::integer>(promotion->>'ordinal')::integer)
        AND ((promotion->>'state' IN ('pending','starting') AND change.state='delivering' AND change.cancel_requested_at IS NULL)
          OR (promotion->>'state'='succeeded' AND change.state='delivered'
            AND (project.staging_preview->>'runtimeAttemptId')=${attemptID} AND project.staging_preview->>'revision'=promotion->>'commitSha'))
        AND ((${exactOwner} AND (promotion->>'replacementRuntimeAttemptId') IS NULL)
          OR promotion->>'replacementRuntimeAttemptId'=${attemptID})
      FOR UPDATE OF change,ticket`;
    if (!scope)
      throw new CommandError(
        "conflict",
        "Current approved exact-commit native promotion is required",
      );
    return scope;
  }
  if (owner.isolatedID !== substrateStagingOwner(projectID))
    throw new CommandError("conflict", "Initial Staging execution identity is invalid");
  const [scope] = await sql<SubstrateIsolatedScope[]>`
    SELECT project.staging_preview->>'revision' AS revision,project.repository_url AS repository,project.actor_template_path AS "actorTemplatePath",
      NULL::text AS "runnerUUID",NULL::text AS "runnerToken",NULL::text AS "jobHandle",NULL::text AS version
    FROM kabiro.project project
    WHERE project.id=${projectID} AND project.staging_preview IS NOT NULL
      AND ((project.staging_preview->>'runtimeAttemptId') IS NULL
        OR (project.staging_preview->>'runtimeAttemptId')=${attemptID}
        OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt predecessor
          WHERE predecessor.id=(project.staging_preview->>'runtimeAttemptId')::uuid
            AND predecessor.state='stopped' AND predecessor.deleted_at IS NOT NULL))
    FOR UPDATE OF project`;
  if (!scope)
    throw new CommandError("conflict", "Current native Staging Preview intent is required");
  return scope;
}

export async function substrateIsolatedGrantIn(
  sql: DatabaseTransaction,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  attemptID: string,
  userID: string,
) {
  const scope = await substrateIsolatedAuthorityIn(sql, projectID, owner, userID, attemptID);
  const requireCreator = owner.isolatedKind !== "staging";
  const [confirmed] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id=${attemptID} AND attempt.project_id=${projectID}
      AND attempt.isolated_owner_id=${owner.isolatedID} AND attempt.isolated_kind=${owner.isolatedKind}
      AND attempt.workspace_id IS NULL AND attempt.change_id IS NULL AND attempt.verification_id IS NULL
      AND attempt.provision_intent IS NOT NULL
      AND attempt.provision_intent->>'createdBy'=attempt.created_by::text
      AND (NOT ${requireCreator} OR attempt.created_by=${userID})
      AND (attempt.provision_intent->>'promotionID') IS NOT DISTINCT FROM ${owner.promotionID}
      AND attempt.provision_intent->>'revision'=${scope.revision}
      AND attempt.provision_intent->>'repository'=${scope.repository}
      AND (attempt.provision_intent->>'jobHandle') IS NOT DISTINCT FROM ${scope.jobHandle}
      AND jsonb_typeof(attempt.provision_resources->'atespace'->'value')='object'
      AND jsonb_typeof(attempt.provision_resources->'policy'->'value')='object'
      AND jsonb_typeof(attempt.provision_resources->'template'->'value')='object'
      AND NOT COALESCE((attempt.provision_resources#>>'{atespace,rejected}')::boolean,false)
      AND NOT COALESCE((attempt.provision_resources#>>'{policy,rejected}')::boolean,false)
      AND NOT COALESCE((attempt.provision_resources#>>'{template,rejected}')::boolean,false)
      AND attempt.revision=${scope.revision}
      AND attempt.state IN ('provisioning','create-intended','starting','ready','paused','resuming')`;
  if (!confirmed)
    throw new CommandError("forbidden", "Confirmed native isolated provisioning is required");
  return { projectID, changeID: null, revision: scope.revision };
}

export async function substrateVerificationAuthorityIn(
  sql: DatabaseTransaction,
  projectID: string,
  verificationID: string,
  userID: string,
  attemptID?: string,
) {
  await projectAuthorityIn(sql, userID, projectID);
  const [locked] = await sql<{ id: string }[]>`
    SELECT change.id FROM kabiro.change change
    JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id
    WHERE change.id=(SELECT change_id FROM kabiro.verification WHERE id=${verificationID})
      AND change.project_id=${projectID}
    FOR UPDATE OF change,ticket`;
  if (!locked)
    throw new CommandError("conflict", "Current exact native Verification authority is required");
  const [scope] = await sql<
    {
      revision: string;
      repository: string;
      actorTemplatePath: string;
      runnerUUID: string;
      runnerToken: string;
      jobHandle: string;
      attemptID: string | null;
    }[]
  >`SELECT verification.commit_sha AS revision,project.repository_url AS repository,
      project.actor_template_path AS "actorTemplatePath",verification.meta->>'runnerUuid' AS "runnerUUID",
      verification.meta->>'runnerToken' AS "runnerToken",verification.meta->>'runnerJobHandle' AS "jobHandle",
      verification.runtime_attempt_id AS "attemptID"
    FROM kabiro.verification verification JOIN kabiro.change change ON change.id=verification.change_id
    JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id JOIN kabiro.project project ON project.id=change.project_id
    WHERE verification.id=${verificationID} AND change.id=${locked.id} AND change.project_id=${projectID}
      AND verification.created_by=${userID} AND verification.state IN ('pending','runner-starting','running')
      AND verification.action_run_id IS NOT NULL AND (verification.meta->>'runnerUuid') IS NOT NULL
      AND (verification.meta->>'runnerToken') IS NOT NULL AND (verification.meta->>'runnerJobHandle') IS NOT NULL
      AND change.state='active' AND change.cancel_requested_at IS NULL AND ticket.trashed_at IS NULL
      AND (verification.runtime_attempt_id IS NULL OR verification.runtime_attempt_id=${attemptID ?? null})
      AND change.session_state IS DISTINCT FROM 'stopped' AND NOT change.session_stop_pending
    FOR UPDATE OF verification`;
  if (!scope)
    throw new CommandError("conflict", "Current exact native Verification authority is required");
  return scope;
}

export async function substrateVerificationGrantIn(
  sql: DatabaseTransaction,
  projectID: string,
  verificationID: string,
  attemptID: string,
  userID: string,
) {
  const scope = await substrateVerificationAuthorityIn(
    sql,
    projectID,
    verificationID,
    userID,
    attemptID,
  );
  const [confirmed] = await sql`
    SELECT attempt.verification_id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id=${attemptID} AND attempt.project_id=${projectID}
      AND attempt.isolated_kind='verification' AND attempt.verification_id=${verificationID}
      AND attempt.workspace_id IS NULL AND attempt.provision_intent IS NOT NULL
      AND attempt.provision_intent#>>'{configuration,projectID}'=${projectID}
      AND attempt.provision_intent->>'revision'=${scope.revision}
      AND attempt.provision_intent->>'jobHandle'=${scope.jobHandle}
      AND jsonb_typeof(attempt.provision_resources->'atespace'->'value')='object'
      AND jsonb_typeof(attempt.provision_resources->'policy'->'value')='object'
      AND jsonb_typeof(attempt.provision_resources->'template'->'value')='object'
      AND NOT COALESCE((attempt.provision_resources#>>'{atespace,rejected}')::boolean,false)
      AND NOT COALESCE((attempt.provision_resources#>>'{policy,rejected}')::boolean,false)
      AND NOT COALESCE((attempt.provision_resources#>>'{template,rejected}')::boolean,false)
      AND attempt.revision=${scope.revision} AND attempt.created_by=${userID}
      AND attempt.state IN ('provisioning','create-intended','starting','ready','paused','resuming')`;
  if (!confirmed)
    throw new CommandError("forbidden", "Confirmed native Verification provisioning is required");
  return { projectID, changeID: null, revision: scope.revision };
}

/** Unified source repository authorization for workspace, verification, publication, and staging attempts. */
export async function authorizeRuntimeSourceIn(
  database: Database,
  sql: DatabaseTransaction,
  attemptID: string,
): Promise<string> {
  const [scope] = await drizzleTransaction(sql).execute<{
    projectID: string;
    workspaceID: string | null;
    verificationID: string | null;
    isolatedKind: "staging" | "publication" | "verification" | null;
    isolatedOwnerID: string | null;
    promotionID: string | null;
    state: string;
    readyAt: Date | null;
    createdBy: string;
    sourceOnlyStart: boolean;
    repository: string;
    intentRepository: string | null;
    intentRevision: string | null;
    intentBranch: string | null;
    workspaceBranch: string | null;
    revision: string;
  }>(expression`
    SELECT a.project_id AS "projectID", a.workspace_id AS "workspaceID",
      a.verification_id AS "verificationID", a.isolated_kind AS "isolatedKind",
      a.isolated_owner_id AS "isolatedOwnerID", a.provision_intent->>'promotionID' AS "promotionID",
      a.state, a.ready_at AS "readyAt", a.created_by AS "createdBy",
      COALESCE((a.meta->>'sourceOnlyStart')::boolean, false) AS "sourceOnlyStart",
      p.repository_url AS repository,
      COALESCE(a.provision_intent->>'repositoryURL', a.provision_intent->>'repository') AS "intentRepository",
      a.provision_intent->>'revision' AS "intentRevision",
      a.provision_intent->>'branch' AS "intentBranch",
      w.source_branch AS "workspaceBranch", a.revision
    FROM kabiro.runtime_attempt a
    JOIN kabiro.project p ON p.id=a.project_id
    LEFT JOIN kabiro.development_workspace w
      ON w.id=a.workspace_id AND w.kind IN ('personal','ticket')
        AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id
    WHERE a.id=${attemptID} AND a.provision_intent IS NOT NULL
      AND ${liveNativeActorWhere(attemptAlias)}
      AND ${latestWorkspaceAttemptWhere(attemptAlias, expression`a.workspace_id`)}`);
  if (!scope) throw new CommandError("forbidden", "Current native Source grant required");

  if (scope.workspaceID) {
    if (
      !scope.workspaceBranch ||
      scope.state !== "starting" ||
      scope.readyAt !== null ||
      scope.intentRepository !== scope.repository ||
      scope.intentRevision !== scope.revision ||
      scope.intentBranch !== scope.workspaceBranch
    )
      throw new CommandError("forbidden", "Current native Workspace Source grant required");
    const userID = scope.sourceOnlyStart
      ? scope.createdBy
      : await substrateRuntimePrincipalIn(sql, attemptID);
    await substrateWorkspaceGrantIn(
      database,
      sql,
      scope.workspaceID,
      userID,
      true,
      scope.sourceOnlyStart,
    );
    return scope.repository;
  }

  if (scope.isolatedKind === "verification" && scope.verificationID) {
    if (
      !["create-intended", "starting"].includes(scope.state) ||
      scope.readyAt !== null ||
      scope.intentRepository !== scope.repository ||
      scope.intentRevision !== scope.revision
    )
      throw new CommandError("forbidden", "Current native Verification Source grant required");
    await substrateVerificationGrantIn(
      sql,
      scope.projectID,
      scope.verificationID,
      attemptID,
      scope.createdBy,
    );
    return scope.repository;
  }

  if (
    (scope.isolatedKind === "staging" || scope.isolatedKind === "publication") &&
    scope.isolatedOwnerID
  ) {
    if (
      ["create-intended", "starting"].includes(scope.state) &&
      scope.readyAt === null &&
      scope.intentRepository === scope.repository &&
      scope.intentRevision === scope.revision
    ) {
      await substrateIsolatedGrantIn(
        sql,
        scope.projectID,
        {
          isolatedKind: scope.isolatedKind,
          isolatedID: scope.isolatedOwnerID,
          promotionID: scope.promotionID,
        },
        attemptID,
        scope.createdBy,
      );
      return scope.repository;
    }
    if (
      scope.isolatedKind === "staging" &&
      ["starting", "ready"].includes(scope.state) &&
      scope.intentRepository === scope.repository
    ) {
      const [promotion] = await sql<{ id: string; createdBy: string }[]>`
        SELECT el->>'id' AS id, el->>'createdBy' AS "createdBy"
        FROM kabiro.change c
        JOIN LATERAL jsonb_array_elements(c.staging_promotions) AS el
          ON el->>'state' IN ('pending','starting') AND el->>'previousRuntimeAttemptId'=${attemptID}
        WHERE c.project_id=${scope.projectID} AND c.state='delivering' AND c.cancel_requested_at IS NULL
        LIMIT 1`;
      if (promotion) {
        await substrateIsolatedAuthorityIn(
          sql,
          scope.projectID,
          { isolatedKind: "staging", isolatedID: promotion.id, promotionID: promotion.id },
          promotion.createdBy,
          attemptID,
        );
        return scope.repository;
      }
    }
    throw new CommandError("forbidden", "Current native isolated Source grant required");
  }

  throw new CommandError("forbidden", "Current native Source grant required");
}

export async function nativeProjectEntryIn(
  sql: DatabaseTransaction,
  attemptID: string,
): Promise<{ projectTemplate: unknown; actorUID: string; workspaceID: string | null }> {
  const denied = () =>
    new CommandError("forbidden", "Current native Project entry grant is unavailable");
  const attempt = alias(runtimeAttempt, "attempt");
  const [binding] = await drizzleTransaction(sql)
    .select({
      projectID: attempt.projectId,
      generation: expression<number>`${attempt.generation}::float8`,
      actorUID: expression<string>`${attempt.actorUid}`,
      workspaceID: attempt.workspaceId,
      isolatedKind: attempt.isolatedKind,
      isolatedOwnerID: attempt.isolatedOwnerId,
      verificationID: attempt.verificationId,
      projectTemplate: expression<unknown>`${attempt.provisionIntent}->'projectTemplate'`,
      promotionID: expression<string | null>`${attempt.provisionIntent}->>'promotionID'`,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.id, attemptID),
        inArray(attempt.state, ["starting", "ready"]),
        liveNativeActorWhere(attempt),
        isNotNull(attempt.provisionIntent),
        latestWorkspaceAttemptWhere(attempt),
      ),
    );
  if (!binding) throw denied();
  const entry = {
    projectTemplate: binding.projectTemplate,
    actorUID: binding.actorUID,
    workspaceID: binding.workspaceID,
  };
  if (binding.workspaceID) return entry;
  if (binding.isolatedKind === "verification" && binding.verificationID) {
    await ensureLatestIsolatedAttemptIn(
      sql,
      { kind: "verification", ownerID: binding.verificationID, generation: binding.generation },
      "Current native Project entry grant is unavailable",
    );
    const principal = await substrateVerificationPrincipalIn(sql, attemptID);
    await substrateVerificationGrantIn(
      sql,
      binding.projectID,
      binding.verificationID,
      attemptID,
      principal,
    );
    return entry;
  }
  if (
    (binding.isolatedKind === "staging" || binding.isolatedKind === "publication") &&
    binding.isolatedOwnerID
  ) {
    await ensureLatestIsolatedAttemptIn(
      sql,
      {
        kind: binding.isolatedKind,
        ownerID: binding.isolatedOwnerID,
        generation: binding.generation,
      },
      "Current native Project entry grant is unavailable",
    );
    const principal = await substrateIsolatedPrincipalIn(sql, attemptID);
    await substrateIsolatedGrantIn(
      sql,
      binding.projectID,
      {
        isolatedKind: binding.isolatedKind,
        isolatedID: binding.isolatedOwnerID,
        promotionID: binding.promotionID,
      },
      attemptID,
      principal,
    );
    return entry;
  }
  throw denied();
}
