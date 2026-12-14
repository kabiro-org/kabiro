import { and, eq, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { change as changeModel, type StagingPromotionRecord } from "#db/schema";
import { verificationDiagnosisInput } from "#domain/agent-execution";
import { submittedCandidate } from "../../agents/agent/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { type AgentController, type Database, hasActiveAgentTurn } from "./state";

export function buildPromotionRecord(fields: {
  id: string;
  ordinal: number;
  commitSha: string;
  previousRuntimeAttemptId: string | null;
  createdBy: string;
}): StagingPromotionRecord {
  const now = new Date().toISOString();
  // Stage 2 schema cleanup: drop dead activeKey/idempotencyKey/supersedesId/retryCommandId from StagingPromotionRecord.
  return {
    id: fields.id,
    ordinal: fields.ordinal,
    commitSha: fields.commitSha,
    previousRuntimeAttemptId: fields.previousRuntimeAttemptId,
    replacementRuntimeAttemptId: null,
    state: "pending",
    lastError: null,
    createdBy: fields.createdBy,
    requestedAt: now,
    updatedAt: now,
    completedAt: null,
  } as StagingPromotionRecord;
}

export type RetryDeliveryStep =
  | { kind: "bootstrap"; verificationID: string; runtimeAttemptID: string }
  | { kind: "resume-checks" }
  | { kind: "review"; previousReviewID: string; agent: AgentController }
  | {
      kind: "promotion";
      promotionID: string;
      defaultHead: (repositoryURL: string) => Promise<string>;
    };

type LockedChange = Awaited<ReturnType<typeof lockChangeIn>>;

async function retryBootstrapIn(
  sql: DatabaseTransaction,
  changeID: string,
  locked: LockedChange,
  step: Extract<RetryDeliveryStep, { kind: "bootstrap" }>,
): Promise<boolean> {
  const [candidate] = await sql<{ diagnosis: unknown }[]>`
    SELECT NULLIF(v.meta->'diagnosis', 'null'::jsonb) AS diagnosis
    FROM kabiro.verification v
    JOIN kabiro.change change ON change.id=v.change_id AND change.head_sha=v.commit_sha
    JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id AND a.verification_id=v.id AND a.state='stopped'
    WHERE v.id=${step.verificationID} AND change.id=${changeID} AND change.state='active'
      AND (change.session_state IS NULL OR (change.session_state='committed' AND NOT change.session_stop_pending))
      AND ${submittedCandidate(sql)} AND v.state='failed' AND v.runtime_attempt_id=${step.runtimeAttemptID}
      AND (v.meta->>'runnerId') IS NULL AND v.action_run_id IS NOT NULL
      AND (v.meta->>'repairPromptedAt') IS NULL AND v.completed_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback WHERE change_id=change.id AND kind='thread' AND state<>'resolved')`;
  const diagnosis = verificationDiagnosisInput.safeParse(candidate?.diagnosis);
  if (
    !locked.available ||
    !candidate ||
    !diagnosis.success ||
    diagnosis.data.kind !== "execution-failed" ||
    diagnosis.data.runtimeAttemptId !== step.runtimeAttemptID ||
    diagnosis.data.jobs.length !== 0
  )
    throw new CommandError(
      "conflict",
      "Retry checks only after the failed queued environment is cleaned up and the current implementation is submitted",
    );
  await sql`
    UPDATE kabiro.verification
    SET state='pending', runtime_attempt_id=NULL, summary=NULL, completed_at=NULL, updated_at=now(),
        meta=meta || jsonb_build_object('runnerUuid', NULL::text, 'runnerToken', NULL::text, 'diagnosis', NULL::jsonb, 'retryablePredecessorAttemptId', ${step.runtimeAttemptID}::text)
    WHERE id=${step.verificationID}`;
  await notifyChangeById(sql, changeID);
  return true;
}

async function retryResumeChecksIn(
  sql: DatabaseTransaction,
  changeID: string,
  locked: LockedChange,
): Promise<boolean> {
  const [row] = await sql<{ state: string | null; stopping: boolean; submitted: boolean }[]>`
    SELECT change.session_state AS state, change.session_stop_pending AS stopping, ${submittedCandidate(sql)} AS submitted
    FROM kabiro.change change WHERE change.id=${changeID}`;
  if (!locked.available || !row?.submitted || row.state !== "stopped" || row.stopping)
    throw new CommandError(
      "conflict",
      "Resume checks only after Stop is confirmed and the current implementation is submitted",
    );
  await sql`
    UPDATE kabiro.change
    SET session_state='committed', session_updated_at=now(),
        meta=meta || jsonb_build_object('sessionLastError', NULL::text)
    WHERE id=${changeID}`;
  await notifyChangeById(sql, changeID);
  return true;
}

async function retryReviewIn(
  sql: DatabaseTransaction,
  changeID: string,
  userID: string,
  commandID: string,
  step: Extract<RetryDeliveryStep, { kind: "review" }>,
): Promise<boolean> {
  const [change] = await sql<
    {
      base: string;
      state: string;
      runtimeState: string | null;
      sha: string | null;
      stopping: boolean;
    }[]
  >`
    SELECT COALESCE(c.integration_base_sha, c.base_sha) AS base, c.state, a.state AS "runtimeState",
      c.head_sha AS sha, c.session_stop_pending AS stopping
    FROM kabiro.change c LEFT JOIN kabiro.runtime_attempt a ON a.id=c.runtime_attempt_id WHERE c.id=${changeID}`;
  if (!change) throw new CommandError("not-found", "Change not found");
  const [old] = await sql<{ changeID: string; userID: string }[]>`
    SELECT change_id AS "changeID", created_by AS "userID" FROM kabiro.candidate_review WHERE id=${commandID}`;
  if (old) {
    if (old.changeID !== changeID || old.userID !== userID)
      throw new CommandError("conflict", "Review retry changed target");
    return false;
  }
  const [previous] = await sql<
    {
      id: string;
      verificationID: string;
      ordinal: number;
      state: string;
      turnState: string | null;
      focusReviewID: string | null;
    }[]
  >`
    SELECT r.id, r.verification_id AS "verificationID", r.ordinal, r.state, t.state AS "turnState", r.focus_review_id AS "focusReviewID"
    FROM kabiro.candidate_review r
    JOIN kabiro.verification v ON v.id=r.verification_id
    LEFT JOIN kabiro.agent_turn t ON t.id=r.turn_id
    WHERE r.change_id=${changeID} AND r.commit_sha=${change.sha} AND v.state='succeeded'
    ORDER BY r.ordinal DESC LIMIT 1`;
  const active = await hasActiveAgentTurn(drizzleTransaction(sql), changeID);
  const eligible =
    change.state === "active" ||
    (["starting", "failed"].includes(change.state) &&
      ["stopped", "failed"].includes(change.runtimeState ?? ""));
  const retryableReview =
    previous?.state === "incomplete" || ["failed", "stopped"].includes(previous?.turnState ?? "");
  if (
    !eligible ||
    !previous ||
    previous.id !== step.previousReviewID ||
    active ||
    change.stopping ||
    !retryableReview
  )
    throw new CommandError(
      "conflict",
      "Resolve active or stale work before retrying an incomplete review",
    );
  await sql`
    INSERT INTO kabiro.candidate_review (id, verification_id, ordinal, change_id, commit_sha, base_sha, created_by, focus_review_id)
    VALUES (${commandID}::uuid, ${previous.verificationID}::uuid, ${previous.ordinal + 1}, ${changeID}::uuid,
      ${change.sha}, ${change.base}, ${userID}::uuid, ${previous.focusReviewID}::uuid)`;
  await notifyChangeById(sql, changeID);
  return true;
}

async function retryPromotionIn(
  sql: DatabaseTransaction,
  changeID: string,
  userID: string,
  commandID: string,
  step: Extract<RetryDeliveryStep, { kind: "promotion" }>,
  headSHA: string | undefined,
): Promise<boolean> {
  const [row] = await sql<
    {
      state: string;
      meta: typeof changeModel.$inferSelect.meta;
      stagingPromotion: StagingPromotionRecord | null;
      stagingAttemptID: string | null;
      replacementState: string | null;
    }[]
  >`
    SELECT c.state, c.meta, c.staging_promotion AS "stagingPromotion",
      (p.staging_preview->>'runtimeAttemptId')::uuid AS "stagingAttemptID",
      rep.state AS "replacementState"
    FROM kabiro.change c
    JOIN kabiro.project p ON p.id=c.project_id
    JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
    LEFT JOIN kabiro.runtime_attempt rep ON rep.id=(c.staging_promotion->>'replacementRuntimeAttemptId')::uuid
    WHERE c.id=${changeID}`;
  if (!row) throw new CommandError("not-found", "Change not found");
  const previous = row.stagingPromotion;
  if (previous?.id === commandID) {
    if (previous.createdBy !== userID)
      throw new CommandError("conflict", "Promotion retry changed target");
    return false;
  }
  if (!previous || previous.id !== step.promotionID)
    throw new CommandError("conflict", "Promotion changed. Refresh before retrying Main Preview.");
  const merge = row.meta?.merge ?? null;
  const merged =
    merge?.state === "succeeded" &&
    merge.commitSha === previous.commitSha &&
    merge.mergeSha === previous.commitSha;
  if (
    row.state !== "delivering" ||
    previous.state !== "failed" ||
    !merged ||
    !previous.replacementRuntimeAttemptId ||
    row.replacementState !== "stopped"
  )
    throw new CommandError(
      "conflict",
      "Retry Main Preview only after its failed replacement and owned cleanup are confirmed.",
    );
  if ((row.stagingAttemptID ?? null) !== previous.previousRuntimeAttemptId)
    throw new CommandError(
      "conflict",
      "The current Main Preview changed. Its identity was retained.",
    );
  if (headSHA !== previous.commitSha)
    throw new CommandError("conflict", "The default branch changed after this merge.");

  const record = buildPromotionRecord({
    id: commandID,
    ordinal: previous.ordinal + 1,
    commitSha: previous.commitSha,
    previousRuntimeAttemptId: previous.previousRuntimeAttemptId,
    createdBy: userID,
  });
  const [updated] = await drizzleTransaction(sql)
    .update(changeModel)
    .set({ stagingPromotion: record })
    .where(
      and(
        eq(changeModel.id, changeID),
        eq(changeModel.state, "delivering"),
        query`${changeModel.stagingPromotion}->>'id' = ${step.promotionID}`,
      ),
    )
    .returning({ id: changeModel.id });
  if (!updated)
    throw new CommandError("conflict", "Another Main Preview promotion is already active.");
  await notifyChangeById(sql, changeID, { releases: true });
  return true;
}

export async function retryDeliveryStep(
  database: Database,
  changeID: string,
  userID: string,
  commandID: string,
  step: RetryDeliveryStep,
): Promise<boolean> {
  if (step.kind === "review" && !step.agent.review)
    throw new CommandError("unavailable", "Independent candidate review is not configured");

  let headSHA: string | undefined;
  if (step.kind === "promotion") {
    const [target] = await database.client<{ projectID: string; repositoryURL: string }[]>`
      SELECT c.project_id AS "projectID", p.repository_url AS "repositoryURL"
      FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id
      JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL WHERE c.id=${changeID}`;
    if (!target) throw new CommandError("not-found", "Change not found");
    await projectDevelopmentAuthorityIn(database.client, userID, target.projectID);
    headSHA = await step.defaultHead(target.repositoryURL);
  }

  const admitted = await database.client.begin(async (sql) => {
    const locked = await lockChangeIn(sql, changeID);
    if (step.kind === "review") await projectAuthorityIn(sql, userID, locked.projectID);
    else await projectDevelopmentAuthorityIn(sql, userID, locked.projectID);

    if (step.kind === "bootstrap") return retryBootstrapIn(sql, changeID, locked, step);
    if (step.kind === "resume-checks") return retryResumeChecksIn(sql, changeID, locked);
    if (step.kind === "review") return retryReviewIn(sql, changeID, userID, commandID, step);
    return retryPromotionIn(sql, changeID, userID, commandID, step, headSHA);
  });

  if (step.kind === "review" && step.agent.review)
    await step.agent.review(changeID, commandID, userID);
  return admitted;
}
