import { and, desc, eq, sql as expression, inArray, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, runtimeAttempt } from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import {
  currentAuthorityIn,
  LIVE_TURN_STATES,
  toTurnRecord,
} from "../../agents/turn-authority/api";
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
type Tx = DatabaseTransaction;
type Cols<K extends string> = Record<K, AnyPgColumn>;
export type SubstrateIsolatedOwner = {
  isolatedKind: "staging" | "publication";
  isolatedID: string;
  promotionID: string | null;
};
type IsolatedScope = {
  revision: string;
  repository: string;
  actorTemplatePath: string;
  runnerUUID: string | null;
  runnerToken: string | null;
  jobHandle: string | null;
  version: string | null;
};
type SourceRow = {
  projectId: string;
  workspaceId: string | null;
  verificationId: string | null;
  isolatedKind: "staging" | "verification" | "publication" | null;
  isolatedOwnerId: string | null;
  revision: string;
  state: string;
  readyAt: Date | null;
  createdBy: string;
  meta: Record<string, unknown>;
  provisionIntent: Record<string, unknown>;
  repository: string;
  workspaceBranch: string | null;
};

export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`, 1).attemptID;
export const liveNativeActorWhere = (
  t: Cols<"actorUid" | "meta" | "state" | "deletedAt"> = runtimeAttempt,
): SQL =>
  expression`(${t.actorUid} IS NOT NULL AND ${t.state} NOT IN ('stopping', 'stopped') AND ${t.deletedAt} IS NULL)`;
export const latestWorkspaceAttemptWhere = (
  t: Cols<"workspaceId" | "generation"> = runtimeAttempt,
  ws: AnyPgColumn | SQL | string = t.workspaceId,
): SQL =>
  expression`NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=${ws} AND newer.generation>${t.generation} AND newer.state <> 'provisioning')`;

async function confirmGrantIn<S extends { revision: string }>(
  sql: Tx,
  scope: S,
  kind: "verification" | "staging" | "publication",
  projectID: string,
  ownerID: string,
  attemptID: string,
  userID: string,
) {
  const [ok] = await sql<{ id: string }[]>`
    SELECT id FROM kabiro.runtime_attempt
    WHERE id=${attemptID} AND project_id=${projectID} AND isolated_kind=${kind}
      AND COALESCE(verification_id, isolated_owner_id)=${ownerID} AND revision=${scope.revision}
      AND state IN ('provisioning','create-intended','starting','ready','paused','resuming')
      AND NULLIF(provision_resources->'atespace'->'value', 'null'::jsonb) IS NOT NULL
      AND NULLIF(provision_resources->'policy'->'value', 'null'::jsonb) IS NOT NULL
      AND NULLIF(provision_resources->'template'->'value', 'null'::jsonb) IS NOT NULL
      AND (${kind === "staging"} OR created_by=${userID})`;
  if (!ok)
    throw new CommandError(
      "forbidden",
      `Confirmed native ${kind === "verification" ? "Verification" : "isolated"} provisioning is required`,
    );
  return { ...scope, projectID, changeID: null };
}

export async function ensureLatestIsolatedAttemptIn(
  sql: Tx,
  attempt: {
    kind: "verification" | "staging" | "publication";
    ownerID: string;
    generation: number;
  },
  errorMessage: string,
) {
  const [newer] = await sql<{ id: string }[]>`
    SELECT id FROM kabiro.runtime_attempt
    WHERE isolated_kind=${attempt.kind} AND generation>${attempt.generation}
      AND COALESCE(verification_id, isolated_owner_id)=${attempt.ownerID} LIMIT 1`;
  if (newer) throw new CommandError("forbidden", errorMessage);
}

export async function substrateRuntimePrincipalIn(
  sql: Tx,
  attemptID: string,
  retainedSourceParent = false,
) {
  const [principal] = await sql<{ userID: string | null }[]>`
    SELECT COALESCE(
      CASE WHEN w.kind='personal' THEN w.owner_user_id END,
      (SELECT turn.created_by FROM kabiro.agent_turn turn WHERE turn.change_id=c.id AND turn.state IN ('pending','dispatching','running') ORDER BY turn.created_at DESC LIMIT 1),
      a.created_by, c.created_by
    ) AS "userID"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id
    LEFT JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
    WHERE a.id=${attemptID}
      AND (a.state IN ('starting','ready') OR (${retainedSourceParent} AND a.state IN ('failed','pausing') AND w.kind='personal' AND a.actor_uid IS NOT NULL
        AND ((a.ready_at IS NULL AND a.failure IS NOT NULL) OR (a.state='pausing' AND a.ready_at IS NOT NULL))))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation AND n.state<>'provisioning')`;
  if (!principal?.userID)
    throw new CommandError("forbidden", "Current native execution principal is unavailable");
  return principal.userID;
}

export async function substrateRetainedSourceIn(sql: Tx, workspaceID: string, attemptID: string) {
  const [source] = await sql<{ projectID: string }[]>`
    SELECT a.project_id AS "projectID"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id AND w.kind IN ('personal','ticket')
    LEFT JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id AND c.project_id=a.project_id
    LEFT JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.id=w.ticket_id AND t.trashed_at IS NULL
    WHERE w.id=${workspaceID} AND a.id=${attemptID} AND a.ready_at IS NOT NULL AND a.actor_uid IS NOT NULL AND a.deleted_at IS NULL
      AND a.provision_intent IS NOT NULL AND a.meta#>>'{checkpoint,actorUID}'=a.actor_uid::text
      AND a.state IN ('paused','resuming','starting','ready')
      AND a.meta#>>'{checkpoint,durableSnapshot,state}' IN ('SNAPSHOT_STORAGE_STATE_PENDING','SNAPSHOT_STORAGE_STATE_COMPLETED')
      AND (w.kind='personal' OR (t.id IS NOT NULL AND (c.cancel_requested_at IS NULL OR c.state='delivered')))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation AND n.state<>'provisioning')
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active WHERE active.change_id=a.change_id AND active.state IN ('pending','dispatching','running','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change s WHERE s.session_runtime_attempt_id=a.id AND (s.session_stop_pending OR s.session_state IN ('starting','working')))`;
  return source ?? null;
}

