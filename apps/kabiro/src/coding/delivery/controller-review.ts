import { and, eq, isNull, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import { candidateReview, change as changeTable, type DeliveryApprovalRecord } from "#db/schema";
import { candidateReviewResultInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createAccessController } from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  type AgentController,
  assertReadyForDelivery,
  type Database,
  type DeliveryChangeRow,
  type DeliveryCoordination,
  type DeliveryIntegration,
  type DeliveryVerificationChecks,
  type DrizzleDB,
  type ForgeClient,
  hasActiveAgentTurn,
  IneligibleCommitError,
  loadDeliveryState,
} from "./state";

export async function ensureCandidateReview(
  db: DrizzleDB,
  agent: AgentController,
  verificationChecks: DeliveryVerificationChecks,
  failedCorrections: (changeID: string) => Promise<number>,
  change: DeliveryChangeRow,
) {
  const [verification] = await db.execute<{ id: string }>(query`
    SELECT id FROM kabiro.verification
    WHERE change_id=${change.id} AND commit_sha=${change.commitSHA} AND state='succeeded'`);
  if (!verification || !(await verificationChecks.cleanupConfirmed(verification.id))) return;
  const inserted = await db.execute<{ id: string }>(query`
    INSERT INTO kabiro.candidate_review (id, verification_id, change_id, commit_sha, base_sha, created_by, focus_review_id)
    VALUES (${crypto.randomUUID()}::uuid, ${verification.id}::uuid, ${change.id}::uuid, ${change.commitSHA}, ${change.baseSHA}, ${change.userID}::uuid,
      (SELECT r.id FROM kabiro.candidate_review r JOIN kabiro.agent_turn t ON t.id=r.turn_id
       WHERE r.change_id=${change.id} AND r.commit_sha<>${change.commitSHA} AND r.state IN ('passed','changes-requested')
         AND t.state='completed' AND (r.state='passed' OR r.repair_prompted_at IS NOT NULL)
       ORDER BY r.created_at DESC, r.ordinal DESC LIMIT 1))
    ON CONFLICT (verification_id, ordinal) DO NOTHING RETURNING id`);
  if (inserted.length > 0) await notifyChangeById(db, change.id);

  const [review] = await db.execute<{
    id: string;
    turnID: string | null;
    state: string;
    result: unknown;
    repairCommandID: string;
    repaired: boolean;
    userID: string;
  }>(query`
    SELECT id, turn_id AS "turnID", state, result, repair_command_id AS "repairCommandID",
      repair_prompted_at IS NOT NULL AS repaired, created_by AS "userID"
    FROM kabiro.candidate_review
    WHERE verification_id=${verification.id} AND commit_sha=${change.commitSHA}
    ORDER BY ordinal DESC LIMIT 1`);
  if (!review) return;
  const [session] = await db.execute<{ state: string | null; stopping: boolean }>(
    query`SELECT session_state AS state, session_stop_pending AS stopping FROM kabiro.change WHERE id=${change.id}`,
  );
  if (
    session?.stopping ||
    (session?.state && session.state !== "committed") ||
    (await hasActiveAgentTurn(db, change.id))
  )
    return;
  if (!review.turnID) {
    if (!agent.review) throw new Error("Independent candidate review is not configured");
    await agent.review(change.id, review.id, review.userID);
    return;
  }
  if (review.state !== "changes-requested" || review.repaired) return;
  if ((await failedCorrections(change.id)) >= 3)
    throw new Error(
      "Automatic correction paused after three failed candidates. Review the findings and resume Build manually.",
    );
  const findings = candidateReviewResultInput
    .parse(review.result)
    .findings.filter((f) => f.severity === "blocking");
  await agent.prompt(
    change.id,
    [
      `Independent review of commit ${change.commitSHA} found these reproducible defects within the approved scope:`,
      ...findings.map(
        (f, i) =>
          `${i + 1}. ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}\n${f.explanation}\nReproduction: ${f.reproduction}`,
      ),
      "Add or extend regression coverage for each fixed defect where the existing test toolchain supports it. Do not replace failing checks with skipped or weaker tests.",
      "Fix these defects in the retained checkout, preserve unrelated human edits and run the relevant checks. Do not weaken tests, expand scope for cosmetic preferences, commit or push. Kabiro will submit the corrected candidate for new exact Verification and independent review.",
    ].join("\n\n"),
    change.userID,
    review.repairCommandID,
    true,
  );
  const [updatedRepair] = await db
    .update(candidateReview)
    .set({ repairPromptedAt: query`now()` })
    .where(and(eq(candidateReview.id, review.id), isNull(candidateReview.repairPromptedAt)))
    .returning({ id: candidateReview.id });
  if (updatedRepair) await notifyChangeById(db, change.id);
}

