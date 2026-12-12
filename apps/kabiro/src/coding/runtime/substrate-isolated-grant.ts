import { and, eq, inArray, isNull } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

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

export function substrateStagingOwner(projectID: string) {
  return runtimeIdentity(`staging:${projectID}`, 1).attemptID;
}

export async function selectIsolatedPrincipalIn(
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
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  if (!attempt) throw new CommandError("forbidden", errorMessage);
  return attempt.userID;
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
    if (owner.isolatedID !== owner.promotionID)
      throw new CommandError("conflict", "Promotion execution identity is invalid");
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
        AND ((promotion->>'state' IN ('pending','starting','switching') AND change.state='delivering' AND change.cancel_requested_at IS NULL)
          OR (promotion->>'state'='succeeded' AND change.state='delivered'
            AND (project.staging_preview->>'runtimeAttemptId')=${attemptID} AND project.staging_preview->>'revision'=promotion->>'commitSha'))
        AND ((promotion->>'replacementRuntimeAttemptId') IS NULL OR promotion->>'replacementRuntimeAttemptId'=${attemptID})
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
  const [confirmed] = await sql`
    SELECT provision.runtime_attempt_id FROM kabiro.substrate_provision provision
    LEFT JOIN kabiro.runtime_attempt attempt ON attempt.id=${attemptID}
    WHERE provision.runtime_attempt_id=${attemptID} AND provision.project_id=${projectID}
      AND provision.owner_id=${owner.isolatedID} AND provision.kind=${owner.isolatedKind}
      AND provision.intent->>'createdBy'=${userID}
      AND (provision.intent->>'promotionID') IS NOT DISTINCT FROM ${owner.promotionID}
      AND provision.intent->>'revision'=${scope.revision} AND provision.intent->>'repository'=${scope.repository}
      AND (provision.intent->>'jobHandle') IS NOT DISTINCT FROM ${scope.jobHandle}
      AND jsonb_typeof(provision.resources->'atespace'->'value')='object'
      AND jsonb_typeof(provision.resources->'policy'->'value')='object'
      AND jsonb_typeof(provision.resources->'template'->'value')='object'
      AND NOT COALESCE((provision.resources#>>'{atespace,rejected}')::boolean,false)
      AND NOT COALESCE((provision.resources#>>'{policy,rejected}')::boolean,false)
      AND NOT COALESCE((provision.resources#>>'{template,rejected}')::boolean,false)
      AND (attempt.id IS NULL OR (attempt.project_id=${projectID}
        AND attempt.isolated_kind::text=${owner.isolatedKind} AND attempt.workspace_id IS NULL AND attempt.change_id IS NULL
        AND attempt.verification_id IS NULL AND attempt.generation=provision.generation
        AND attempt.revision=${scope.revision} AND attempt.created_by=${userID} AND attempt.stop_intended_at IS NULL
        AND attempt.state IN ('create-intended','starting','ready','paused','resuming')))`;
  if (!confirmed)
    throw new CommandError("forbidden", "Confirmed native isolated provisioning is required");
  return { projectID, changeID: null, revision: scope.revision };
}

export const substrateIsolatedPrincipalIn = (sql: DatabaseTransaction, attemptID: string) =>
  selectIsolatedPrincipalIn(
    sql,
    attemptID,
    ["staging", "publication"],
    "Current native isolated execution principal is unavailable",
  );

export async function substrateIsolatedSourceIn(sql: DatabaseTransaction, attemptID: string) {
  const [scope] = await sql<
    {
      projectID: string;
      isolatedID: string;
      isolatedKind: "staging" | "publication";
      promotionID: string | null;
      userID: string;
      repository: string;
    }[]
  >`
    SELECT attempt.project_id AS "projectID",provision.owner_id AS "isolatedID",provision.kind AS "isolatedKind",
      provision.intent->>'promotionID' AS "promotionID",attempt.created_by AS "userID",project.repository_url AS repository
    FROM kabiro.runtime_attempt attempt JOIN kabiro.project project ON project.id=attempt.project_id
    JOIN kabiro.substrate_provision provision ON provision.runtime_attempt_id=attempt.id
      AND provision.project_id=attempt.project_id AND provision.generation=attempt.generation
      AND provision.kind=attempt.isolated_kind::text
    WHERE attempt.id=${attemptID} AND attempt.workspace_id IS NULL AND attempt.change_id IS NULL
      AND attempt.isolated_kind IN ('staging','publication') AND attempt.state IN ('create-intended','starting')
      AND attempt.ready_at IS NULL AND attempt.stop_intended_at IS NULL
      AND provision.intent->>'repository'=project.repository_url AND provision.intent->>'revision'=attempt.revision
      AND attempt.actor_uid IS NOT NULL AND (attempt.meta->>'createAttemptedAt') IS NOT NULL
      AND NOT COALESCE((attempt.meta->>'createRejected')::boolean, false)
      AND attempt.delete_intended_at IS NULL AND attempt.deleted_at IS NULL`;
  if (!scope)
    throw new CommandError("forbidden", "Current native isolated Source grant is required");
  await substrateIsolatedGrantIn(sql, scope.projectID, scope, attemptID, scope.userID);
  return scope.repository;
}
