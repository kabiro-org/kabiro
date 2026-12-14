import {
  and,
  desc,
  eq,
  exists,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  developmentWorkspace,
  project,
  type RuntimeAttemptState,
  runtimeAttempt,
  type SubstrateProvisionResources,
  ticket,
  verification,
} from "#db/schema";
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

type Database = ReturnType<typeof createDatabase>;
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
const CONFIRMED_STATES = new Set([
  "provisioning",
  "create-intended",
  "starting",
  "ready",
  "paused",
  "resuming",
]);

export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`, 1).attemptID;

/** True when a runtime_attempt owns a live, undeleted native Actor. */
export const liveNativeActorWhere = (table: ActorColumns = runtimeAttempt): SQL =>
  expression`(${table.actorUid} IS NOT NULL AND ${table.state} NOT IN ('stopping', 'stopped') AND ${table.deletedAt} IS NULL)`;

/** True when no newer generation exists for the same workspace. */
export const latestWorkspaceAttemptWhere = (
  table: GenerationColumns = runtimeAttempt,
  workspace: AnyPgColumn | SQL | string = table.workspaceId,
): SQL =>
  expression`NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=${workspace} AND newer.generation>${table.generation} AND newer.state <> 'provisioning')`;

/** True when the Change has an in-flight agent turn. */
export const activeAgentTurnExistsSQL = (changeIdExpr: SQL): SQL =>
  expression`EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=${changeIdExpr} AND active.state IN ('pending','dispatching','running','uncertain'))`;

/** True when any Change coding session is actively starting, working, or awaiting stop on this attempt. */
export const activeChangeSessionExistsSQL = (attemptIdExpr: SQL): SQL =>
  expression`EXISTS(SELECT 1 FROM kabiro.change session WHERE session.session_runtime_attempt_id=${attemptIdExpr} AND (session.session_stop_pending OR session.session_state IN ('starting','working')))`;

/** True when a Change (or optionally its session runtime attempt) has an active coding session. */
export const activeChangeSessionByChangeSQL = (changeIdExpr: SQL, attemptIdExpr?: SQL): SQL => {
  const match = attemptIdExpr
    ? expression`(session.id=${changeIdExpr} OR session.session_runtime_attempt_id=${attemptIdExpr})`
    : expression`session.id=${changeIdExpr}`;
  return expression`EXISTS(SELECT 1 FROM kabiro.change session WHERE ${match} AND (session.session_stop_pending OR session.session_state IN ('starting','working')))`;
};

const attemptWorkspaceJoin = () =>
  and(
    eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
    eq(developmentWorkspace.projectId, runtimeAttempt.projectId),
    expression`${developmentWorkspace.changeId} IS NOT DISTINCT FROM ${runtimeAttempt.changeId}`,
  );

const liveWorkspaceAttemptWhere = (
  states: readonly RuntimeAttemptState[],
  workspace: AnyPgColumn | SQL | string = runtimeAttempt.workspaceId,
) =>
  and(
    inArray(runtimeAttempt.state, [...states]),
    liveNativeActorWhere(runtimeAttempt),
    latestWorkspaceAttemptWhere(runtimeAttempt, workspace),
  );

const untrashedTicketJoin = (requireMatchingApproval = true) =>
  and(
    eq(ticket.id, change.ticketId),
    isNull(ticket.trashedAt),
    ...(requireMatchingApproval
      ? [eq(ticket.approvedRequirementRevisionId, change.approvedRequirementRevisionId)]
      : []),
  );

const activeChangeWhere = (projectID: string) =>
  and(
    eq(change.projectId, projectID),
    eq(change.state, "active"),
    isNull(change.cancelRequestedAt),
    eq(change.sessionStopPending, false),
  );

async function assertConfirmedProvisioningIn(
  sql: DatabaseTransaction,
  kind: "verification" | "staging" | "publication",
  projectID: string,
  ownerID: string,
  attemptID: string,
  userID: string,
  revision: string,
) {
  const isVerification = kind === "verification";
  const [attempt] = await drizzleTransaction(sql)
    .select({
      projectId: runtimeAttempt.projectId,
      isolatedKind: runtimeAttempt.isolatedKind,
      verificationId: runtimeAttempt.verificationId,
      isolatedOwnerId: runtimeAttempt.isolatedOwnerId,
      revision: runtimeAttempt.revision,
      state: runtimeAttempt.state,
      createdBy: runtimeAttempt.createdBy,
      provisionResources: runtimeAttempt.provisionResources,
    })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, attemptID));
  const res = attempt?.provisionResources as SubstrateProvisionResources | null | undefined;
  const ok =
    Boolean(attempt) &&
    attempt?.projectId === projectID &&
    attempt.isolatedKind === kind &&
    (isVerification ? attempt.verificationId === ownerID : attempt.isolatedOwnerId === ownerID) &&
    attempt.revision === revision &&
    CONFIRMED_STATES.has(attempt.state) &&
    (["atespace", "policy", "template"] as const).every((k) => res?.[k]?.value != null) &&
    (kind === "staging" || attempt.createdBy === userID);
  if (!ok)
    throw new CommandError(
      "forbidden",
      `Confirmed native ${isVerification ? "Verification" : "isolated"} provisioning is required`,
    );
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
  const db = drizzleTransaction(sql);
  const [source] = await db
    .select({ projectID: runtimeAttempt.projectId })
    .from(runtimeAttempt)
    .innerJoin(
      developmentWorkspace,
      and(attemptWorkspaceJoin(), inArray(developmentWorkspace.kind, ["personal", "ticket"])),
    )
    .where(
      and(
        eq(developmentWorkspace.id, workspaceID),
        eq(runtimeAttempt.id, attemptID),
        isNotNull(runtimeAttempt.provisionIntent),
        isNotNull(runtimeAttempt.readyAt),
        liveWorkspaceAttemptWhere(
          ["paused", "resuming", "starting", "ready"],
          developmentWorkspace.id,
        ),
        expression`${runtimeAttempt.meta}#>>'{checkpoint,actorUID}' = ${runtimeAttempt.actorUid}::text`,
        expression`${runtimeAttempt.meta}#>>'{checkpoint,durableSnapshot,state}' IN ('SNAPSHOT_STORAGE_STATE_PENDING','SNAPSHOT_STORAGE_STATE_COMPLETED')`,
        or(
          eq(developmentWorkspace.kind, "personal"),
          exists(
            db
              .select({ id: change.id })
              .from(change)
              .innerJoin(
                ticket,
                and(untrashedTicketJoin(false), eq(ticket.id, developmentWorkspace.ticketId)),
              )
              .where(
                and(
                  eq(change.id, developmentWorkspace.changeId),
                  eq(change.runtimeAttemptId, runtimeAttempt.id),
                  eq(change.projectId, runtimeAttempt.projectId),
                  or(isNull(change.cancelRequestedAt), eq(change.state, "delivered")),
                ),
              ),
          ),
        ),
        expression`NOT ${activeAgentTurnExistsSQL(expression`${runtimeAttempt.changeId}`)}`,
        expression`NOT ${activeChangeSessionExistsSQL(expression`${runtimeAttempt.id}`)}`,
      ),
    );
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
  if (!(await lockChangeIn(sql, workspace.changeID)).available)
    throw new CommandError("conflict", "Ticket execution is no longer active");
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
  const [activeTurn] = await db
    .select({ id: agentTurn.id, createdBy: agentTurn.createdBy, ownerToken: agentTurn.ownerToken })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, workspace.changeID),
        inArray(agentTurn.state, ["pending", "dispatching", "running"]),
      ),
    )
    .orderBy(desc(agentTurn.createdAt))
    .limit(1);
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
  const [integration] = await db
    .select({ id: change.id })
    .from(change)
    .innerJoin(ticket, untrashedTicketJoin())
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
    .innerJoin(
      project,
      and(eq(project.id, change.projectId), eq(project.deliveryQueueChangeId, change.id)),
    )
    .where(
      and(
        eq(change.id, workspace.changeID),
        activeChangeWhere(workspace.projectID),
        eq(change.createdBy, userID),
        isNotNull(change.headSha),
        eq(change.sessionRuntimeAttemptId, runtimeAttempt.id),
        eq(change.sessionState, "committed"),
        eq(runtimeAttempt.workspaceId, workspaceID),
        liveWorkspaceAttemptWhere(["starting", "ready", "paused", "resuming"], workspaceID),
        expression`${ticket.approvedRequirementRevisionId} = (SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${ticket.id} AND kind='requirement' ORDER BY ordinal DESC LIMIT 1)`,
      ),
    );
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

