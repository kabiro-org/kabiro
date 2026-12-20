import { sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import type { StagingPromotionRecord } from "#db/schema";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { readChangeScopeIn } from "../../platform/access/workspace";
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
  return {
    ...fields,
    replacementRuntimeAttemptId: null,
    state: "pending",
    lastError: null,
    requestedAt: now,
    updatedAt: now,
    completedAt: null,
  };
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

async function retryBootstrapIn(tx: DbExecutor, changeID: string, verificationID: string) {
  const [reset] = await tx.execute<{ id: string }>(expression`
    UPDATE kabiro.verification
    SET state='pending', runtime_attempt_id=NULL, summary=NULL, completed_at=NULL, updated_at=now(),
        meta=meta || jsonb_build_object('runnerUuid', NULL::text, 'runnerToken', NULL::text, 'diagnosis', NULL::jsonb)
    WHERE id=${verificationID} AND change_id=${changeID} AND state='failed' RETURNING id`);
  if (!reset) throw new CommandError("conflict", "Verification is not in a retryable failed state");
  await notifyChangeById(tx, changeID);
  return true;
}

async function retryResumeChecksIn(tx: DbExecutor, changeID: string, available: boolean) {
  const [resumed] = await tx.execute<{ id: string }>(expression`
    UPDATE kabiro.change
    SET session_state='committed', session_updated_at=now(), meta=meta || jsonb_build_object('sessionLastError', NULL::text)
    WHERE id=${changeID} AND session_state='stopped' RETURNING id`);
  if (!available || !resumed)
    throw new CommandError("conflict", "Resume checks only after Stop is confirmed");
  await notifyChangeById(tx, changeID);
  return true;
}

async function retryReviewIn(
  tx: DbExecutor,
  changeID: string,
  userID: string,
  commandID: string,
  previousReviewID: string,
) {
  const [existing] = await tx.execute<{ changeID: string }>(expression`
    SELECT change_id AS "changeID" FROM kabiro.candidate_review WHERE id=${commandID}::uuid LIMIT 1`);
  if (existing) {
    if (existing.changeID !== changeID)
      throw new CommandError("conflict", "Retry command ID belongs to another change");
    return false;
  }
  if (await hasActiveAgentTurn(tx, changeID))
    throw new CommandError("conflict", "Wait for active work to finish before retrying review");
  const [prev] = await tx.execute<{
    verificationID: string;
    ordinal: number;
    sha: string | null;
    base: string | null;
    focusReviewID: string | null;
  }>(expression`
    SELECT r.verification_id AS "verificationID", r.ordinal, c.head_sha AS sha,
      COALESCE(c.integration_base_sha, c.base_sha) AS base, r.focus_review_id AS "focusReviewID"
    FROM kabiro.candidate_review r JOIN kabiro.change c ON c.id=r.change_id
    WHERE r.id=${previousReviewID} AND r.change_id=${changeID} LIMIT 1`);
  if (!prev?.sha || !prev.base)
    throw new CommandError("conflict", "Previous review is not in a retryable state");
  try {
    const [inserted] = await tx.execute<{ id: string }>(expression`
      INSERT INTO kabiro.candidate_review (id, verification_id, ordinal, change_id, commit_sha, base_sha, created_by, focus_review_id)
      VALUES (${commandID}::uuid, ${prev.verificationID}::uuid, ${prev.ordinal + 1}, ${changeID}::uuid, ${prev.sha}, ${prev.base}, ${userID}::uuid, ${prev.focusReviewID}::uuid)
      ON CONFLICT (id) DO NOTHING RETURNING id`);
    if (inserted) await notifyChangeById(tx, changeID);
    return Boolean(inserted);
  } catch {
    throw new CommandError("conflict", "A newer candidate review already exists");
  }
}

async function retryPromotionIn(
  tx: DbExecutor,
  changeID: string,
  userID: string,
  commandID: string,
  promotionID: string,
  headSHA: string | undefined,
) {
  const [row] = await tx.execute<{ promotion: StagingPromotionRecord | null }>(expression`
    SELECT staging_promotion AS promotion FROM kabiro.change WHERE id=${changeID} AND state='delivering'`);
  const prev = row?.promotion;
  if (prev?.id === commandID) return false;
  if (!prev || prev.id !== promotionID || prev.state !== "failed")
    throw new CommandError("conflict", "Main Preview promotion is not in a retryable failed state");
  if (headSHA !== prev.commitSha)
    throw new CommandError("conflict", "The default branch changed after this merge.");
  const record = buildPromotionRecord({
    id: commandID,
    ordinal: prev.ordinal + 1,
    commitSha: prev.commitSha,
    previousRuntimeAttemptId: prev.previousRuntimeAttemptId,
    createdBy: userID,
  });
  const [updated] = await tx.execute<{ id: string }>(expression`
    UPDATE kabiro.change SET staging_promotion=${JSON.stringify(record)}::text::jsonb
    WHERE id=${changeID} AND state='delivering' AND staging_promotion->>'id'=${promotionID} RETURNING id`);
  if (!updated)
    throw new CommandError("conflict", "Main Preview promotion changed elsewhere; reload to retry");
  await notifyChangeById(tx, changeID, { releases: true });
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
    await projectDevelopmentAuthorityIn(database.db, userID, target.projectID);
    headSHA = await step.defaultHead(target.repositoryURL);
  }
  const admitted = await database.db.transaction(async (tx) => {
    const locked = await readChangeScopeIn(tx, changeID);
    await (step.kind === "review" ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
      tx,
      userID,
      locked.projectID,
    );
    if (step.kind === "bootstrap") return retryBootstrapIn(tx, changeID, step.verificationID);
    if (step.kind === "resume-checks") return retryResumeChecksIn(tx, changeID, locked.available);
    if (step.kind === "review")
      return retryReviewIn(tx, changeID, userID, commandID, step.previousReviewID);
    return retryPromotionIn(tx, changeID, userID, commandID, step.promotionID, headSHA);
  });
  if (admitted && step.kind === "review" && step.agent.review)
    await step.agent.review(changeID, commandID, userID);
  return admitted;
}
