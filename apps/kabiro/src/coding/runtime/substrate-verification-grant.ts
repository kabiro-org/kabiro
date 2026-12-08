import { and, eq, inArray, isNull } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export async function substrateVerificationAuthorityIn(
  sql: DatabaseTransaction,
  projectID: string,
  verificationID: string,
  userID: string,
  attemptID?: string,
) {
  await projectAuthorityIn(sql, userID, projectID);
  // Lock change, ticket before verification to match verification-retry.ts and lockChangeWriterIn.
  const [locked] = await sql<{ id: string }[]>`
    SELECT change.id
    FROM kabiro.change change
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
    JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id
    JOIN kabiro.project project ON project.id=change.project_id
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
  const [intent] = await sql`SELECT provision.owner_id FROM kabiro.substrate_provision provision
    LEFT JOIN kabiro.runtime_attempt attempt ON attempt.id=${attemptID}
    WHERE provision.kind='verification' AND provision.owner_id=${verificationID}
      AND provision.runtime_attempt_id=${attemptID}
      AND provision.intent#>>'{configuration,projectID}'=${projectID}
      AND provision.intent->>'revision'=${scope.revision}
      AND provision.intent->>'jobHandle'=${scope.jobHandle}
      AND jsonb_typeof(provision.resources->'atespace'->'value')='object'
      AND jsonb_typeof(provision.resources->'policy'->'value')='object'
      AND jsonb_typeof(provision.resources->'template'->'value')='object'
      AND NOT COALESCE((provision.resources#>>'{atespace,rejected}')::boolean,false)
      AND NOT COALESCE((provision.resources#>>'{policy,rejected}')::boolean,false)
      AND NOT COALESCE((provision.resources#>>'{template,rejected}')::boolean,false)
      AND (attempt.id IS NULL OR (attempt.project_id=${projectID}
        AND attempt.verification_id=${verificationID} AND attempt.workspace_id IS NULL
        AND attempt.isolated_kind='verification' AND attempt.revision=${scope.revision}
        AND attempt.created_by=${userID} AND attempt.stop_intended_at IS NULL
        AND attempt.state IN ('create-intended','starting','ready','paused','resuming')))`;
  if (!intent)
    throw new CommandError("forbidden", "Confirmed native Verification provisioning is required");
  return { projectID, changeID: null, revision: scope.revision };
}

export async function substrateVerificationPrincipalIn(
  sql: DatabaseTransaction,
  attemptID: string,
) {
  const [attempt] = await drizzleTransaction(sql)
    .select({ userID: runtimeAttempt.createdBy })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.isolatedKind, "verification"),
        isNull(runtimeAttempt.workspaceId),
        inArray(runtimeAttempt.state, ["starting", "ready"]),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  if (!attempt)
    throw new CommandError("forbidden", "Current native Verification principal is unavailable");
  return attempt.userID;
}

// The isolated bootstrap has no personal Workspace or canonical Source grant.
// Resolve its repository only through the same exact-job authority that admitted
// this immutable Verification generation; reading never commissions execution.
export async function substrateVerificationSourceIn(sql: DatabaseTransaction, attemptID: string) {
  const [scope] = await sql<
    { projectID: string; verificationID: string; userID: string; repository: string }[]
  >`SELECT a.project_id AS "projectID",a.verification_id AS "verificationID",a.created_by AS "userID",project.repository_url AS repository
    FROM kabiro.runtime_attempt a JOIN kabiro.project project ON project.id=a.project_id
    JOIN kabiro.substrate_provision provision ON provision.runtime_attempt_id=a.id
      AND provision.kind='verification' AND provision.owner_id=a.verification_id AND provision.generation=a.generation
    WHERE a.id=${attemptID} AND a.isolated_kind='verification' AND a.workspace_id IS NULL
      AND a.state IN ('create-intended','starting') AND a.ready_at IS NULL AND a.stop_intended_at IS NULL
      AND provision.intent->>'repository'=project.repository_url
      AND provision.intent->>'revision'=a.revision
      AND a.actor_uid IS NOT NULL AND (a.meta->>'createAttemptedAt') IS NOT NULL
      AND NOT COALESCE((a.meta->>'createRejected')::boolean, false)
      AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL`;
  if (!scope)
    throw new CommandError(
      "forbidden",
      "Current isolated native Verification Source grant required",
    );
  await substrateVerificationGrantIn(
    sql,
    scope.projectID,
    scope.verificationID,
    attemptID,
    scope.userID,
  );
  return scope.repository;
}
