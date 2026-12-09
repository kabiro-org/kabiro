import { isDeepStrictEqual } from "node:util";
import {
  and,
  asc,
  count,
  DrizzleQueryError,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  ne,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  auditEvent,
  candidateReview,
  changeCommitOperation,
  change as changeTable,
  project,
  reviewFeedback,
  runtimeAttempt,
  stagingPromotion,
  ticket,
  verification as verificationTable,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import type { createChangeIntegration, createDeliveryCoordination } from "./integration";
import type { createDeliveryVerification } from "./verification";

type PromotionQueryDB = Pick<
  ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>,
  "selectDistinctOn"
>;

export function currentPromotionSubquery(db: PromotionQueryDB, aliasName = "promotion") {
  return db
    .selectDistinctOn([stagingPromotion.changeId], {
      id: stagingPromotion.id,
      changeId: stagingPromotion.changeId,
      projectId: stagingPromotion.projectId,
      commitSha: stagingPromotion.commitSha,
      previousRuntimeAttemptId: stagingPromotion.previousRuntimeAttemptId,
      replacementRuntimeAttemptId: stagingPromotion.replacementRuntimeAttemptId,
      state: stagingPromotion.state,
      lastError: stagingPromotion.lastError,
      requestedAt: stagingPromotion.requestedAt,
      updatedAt: stagingPromotion.updatedAt,
      completedAt: stagingPromotion.completedAt,
      ordinal: stagingPromotion.ordinal,
      supersedesId: stagingPromotion.supersedesId,
      retryCommandId: stagingPromotion.retryCommandId,
    })
    .from(stagingPromotion)
    .orderBy(stagingPromotion.changeId, desc(stagingPromotion.ordinal))
    .as(aliasName);
}

export type Database = ReturnType<typeof createDatabase>;
export type DrizzleDB = ReturnType<typeof drizzleTransaction>;
export type ForgeClient = ReturnType<typeof createForgejoClient>;
export type DeliveryIntegration = Pick<ReturnType<typeof createChangeIntegration>, "reconcile">;
export type DeliveryCoordination = ReturnType<typeof createDeliveryCoordination>;
export type DeliveryVerificationChecks = ReturnType<typeof createDeliveryVerification>;

export type RuntimeController = {
  startVerification(verificationID: string, userID: string): Promise<RuntimeAttemptView | null>;
  startStagingReplacement(promotionID: string, userID: string): Promise<RuntimeAttemptView | null>;
  pause(attemptID: string): Promise<RuntimeAttemptView | null>;
  stop(attemptID: string): Promise<RuntimeAttemptView | null>;
};

export type AgentController = {
  review?(changeID: string, reviewID: string, userID: string): Promise<unknown>;
  prompt(
    changeID: string,
    text: string,
    userID: string,
    commandID: string,
    repair?: boolean,
  ): Promise<unknown>;
};

export function bounded(value: string, limit = 2_000): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

export function failureMessage(cause: unknown, fallback: string): string {
  // Drizzle's wrapper includes SQL parameters. Persist the original driver
  // message as before, never runner credentials or other query inputs.
  if (cause instanceof DrizzleQueryError) return failureMessage(cause.cause, fallback);
  return bounded(cause instanceof Error ? cause.message : fallback);
}

export async function hasActiveAgentTurn(db: DrizzleDB, changeID: string): Promise<boolean> {
  const [work] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
      ),
    );
  return Boolean(work);
}

export async function replayPolicyCommand(
  db: DrizzleDB,
  params: {
    commandID: string;
    scope: string;
    userID: string;
    input: Record<string, unknown>;
    conflictMessage: string;
  },
): Promise<boolean> {
  const dedupeKey = `usage.policy_command:${params.commandID}`;
  const [replay] = await db
    .select({
      scope: auditEvent.scopeId,
      actor: auditEvent.actorId,
      input: query<Record<string, unknown>>`${auditEvent.payload}->'input'`,
    })
    .from(auditEvent)
    .where(eq(auditEvent.dedupeKey, dedupeKey));
  if (!replay) return false;
  if (
    replay.scope !== params.scope ||
    replay.actor !== params.userID ||
    !isDeepStrictEqual(replay.input, params.input)
  )
    throw new CommandError("conflict", params.conflictMessage);
  return true;
}