export async function substrateWorkspaceGrantIn(
  _database: Database,
  sql: Tx,
  workspaceID: string,
  userID: string,
  newExecution = false,
  sourceOnly = false,
) {
  const [ws] = await sql<
    { projectID: string; kind: string; ownerID: string | null; changeID: string | null }[]
  >`
    SELECT project_id AS "projectID", kind, owner_user_id AS "ownerID", change_id AS "changeID"
    FROM kabiro.development_workspace WHERE id=${workspaceID}`;
  if (!ws) throw new CommandError("forbidden", "Current native Workspace grant required");
  if (ws.kind === "personal") {
    await workspaceWriteAuthorityIn(sql, workspaceID, userID);
    return ws;
  }
  if (!ws.changeID) throw new CommandError("forbidden", "Ticket Workspace identity missing");
  if (!(await lockChangeIn(sql, ws.changeID)).available)
    throw new CommandError("conflict", "Ticket execution is no longer active");
  if (
    newExecution &&
    (await sql`SELECT id FROM kabiro.change WHERE id=${ws.changeID} AND session_stop_pending`)
      .length
  )
    throw new CommandError(
      "conflict",
      "Confirm the recorded Agent Stop before restarting Ticket compute",
    );
  if (sourceOnly) {
    await workspaceAuthorityIn(sql, workspaceID, userID, true);
    return ws;
  }
  const [activeTurn] = await drizzleTransaction(sql)
    .select({
      row: agentTurn,
      leaseLive: expression<boolean>`${agentTurn.ownerToken} IS NOT NULL AND ${agentTurn.ownerExpiresAt} > clock_timestamp()`,
    })
    .from(agentTurn)
    .where(and(eq(agentTurn.changeId, ws.changeID), inArray(agentTurn.state, LIVE_TURN_STATES)))
    .orderBy(desc(agentTurn.createdAt))
    .for("update")
    .limit(1);
  if (activeTurn) {
    await projectAuthorityIn(sql, userID, ws.projectID);
    const valid =
      activeTurn.row.createdBy === userID &&
      (!newExecution ||
        (activeTurn.leaseLive &&
          (await currentAuthorityIn(sql, toTurnRecord(activeTurn.row), ws.changeID))));
    if (!valid)
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
    return ws;
  }
  const [integration] = await sql<{ id: string }[]>`
    SELECT c.id FROM kabiro.change c
    JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL AND t.approved_requirement_revision_id=c.approved_requirement_revision_id
    JOIN kabiro.runtime_attempt a ON a.id=c.runtime_attempt_id
    JOIN kabiro.project p ON p.id=c.project_id AND p.delivery_queue_change_id=c.id
    WHERE c.id=${ws.changeID} AND c.state='active' AND c.cancel_requested_at IS NULL AND NOT c.session_stop_pending
      AND c.created_by=${userID} AND c.head_sha IS NOT NULL AND c.session_runtime_attempt_id=a.id AND c.session_state='committed'
      AND a.workspace_id=${workspaceID} AND a.state IN ('starting','ready','paused','resuming') AND a.actor_uid IS NOT NULL AND a.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=${workspaceID} AND n.generation>a.generation AND n.state<>'provisioning')
      AND t.approved_requirement_revision_id=(SELECT id FROM kabiro.ticket_revision WHERE ticket_id=t.id AND kind='requirement' ORDER BY ordinal DESC LIMIT 1)`;
  if (integration) {
    await projectAuthorityIn(sql, userID, ws.projectID);
    return ws;
  }
  await workspaceWriteAuthorityIn(sql, workspaceID, userID);
  return ws;
}