async function lockChangeWithProjectIn(sql: DatabaseTransaction, where: SQL | undefined) {
  const [row] = await drizzleTransaction(sql)
    .select({
      change,
      repository: project.repositoryUrl,
      actorTemplatePath: project.actorTemplatePath,
      stagingPreview: project.stagingPreview,
    })
    .from(change)
    .innerJoin(ticket, untrashedTicketJoin(false))
    .innerJoin(project, eq(project.id, change.projectId))
    .where(where)
    .for("update");
  return row ?? null;
}

async function authorizeStagingPromotionIn(
  sql: DatabaseTransaction,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  attemptID: string,
): Promise<SubstrateIsolatedScope> {
  const promotionID = owner.promotionID;
  const conflict = () =>
    new CommandError("conflict", "Current approved exact-commit native promotion is required");
  if (!promotionID) throw conflict();
  const row = await lockChangeWithProjectIn(
    sql,
    and(
      eq(change.projectId, projectID),
      expression`${change.stagingPromotion}->>'id' = ${promotionID}`,
    ),
  );
  const c = row?.change;
  const promotion = c?.stagingPromotion?.id === promotionID ? c.stagingPromotion : null;
  const merge = (c?.meta as { merge?: { state?: string; commitSha?: string } } | undefined)?.merge;
  if (
    !row ||
    !c ||
    !promotion ||
    merge?.state !== "succeeded" ||
    merge.commitSha !== promotion.commitSha
  )
    throw conflict();
  const stateValid =
    ((promotion.state === "pending" || promotion.state === "starting") &&
      c.state === "delivering" &&
      c.cancelRequestedAt === null) ||
    (promotion.state === "succeeded" &&
      c.state === "delivered" &&
      row.stagingPreview?.runtimeAttemptId === attemptID &&
      row.stagingPreview?.revision === promotion.commitSha);
  const ownerValid =
    (owner.isolatedID === promotionID && promotion.replacementRuntimeAttemptId === null) ||
    promotion.replacementRuntimeAttemptId === attemptID;
  if (!stateValid || !ownerValid) throw conflict();
  return {
    revision: promotion.commitSha,
    repository: row.repository,
    actorTemplatePath: row.actorTemplatePath,
    runnerUUID: null,
    runnerToken: null,
    jobHandle: null,
    version: null,
  };
}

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
      WHERE (release.id=${owner.isolatedID} OR release.attempt->>'id'=${owner.isolatedID})
        AND release.attempt IS NOT NULL AND release.project_id=${projectID}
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
  if (owner.promotionID) return authorizeStagingPromotionIn(sql, projectID, owner, attemptID);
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
          WHERE predecessor.id=(project.staging_preview->>'runtimeAttemptId')::uuid AND predecessor.state='stopped'))
    FOR UPDATE OF project`;
  if (!scope)
    throw new CommandError("conflict", "Current native Staging Preview intent is required");
  return scope;
}

export async function substrateVerificationAuthorityIn(
  sql: DatabaseTransaction,
  projectID: string,
  verificationID: string,
  userID: string,
  attemptID?: string,
) {
  await projectAuthorityIn(sql, userID, projectID);
  const db = drizzleTransaction(sql);
  const conflict = () =>
    new CommandError("conflict", "Current exact native Verification authority is required");
  const locked = await lockChangeWithProjectIn(
    sql,
    and(
      eq(
        change.id,
        db
          .select({ changeId: verification.changeId })
          .from(verification)
          .where(eq(verification.id, verificationID)),
      ),
      activeChangeWhere(projectID),
      expression`${change.sessionState} IS DISTINCT FROM 'stopped'`,
    ),
  );
  if (!locked) throw conflict();
  const [row] = await db
    .select({
      revision: verification.commitSha,
      attemptID: verification.runtimeAttemptId,
      meta: verification.meta,
    })
    .from(verification)
    .where(
      and(
        eq(verification.id, verificationID),
        eq(verification.changeId, locked.change.id),
        eq(verification.createdBy, userID),
        inArray(verification.state, ["pending", "runner-starting", "running"]),
        isNotNull(verification.actionRunId),
        attemptID
          ? or(isNull(verification.runtimeAttemptId), eq(verification.runtimeAttemptId, attemptID))
          : isNull(verification.runtimeAttemptId),
      ),
    )
    .for("update");
  const { runnerUuid: runnerUUID, runnerToken, runnerJobHandle: jobHandle } = row?.meta ?? {};
  if (
    !row ||
    typeof runnerUUID !== "string" ||
    typeof runnerToken !== "string" ||
    typeof jobHandle !== "string"
  )
    throw conflict();
  return {
    revision: row.revision,
    repository: locked.repository,
    actorTemplatePath: locked.actorTemplatePath,
    runnerUUID,
    runnerToken,
    jobHandle,
    attemptID: row.attemptID,
  };
}

export async function substrateIsolatedGrantIn(
  sql: DatabaseTransaction,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  attemptID: string,
  userID: string,
) {
  const scope = await substrateIsolatedAuthorityIn(sql, projectID, owner, userID, attemptID);
  await assertConfirmedProvisioningIn(
    sql,
    owner.isolatedKind,
    projectID,
    owner.isolatedID,
    attemptID,
    userID,
    scope.revision,
  );
  return { ...scope, projectID, changeID: null };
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
  await assertConfirmedProvisioningIn(
    sql,
    "verification",
    projectID,
    verificationID,
    attemptID,
    userID,
    scope.revision,
  );
  return { ...scope, projectID, changeID: null };
}

async function authorizeIsolatedSourceIn(
  sql: DatabaseTransaction,
  a: typeof runtimeAttempt.$inferSelect,
  intent: Record<string, unknown>,
  repoMatches: boolean,
  initialSourceReady: boolean,
  attemptID: string,
): Promise<boolean> {
  if ((a.isolatedKind !== "staging" && a.isolatedKind !== "publication") || !a.isolatedOwnerId)
    return false;
  if (["create-intended", "starting"].includes(a.state) && initialSourceReady) {
    await substrateIsolatedGrantIn(
      sql,
      a.projectId,
      {
        isolatedKind: a.isolatedKind,
        isolatedID: a.isolatedOwnerId,
        promotionID: typeof intent["promotionID"] === "string" ? intent["promotionID"] : null,
      },
      attemptID,
      a.createdBy,
    );
    return true;
  }
  if (a.isolatedKind !== "staging" || !["starting", "ready"].includes(a.state) || !repoMatches)
    return false;
  const [delivering] = await drizzleTransaction(sql)
    .select({ stagingPromotion: change.stagingPromotion })
    .from(change)
    .where(
      and(
        eq(change.projectId, a.projectId),
        eq(change.state, "delivering"),
        isNull(change.cancelRequestedAt),
        expression`${change.stagingPromotion}->>'state' IN ('pending','starting')`,
        expression`${change.stagingPromotion}->>'previousRuntimeAttemptId' = ${attemptID}`,
      ),
    )
    .limit(1);
  const promotion = delivering?.stagingPromotion ?? null;
  if (!promotion?.createdBy) return false;
  await substrateIsolatedAuthorityIn(
    sql,
    a.projectId,
    { isolatedKind: "staging", isolatedID: promotion.id, promotionID: promotion.id },
    promotion.createdBy,
    attemptID,
  );
  return true;
}

/** Unified source repository authorization for workspace, verification, publication, and staging attempts. */
export async function authorizeRuntimeSourceIn(
  database: Database,
  sql: DatabaseTransaction,
  attemptID: string,
): Promise<string> {
  const [row] = await drizzleTransaction(sql)
    .select({
      attempt: runtimeAttempt,
      repository: project.repositoryUrl,
      workspaceBranch: developmentWorkspace.sourceBranch,
    })
    .from(runtimeAttempt)
    .innerJoin(project, eq(project.id, runtimeAttempt.projectId))
    .leftJoin(
      developmentWorkspace,
      and(attemptWorkspaceJoin(), inArray(developmentWorkspace.kind, ["personal", "ticket"])),
    )
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        isNotNull(runtimeAttempt.provisionIntent),
        liveNativeActorWhere(runtimeAttempt),
        latestWorkspaceAttemptWhere(runtimeAttempt),
      ),
    );
  if (!row) throw new CommandError("forbidden", "Current native Source grant required");
  const a = row.attempt;
  const intent = a.provisionIntent as Record<string, unknown>;
  const repoMatches = (intent["repositoryURL"] ?? intent["repository"]) === row.repository;
  const initialSourceReady = a.readyAt === null && repoMatches && intent["revision"] === a.revision;

  if (a.workspaceId) {
    if (
      a.state !== "starting" ||
      !initialSourceReady ||
      !row.workspaceBranch ||
      intent["branch"] !== row.workspaceBranch
    )
      throw new CommandError("forbidden", "Current native Workspace Source grant required");
    const sourceOnlyStart = (a.meta as { sourceOnlyStart?: boolean }).sourceOnlyStart === true;
    const userID = sourceOnlyStart
      ? a.createdBy
      : await substrateRuntimePrincipalIn(sql, attemptID);
    await substrateWorkspaceGrantIn(database, sql, a.workspaceId, userID, true, sourceOnlyStart);
    return row.repository;
  }
  if (a.isolatedKind === "verification" && a.verificationId) {
    if (!["create-intended", "starting"].includes(a.state) || !initialSourceReady)
      throw new CommandError("forbidden", "Current native Verification Source grant required");
    await substrateVerificationGrantIn(sql, a.projectId, a.verificationId, attemptID, a.createdBy);
    return row.repository;
  }
  if ((a.isolatedKind === "staging" || a.isolatedKind === "publication") && a.isolatedOwnerId) {
    if (await authorizeIsolatedSourceIn(sql, a, intent, repoMatches, initialSourceReady, attemptID))
      return row.repository;
    throw new CommandError("forbidden", "Current native isolated Source grant required");
  }
  throw new CommandError("forbidden", "Current native Source grant required");
}

/** Atomically binds a pending staging promotion entry to its replacement runtime attempt. */
export async function bindStagingPromotionAttemptIn(
  tx: DatabaseTransaction,
  projectID: string,
  promotionID: string,
  attemptID: string,
): Promise<string> {
  const linked = await drizzleTransaction(tx)
    .update(change)
    .set({
      stagingPromotion: expression`${change.stagingPromotion} || jsonb_build_object(
        'replacementRuntimeAttemptId', ${attemptID}::text,
        'state', 'starting',
        'updatedAt', now()
      )`,
    })
    .where(
      and(
        eq(change.projectId, projectID),
        expression`${change.stagingPromotion}->>'id' = ${promotionID}`,
        expression`(${change.stagingPromotion}->>'replacementRuntimeAttemptId') IS NULL`,
        expression`${change.stagingPromotion}->>'state' = 'pending'`,
      ),
    )
    .returning({ id: change.id });
  if (linked.length !== 1 || !linked[0])
    throw new Error("Promotion execution owner changed before binding");
  return linked[0].id;
}