export async function recordPolicyCommand(
  db: DrizzleDB,
  params: {
    commandID: string;
    scope: string;
    userID: string;
    input: Record<string, unknown>;
    result: Record<string, unknown>;
  },
) {
  await db.insert(auditEvent).values({
    id: params.commandID,
    kind: "usage.policy_command",
    scopeType: "execution_policy",
    scopeId: params.scope,
    actorId: params.userID,
    dedupeKey: `usage.policy_command:${params.commandID}`,
    payload: {
      commandId: params.commandID,
      scope: params.scope,
      actorId: params.userID,
      input: params.input,
      result: params.result,
    },
  });
}

export async function countFailedCorrections(db: DrizzleDB, changeID: string) {
  const failedVerifications = db
    .select({ count: count() })
    .from(verificationTable)
    .where(
      and(
        eq(verificationTable.changeId, changeID),
        eq(verificationTable.state, "failed"),
        query`(${verificationTable.meta}->>'repairPromptedAt') IS NOT NULL`,
      ),
    );
  const failedReviews = db
    .select({ count: count() })
    .from(candidateReview)
    .where(
      and(
        eq(candidateReview.changeId, changeID),
        eq(candidateReview.state, "changes-requested"),
        isNotNull(candidateReview.repairPromptedAt),
      ),
    );
  const [row] = await db
    .select({
      count: query<number>`((${failedVerifications}) + (${failedReviews}))::integer`,
    })
    .from(changeTable)
    .where(eq(changeTable.id, changeID));
  return Number(row?.count ?? 0);
}