export async function substrateWorkspaceRevisionIn(sql: Tx, workspaceID: string) {
  const [ws] = await sql<{ revision: string }[]>`
    SELECT COALESCE(c.head_sha, c.base_sha, w.source_revision) AS revision
    FROM kabiro.development_workspace w LEFT JOIN kabiro.change c ON c.id=w.change_id WHERE w.id=${workspaceID}`;
  if (!ws) throw new CommandError("not-found", "Native Workspace not found");
  return ws.revision;
}

async function selectIsolatedPrincipalIn(
  sql: Tx,
  attemptID: string,
  kinds: readonly ("verification" | "staging" | "publication")[],
  msg: string,
) {
  const [a] = await sql<{ userID: string }[]>`
    SELECT created_by AS "userID" FROM kabiro.runtime_attempt
    WHERE id=${attemptID} AND isolated_kind IN ${sql(kinds)} AND workspace_id IS NULL
      AND (${kinds.includes("verification")} OR change_id IS NULL) AND state IN ('starting','ready')`;
  if (!a) throw new CommandError("forbidden", msg);
  return a.userID;
}

export const substrateIsolatedPrincipalIn = (sql: Tx, attemptID: string) =>
  selectIsolatedPrincipalIn(
    sql,
    attemptID,
    ["staging", "publication"],
    "Current native isolated execution principal is unavailable",
  );
export const substrateVerificationPrincipalIn = (sql: Tx, attemptID: string) =>
  selectIsolatedPrincipalIn(
    sql,
    attemptID,
    ["verification"],
    "Current native Verification principal is unavailable",
  );