async function clearDeliveryWaitingSha(db: DrizzleDB, changeID: string, commitSHA?: string) {
  const cleared = await db.execute<{ id: string }>(query`
    UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', NULL::text)
    WHERE id=${changeID} AND state='active'
      ${commitSHA ? query`AND (meta->>'deliveryWaitingSha')=${commitSHA}::text` : query``}
    RETURNING id`);
  if (cleared.length > 0) await notifyChangeById(db, changeID);
}

export async function approveDelivery(
  deps: {
    database: Database;
    db: DrizzleDB;
    forge: ForgeClient;
    coordination: DeliveryCoordination;
    integration: DeliveryIntegration | undefined;
    reconcile: (changeID: string) => Promise<void>;
    access?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment">;
  },
  changeID: string,
  userID: string,
) {
  const { database, db, forge, coordination, integration, reconcile } = deps;
  const change = await loadDeliveryState(db, changeID);
  if (!change) throw new CommandError("not-found", "Change not found");
  await (deps.access
    ? deps.access.requireDevelopment(userID, change.projectID)
    : projectDevelopmentAuthorityIn(db, userID, change.projectID));
  if (!change.commitSHA)
    throw new CommandError("conflict", "Change has no delivered commit candidate");
  const commitSHA = change.commitSHA;
  if (integration) await clearDeliveryWaitingSha(db, changeID, commitSHA);
  if (integration && !(await coordination.claim(change.projectID, changeID)))
    throw new CommandError(
      "conflict",
      "Another Change or its Staging recovery owns Delivery. This candidate stays queued.",
    );
  const rejectIneligible = async (): Promise<never> => {
    if (integration) {
      await clearDeliveryWaitingSha(db, changeID);
      void reconcile(changeID);
    }
    throw new CommandError("conflict", "Current commit is not eligible for delivery");
  };
  const repository = forgeRepositoryFromURL(change.repositoryURL);
  const [pullRequest, base] = await Promise.all([
    forge.getPullRequest(repository, change.defaultBranch, change.branchName),
    forge.getDefaultBranch(repository),
  ]);
  if (!pullRequest || pullRequest.headSha !== commitSHA || base.headSha !== change.baseSHA)
    return rejectIneligible();
  const approvalID = crypto.randomUUID();
  const mergeID = crypto.randomUUID();
  try {
    await database.client.begin(async (sql) => {
      if (integration) {
        const [slot] = await sql<{ id: string }[]>`
          UPDATE kabiro.project SET delivery_queue_change_id=COALESCE(delivery_queue_change_id, ${changeID}), updated_at=now()
          WHERE id=${change.projectID} AND (delivery_queue_change_id IS NULL OR delivery_queue_change_id=${changeID})
          RETURNING id`;
        if (!slot)
          throw new CommandError(
            "conflict",
            "This candidate no longer owns the Project Delivery slot.",
          );
        await notifyInvalidation(sql, { projectId: change.projectID, scope: "lifecycle" });
      }
      const [lockedRow] = await sql<
        {
          deliveryApproval: DeliveryApprovalRecord | null;
          merge: { state?: string; approvalId?: string } | null;
        }[]
      >`
        SELECT delivery_approval AS "deliveryApproval", meta->'merge' AS merge
        FROM kabiro.change WHERE id=${changeID} FOR UPDATE`;
      const tx = drizzleTransaction(sql);
      const verification = assertReadyForDelivery(await loadDeliveryState(tx, changeID), {
        commitSHA,
        baseSHA: change.baseSHA,
      });
      const curApproval = lockedRow?.deliveryApproval ?? null;
      const existingApproval =
        curApproval &&
        curApproval.verificationId === verification.id &&
        curApproval.candidateReviewId === verification.reviewID &&
        curApproval.approvedBy === userID
          ? curApproval
          : null;
      const effectiveApprovalID = existingApproval?.id ?? approvalID;
      const curMerge = lockedRow?.merge ?? null;
      const shouldCreateMerge =
        !curMerge || (curMerge.state === "failed" && curMerge.approvalId !== effectiveApprovalID);
      await tx
        .update(changeTable)
        .set({
          state: "delivering",
          failure: null,
          version: query`${changeTable.version}+1`,
          ...(existingApproval
            ? {}
            : {
                deliveryApproval: {
                  id: approvalID,
                  verificationId: verification.id,
                  commitSha: verification.commitSHA,
                  approvedBy: userID,
                  approvedAt: new Date().toISOString(),
                  candidateReviewId: verification.reviewID,
                },
              }),
          ...(shouldCreateMerge
            ? {
                meta: query`${changeTable.meta} || jsonb_build_object('merge', ${JSON.stringify({
                  id: mergeID,
                  approvalId: effectiveApprovalID,
                  commitSha: verification.commitSHA,
                  baseSha: change.baseSHA,
                  pullRequestNumber: pullRequest.number,
                  mergeSha: null,
                  state: "pending",
                })}::jsonb)`,
              }
            : {}),
        })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "active")));
      await notifyChangeById(sql, changeID);
    });
  } catch (cause) {
    if (cause instanceof IneligibleCommitError) return rejectIneligible();
    throw cause;
  }
  void reconcile(changeID);
}