export async function readDeliveryChange(db: DrizzleDB, changeID: string) {
  const commit = db
    .select({
      commitSHA: changeCommitOperation.commitSha,
      integrationBaseSHA: query<
        string | null
      >`${changeCommitOperation.meta}->>'integrationBaseSha'`.as("commit_base_sha"),
    })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, changeTable.id),
        eq(changeCommitOperation.state, "succeeded"),
      ),
    )
    .orderBy(desc(changeCommitOperation.sequence))
    .limit(1)
    .as("commit");
  const rows = await db
    .select({
      id: changeTable.id,
      projectID: changeTable.projectId,
      ticketID: changeTable.ticketId,
      title: ticket.title,
      description: ticket.description,
      branchName: changeTable.branchName,
      baseSHA: query<string>`COALESCE(${commit.integrationBaseSHA},${changeTable.baseSha})`,
      state: changeTable.state,
      trashed: isNotNull(ticket.trashedAt),
      userID: changeTable.createdBy,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      commitSHA: commit.commitSHA,
      runtimeAttemptID: changeTable.runtimeAttemptId,
      deliveryWaitingSHA: query<string | null>`${changeTable.meta}->>'deliveryWaitingSha'`,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .innerJoin(project, eq(project.id, changeTable.projectId))
    .leftJoinLateral(commit, query`true`)
    .where(eq(changeTable.id, changeID));
  return rows[0] ?? null;
}

export type DeliveryChangeRow = NonNullable<Awaited<ReturnType<typeof readDeliveryChange>>>;

export async function isChangeBlockedForDelivery(
  database: Database,
  changeID: string,
  commitSHA: string,
) {
  const [blocked] = await database.client`SELECT change.id AS change_id FROM kabiro.change change
      LEFT JOIN kabiro.agent_turn turn ON turn.id=change.session_active_turn_id
       WHERE change.id=${changeID} AND change.session_state IS NOT NULL AND (change.session_stop_pending OR (change.session_state IN ('failed','stopped','waiting') AND NOT EXISTS(
         SELECT id FROM kabiro.change_commit_operation WHERE change_id=${changeID} AND source::text='workspace' AND state='succeeded'
           AND sequence=(SELECT max(sequence) FROM kabiro.change_commit_operation WHERE change_id=${changeID} AND state='succeeded')))
        OR (change.session_state IN ('starting','working') AND turn.authority->'review' IS NULL)
        OR change.writer_state IN ('human','handoff') OR EXISTS(
          SELECT 1 FROM kabiro.candidate_review review
          JOIN kabiro.verification verification ON verification.id=review.verification_id
          LEFT JOIN kabiro.agent_turn reviewer ON reviewer.id=review.turn_id
          WHERE review.change_id=${changeID} AND verification.commit_sha=${commitSHA}
            AND review.ordinal=(SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id=verification.id)
            AND (review.state='incomplete' OR reviewer.state IN ('failed','stopped','uncertain'))))`;
  return Boolean(blocked);
}

export async function hasOpenReviewThread(db: DrizzleDB, changeID: string) {
  const [feedback] = await db
    .select({
      open: exists(
        db
          .select({ id: reviewFeedback.id })
          .from(reviewFeedback)
          .where(
            and(
              eq(reviewFeedback.changeId, changeID),
              eq(reviewFeedback.kind, "thread"),
              ne(reviewFeedback.state, "resolved"),
            ),
          ),
      ),
    })
    .from(changeTable)
    .where(eq(changeTable.id, changeID));
  return Boolean(feedback?.open);
}

export async function listReconcilableChanges(db: DrizzleDB) {
  const promotion = currentPromotionSubquery(db);
  return db
    .selectDistinct({
      id: changeTable.id,
      projectID: changeTable.projectId,
      createdAt: query<string>`${changeTable.createdAt}`,
    })
    .from(changeTable)
    .innerJoin(changeCommitOperation, eq(changeCommitOperation.changeId, changeTable.id))
    .leftJoin(promotion, eq(promotion.changeId, changeTable.id))
    .where(
      and(
        eq(changeCommitOperation.state, "succeeded"),
        or(
          ne(changeTable.state, "cancelled"),
          exists(
            db
              .select({ id: verificationTable.id })
              .from(verificationTable)
              .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verificationTable.runtimeAttemptId))
              .where(
                and(
                  eq(verificationTable.changeId, changeTable.id),
                  or(
                    query`(${verificationTable.meta}->>'runnerId') IS NOT NULL`,
                    notInArray(runtimeAttempt.state, ["stopped", "failed"]),
                  ),
                ),
              ),
          ),
        ),
        or(ne(changeTable.state, "delivered"), isNotNull(promotion.lastError)),
      ),
    )
    .orderBy(asc(changeTable.createdAt), asc(changeTable.id));
}