export async function substrateIsolatedAuthorityIn(
  sql: Tx,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  userID: string,
  attemptID: string,
): Promise<IsolatedScope> {
  if (owner.isolatedKind === "publication") {
    if (owner.promotionID) throw new CommandError("conflict", "Publication owner is invalid");
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
    const [scope] = await sql<IsolatedScope[]>`
      SELECT r.commit_sha AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
        r.attempt->>'runnerUuid' AS "runnerUUID", r.attempt->>'runnerToken' AS "runnerToken", r.attempt->>'jobHandle' AS "jobHandle", r.version
      FROM kabiro.project_release r JOIN kabiro.project p ON p.id=r.project_id
      WHERE (r.id=${owner.isolatedID} OR r.attempt->>'id'=${owner.isolatedID}) AND r.attempt IS NOT NULL
        AND r.project_id=${projectID} AND r.created_by=${userID} AND r.state='running' AND r.attempt->>'state'='running'
        AND (r.attempt->>'dispatchIntendedAt') IS NOT NULL AND (r.attempt->>'runId') IS NOT NULL
        AND (r.attempt->>'runnerUuid') IS NOT NULL AND (r.attempt->>'runnerToken') IS NOT NULL AND (r.attempt->>'jobHandle') IS NOT NULL
        AND ((r.attempt->>'runtimeAttemptId') IS NULL OR r.attempt->>'runtimeAttemptId'=${attemptID})
      FOR NO KEY UPDATE OF r`;
    if (!scope)
      throw new CommandError("conflict", "Current exact native publication job is required");
    return scope;
  }
  await projectAuthorityIn(sql, userID, projectID);
  if (owner.promotionID) {
    await sql`SELECT id FROM kabiro.project WHERE id=${projectID} FOR NO KEY UPDATE`;
    const [scope] = await sql<IsolatedScope[]>`
      SELECT c.staging_promotion->>'commitSha' AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
        NULL::text AS "runnerUUID", NULL::text AS "runnerToken", NULL::text AS "jobHandle", NULL::text AS version
      FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL JOIN kabiro.project p ON p.id=c.project_id
      WHERE c.project_id=${projectID} AND c.staging_promotion->>'id'=${owner.promotionID}
        AND c.meta->'merge'->>'state'='succeeded' AND c.meta->'merge'->>'commitSha'=c.staging_promotion->>'commitSha'
        AND (((c.staging_promotion->>'state') IN ('pending','starting') AND c.state='delivering' AND c.cancel_requested_at IS NULL)
          OR (c.staging_promotion->>'state'='succeeded' AND c.state='delivered' AND p.staging_preview->>'runtimeAttemptId'=${attemptID} AND p.staging_preview->>'revision'=c.staging_promotion->>'commitSha'))
        AND ((${owner.isolatedID === owner.promotionID} AND (c.staging_promotion->>'replacementRuntimeAttemptId') IS NULL) OR c.staging_promotion->>'replacementRuntimeAttemptId'=${attemptID})
      FOR UPDATE OF c, t`;
    if (!scope)
      throw new CommandError(
        "conflict",
        "Current approved exact-commit native promotion is required",
      );
    return scope;
  }
  if (owner.isolatedID !== substrateStagingOwner(projectID))
    throw new CommandError("conflict", "Initial Staging execution identity is invalid");
  const [scope] = await sql<IsolatedScope[]>`
    SELECT p.staging_preview->>'revision' AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
      NULL::text AS "runnerUUID", NULL::text AS "runnerToken", NULL::text AS "jobHandle", NULL::text AS version
    FROM kabiro.project p
    WHERE p.id=${projectID} AND p.staging_preview IS NOT NULL
      AND ((p.staging_preview->>'runtimeAttemptId') IS NULL OR (p.staging_preview->>'runtimeAttemptId')=${attemptID}
        OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt pred WHERE pred.id=(p.staging_preview->>'runtimeAttemptId')::uuid AND pred.state='stopped'))
    FOR UPDATE OF p`;
  if (!scope)
    throw new CommandError("conflict", "Current native Staging Preview intent is required");
  return scope;
}