export async function getDeliveryView(database: Database, changeID: string) {
  const rows = await database.client<Array<Record<string, unknown>>>`
    SELECT (pr.result->>'number')::bigint AS "pullRequestNumber",
      verification.id AS "verificationId",
      CASE WHEN change.session_state='stopped' AND NOT change.session_stop_pending
        AND change.writer_state IN ('agent','unassigned') AND change.cancel_requested_at IS NULL
        AND ${submittedCandidate(database.client)}
        AND EXISTS(SELECT 1 FROM kabiro.ticket WHERE id=change.ticket_id AND trashed_at IS NULL)
        AND verification.state<>'cancelled' AND change.state='active'
        THEN (change.meta->>'sessionStopId')::uuid END AS "checksStopId",
      CASE WHEN verification.state='failed' AND change.state='active'
        AND change.cancel_requested_at IS NULL
        AND (change.session_state IS NULL OR (change.session_state='committed' AND NOT change.session_stop_pending))
        AND change.writer_state IN ('agent','unassigned')
        AND (verification.meta->>'runnerId') IS NULL AND verification.action_run_id IS NOT NULL
        AND verification.completed_at IS NOT NULL AND (verification.meta->>'repairPromptedAt') IS NULL
        AND verification_runtime.state='stopped' AND verification_runtime.verification_id=verification.id
        AND verification.meta->'diagnosis'->>'kind'='execution-failed'
        AND verification.meta->'diagnosis'->>'runtimeAttemptId'=verification_runtime.id::text
        AND verification.meta->'diagnosis'->'jobs'='[]'::jsonb
        AND ${submittedCandidate(database.client)}
        AND verification_runtime.deleted_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback WHERE change_id=change.id
          AND kind='thread' AND state<>'resolved')
        AND EXISTS(SELECT 1 FROM kabiro.ticket WHERE id=change.ticket_id AND trashed_at IS NULL)
        THEN verification_runtime.id END AS "checksRetryAttemptId",
      review.id AS "reviewId",
      pr.result->>'url' AS "pullRequestUrl", pr.state AS "pullRequestState",
      verification.commit_sha AS "verificationCommitSha",
      CASE WHEN failed_verification.id IS NOT NULL THEN 'failed'
        ELSE verification.state::text END AS "verificationState",
      CASE WHEN failed_verification.id IS NOT NULL THEN
        COALESCE(left(failed_verification.failure,1000),'Verification compute failed before checks completed.')
        ELSE verification.summary END AS "verificationSummary",
      CASE WHEN verification.state IN ('pending','runner-starting')
        AND verification_runtime.state IN ('create-intended','starting')
        THEN left(nullif(verification_runtime.failure,''),1000) END AS "verificationPreparationFailure",
      (verification_runtime.meta->>'computeWaitReason'='compute-capacity'
        AND verification_runtime.verification_id=verification.id
        AND verification_runtime.state='starting' AND nullif(verification_runtime.failure,'') IS NULL
        AND verification_runtime.ready_at IS NULL AND verification_runtime.stop_intended_at IS NULL
        AND verification.state IN ('pending','runner-starting')
        AND change.state='active' AND change.cancel_requested_at IS NULL
        AND change.session_state='committed' AND NOT change.session_stop_pending
        AND change.writer_state IN ('agent','unassigned')
        AND EXISTS(SELECT 1 FROM auth."user" principal
          JOIN kabiro.account_access access ON access.user_id=principal.id
          WHERE principal.id=verification.created_by
            AND access.disabled_at IS NULL AND access.directory_disabled_at IS NULL
            AND (EXISTS(SELECT 1 FROM kabiro.project_membership membership
              WHERE membership.project_id=change.project_id AND membership.user_id=principal.id)
              OR access.administrator_since IS NOT NULL))
        AND EXISTS(SELECT 1 FROM kabiro.ticket WHERE id=change.ticket_id
          AND state<>'cancelled' AND trashed_at IS NULL)) IS TRUE AS "verificationComputeWait",
      CASE WHEN failed_verification.id IS NOT NULL THEN 'execution-failed'
        WHEN verification.state='failed' THEN verification.meta->'diagnosis'->>'kind' END AS "verificationFailureKind",
      CASE WHEN latest_turn.input->>'kind'='change-repair' THEN latest_turn.state::text END AS "correctionState",
      verification.action_run_url AS "actionRunUrl",
      CASE WHEN review.state IN ('pending','running') AND review_turn.state IN ('failed','stopped','uncertain')
        THEN review_turn.state::text ELSE review.state END AS "reviewState",
      (review.turn_id IS NOT NULL AND review.turn_id=(SELECT id FROM kabiro.agent_turn
        WHERE change_id=change.id ORDER BY created_at DESC,id DESC LIMIT 1)) AS "reviewCurrent",
      COALESCE(review.result->>'summary',review_turn.outcome_summary) AS "reviewSummary",
      review.result->>'ui' AS "reviewUi",
      review.result->'criteria' AS "reviewCriteria",
      review.result->'findings' AS "reviewFindings",
      (SELECT count(*)::int FROM kabiro.review_feedback
        WHERE change_id=change.id AND kind='thread' AND state<>'resolved') AS "openReviewThreads",
      approval.approved_at AS "approvedAt",
      approval.monitoring_policy_id AS "monitoringPolicyId",
      autofix.id AS "monitoringIncidentId",autofix.state AS "monitoringState",
      autofix.reason AS "monitoringReason",
      merge.state AS "mergeState", merge.result->>'mergeSha' AS "mergedCommitSha",
      promotion.id AS "promotionId",promotion.state AS "promotionState",
      promotion.last_error AS "cleanupError",
      promotion.replacement_runtime_attempt_id AS "replacementRuntimeAttemptId",
      replacement.state AS "replacementRuntimeState",
      left(replacement.failure,2000) AS "promotionFailure"
    FROM kabiro.change change
    LEFT JOIN kabiro.monitoring_incident autofix ON autofix.ticket_id=change.ticket_id
    LEFT JOIN LATERAL (
      SELECT input,state FROM kabiro.agent_turn WHERE change_id=change.id
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) latest_turn ON true
    LEFT JOIN LATERAL (
      SELECT state, result FROM kabiro.operation
      WHERE kind='delivery.pull_request' AND scope_type='change' AND scope_id=change.id::text
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) pr ON true
    LEFT JOIN LATERAL (
      SELECT * FROM kabiro.verification WHERE change_id = change.id
        AND commit_sha = (SELECT commit_sha FROM kabiro.change_commit_operation
          WHERE change_id = change.id AND state = 'succeeded' ORDER BY sequence DESC LIMIT 1)
      ORDER BY created_at DESC LIMIT 1
    ) verification ON true
    LEFT JOIN kabiro.runtime_attempt verification_runtime ON verification_runtime.id=verification.runtime_attempt_id
    LEFT JOIN kabiro.runtime_attempt failed_verification ON failed_verification.id=verification.runtime_attempt_id
      AND verification.state IN ('pending','runner-starting','running')
      AND (failed_verification.state IN ('failed','cleanup-failed')
        OR (failed_verification.state='stopped' AND failed_verification.failure IS NOT NULL))
    LEFT JOIN LATERAL (
      SELECT * FROM kabiro.candidate_review WHERE verification_id=verification.id ORDER BY ordinal DESC LIMIT 1
    ) review ON true
    LEFT JOIN kabiro.agent_turn review_turn ON review_turn.id=review.turn_id
    LEFT JOIN LATERAL (
      SELECT id, state, payload, result, created_at FROM kabiro.operation
      WHERE kind='delivery.merge' AND scope_type='change' AND scope_id=change.id::text
        AND payload->>'commitSha'=verification.commit_sha
      ORDER BY (state<>'failed') DESC, created_at DESC, id DESC LIMIT 1
    ) merge ON true
    LEFT JOIN LATERAL (
      SELECT * FROM kabiro.delivery_approval WHERE verification_id=verification.id
        AND ((merge.payload->>'approvalId') IS NULL OR id=(merge.payload->>'approvalId')::uuid)
      ORDER BY approved_at DESC,id DESC LIMIT 1
    ) approval ON true
    LEFT JOIN LATERAL (
      SELECT id, state, last_error, replacement_runtime_attempt_id
      FROM kabiro.staging_promotion
      WHERE change_id = change.id
      ORDER BY ordinal DESC LIMIT 1
    ) promotion ON true
    LEFT JOIN kabiro.runtime_attempt replacement
      ON replacement.id = promotion.replacement_runtime_attempt_id
    WHERE change.id = ${changeID}
  `;
  return rows[0] ?? null;
}