export async function substrateVerificationAuthorityIn(
  sql: Tx,
  projectID: string,
  verificationID: string,
  userID: string,
  attemptID?: string,
) {
  await projectAuthorityIn(sql, userID, projectID);
  await sql`SELECT id FROM kabiro.project WHERE id=${projectID} FOR SHARE`;
  const [row] = await sql<
    {
      revision: string;
      repository: string;
      actorTemplatePath: string;
      attemptID: string | null;
      runnerUUID: string;
      runnerToken: string;
      jobHandle: string;
    }[]
  >`
    SELECT v.commit_sha AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
      v.runtime_attempt_id AS "attemptID", v.meta->>'runnerUuid' AS "runnerUUID",
      v.meta->>'runnerToken' AS "runnerToken", v.meta->>'runnerJobHandle' AS "jobHandle"
    FROM kabiro.change c
    JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
    JOIN kabiro.project p ON p.id=c.project_id
    JOIN kabiro.verification v ON v.change_id=c.id AND v.id=${verificationID}
    WHERE c.project_id=${projectID} AND c.state='active' AND c.cancel_requested_at IS NULL
      AND NOT c.session_stop_pending AND c.session_state IS DISTINCT FROM 'stopped'
      AND v.created_by=${userID} AND v.state IN ('pending','runner-starting','running') AND v.action_run_id IS NOT NULL
      AND (v.meta->>'runnerUuid') IS NOT NULL AND (v.meta->>'runnerToken') IS NOT NULL AND (v.meta->>'runnerJobHandle') IS NOT NULL
      AND (${attemptID ? sql`(v.runtime_attempt_id IS NULL OR v.runtime_attempt_id=${attemptID})` : sql`v.runtime_attempt_id IS NULL`})
    FOR UPDATE OF c, t, v`;
  if (!row)
    throw new CommandError("conflict", "Current exact native Verification authority is required");
  return row;
}

export const substrateIsolatedGrantIn = async (
  sql: Tx,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  attemptID: string,
  userID: string,
) =>
  confirmGrantIn(
    sql,
    await substrateIsolatedAuthorityIn(sql, projectID, owner, userID, attemptID),
    owner.isolatedKind,
    projectID,
    owner.isolatedID,
    attemptID,
    userID,
  );

export const substrateVerificationGrantIn = async (
  sql: Tx,
  projectID: string,
  verificationID: string,
  attemptID: string,
  userID: string,
) =>
  confirmGrantIn(
    sql,
    await substrateVerificationAuthorityIn(sql, projectID, verificationID, userID, attemptID),
    "verification",
    projectID,
    verificationID,
    attemptID,
    userID,
  );

async function authorizeIsolatedSourceIn(
  sql: Tx,
  a: SourceRow,
  repoMatches: boolean,
  initialReady: boolean,
  attemptID: string,
) {
  if ((a.isolatedKind !== "staging" && a.isolatedKind !== "publication") || !a.isolatedOwnerId)
    return false;
  if (["create-intended", "starting"].includes(a.state) && initialReady) {
    const promotionID =
      typeof a.provisionIntent["promotionID"] === "string"
        ? a.provisionIntent["promotionID"]
        : null;
    await substrateIsolatedGrantIn(
      sql,
      a.projectId,
      { isolatedKind: a.isolatedKind, isolatedID: a.isolatedOwnerId, promotionID },
      attemptID,
      a.createdBy,
    );
    return true;
  }
  if (a.isolatedKind !== "staging" || !["starting", "ready"].includes(a.state) || !repoMatches)
    return false;
  const [delivering] = await sql<{ id: string; createdBy: string | null }[]>`
    SELECT staging_promotion->>'id' AS id, staging_promotion->>'createdBy' AS "createdBy" FROM kabiro.change
    WHERE project_id=${a.projectId} AND state='delivering' AND cancel_requested_at IS NULL
      AND staging_promotion->>'state' IN ('pending','starting') AND staging_promotion->>'previousRuntimeAttemptId'=${attemptID} LIMIT 1`;
  if (!delivering?.createdBy) return false;
  await substrateIsolatedAuthorityIn(
    sql,
    a.projectId,
    { isolatedKind: "staging", isolatedID: delivering.id, promotionID: delivering.id },
    delivering.createdBy,
    attemptID,
  );
  return true;
}

/** Unified source repository authorization for workspace, verification, publication, and staging attempts. */
export async function authorizeRuntimeSourceIn(
  database: Database,
  sql: Tx,
  attemptID: string,
): Promise<string> {
  const [a] = await sql<SourceRow[]>`
    SELECT a.project_id AS "projectId", a.workspace_id AS "workspaceId", a.verification_id AS "verificationId",
      a.isolated_kind AS "isolatedKind", a.isolated_owner_id AS "isolatedOwnerId", a.revision, a.state,
      a.ready_at AS "readyAt", a.created_by AS "createdBy", a.meta, a.provision_intent AS "provisionIntent",
      p.repository_url AS repository, w.source_branch AS "workspaceBranch"
    FROM kabiro.runtime_attempt a JOIN kabiro.project p ON p.id=a.project_id
    LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id AND w.change_id IS NOT DISTINCT FROM a.change_id AND w.kind IN ('personal','ticket')
    WHERE a.id=${attemptID} AND a.provision_intent IS NOT NULL AND a.actor_uid IS NOT NULL AND a.state NOT IN ('stopping','stopped') AND a.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=a.workspace_id AND n.generation>a.generation AND n.state<>'provisioning')`;
  if (!a) throw new CommandError("forbidden", "Current native Source grant required");
  const intent = a.provisionIntent;
  const repoMatches = (intent["repositoryURL"] ?? intent["repository"]) === a.repository;
  const initialReady = a.readyAt === null && repoMatches && intent["revision"] === a.revision;
  if (a.workspaceId) {
    if (
      a.state !== "starting" ||
      !initialReady ||
      !a.workspaceBranch ||
      intent["branch"] !== a.workspaceBranch
    )
      throw new CommandError("forbidden", "Current native Workspace Source grant required");
    const sourceOnlyStart = a.meta["sourceOnlyStart"] === true;
    const userID = sourceOnlyStart
      ? a.createdBy
      : await substrateRuntimePrincipalIn(sql, attemptID);
    await substrateWorkspaceGrantIn(database, sql, a.workspaceId, userID, true, sourceOnlyStart);
    return a.repository;
  }
  if (a.isolatedKind === "verification" && a.verificationId) {
    if (!["create-intended", "starting"].includes(a.state) || !initialReady)
      throw new CommandError("forbidden", "Current native Verification Source grant required");
    await substrateVerificationGrantIn(sql, a.projectId, a.verificationId, attemptID, a.createdBy);
    return a.repository;
  }
  if (await authorizeIsolatedSourceIn(sql, a, repoMatches, initialReady, attemptID))
    return a.repository;
  throw new CommandError("forbidden", "Current native Source grant required");
}

/** Atomically binds a pending staging promotion entry to its replacement runtime attempt. */
export async function bindStagingPromotionAttemptIn(
  tx: Tx,
  projectID: string,
  promotionID: string,
  attemptID: string,
): Promise<string> {
  const [linked] = await tx<{ id: string }[]>`
    UPDATE kabiro.change
    SET staging_promotion = staging_promotion || jsonb_build_object('replacementRuntimeAttemptId', ${attemptID}::text, 'state', 'starting', 'updatedAt', now())
    WHERE project_id=${projectID} AND staging_promotion->>'id'=${promotionID}
      AND (staging_promotion->>'replacementRuntimeAttemptId') IS NULL AND staging_promotion->>'state'='pending'
    RETURNING id`;
  if (!linked) throw new Error("Promotion execution owner changed before binding");
  return linked.id;
}
