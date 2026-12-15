import { sql as query } from "drizzle-orm";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import { candidateReviewResultInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createAccessController } from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  type AgentController,
  assertReadyForDelivery,
  type Database,
  type DeliveryCoordination,
  type DeliveryIntegration,
  type DeliveryState,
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
  change: DeliveryState,
) {
  const [ver] = await db.execute<{ id: string }>(
    query`SELECT id FROM kabiro.verification WHERE change_id=${change.id} AND commit_sha=${change.commitSHA} AND state='succeeded'`,
  );
  if (!ver || !(await verificationChecks.cleanupConfirmed(ver.id))) return;
  const [inserted] = await db.execute<{ id: string }>(query`
    INSERT INTO kabiro.candidate_review (id, verification_id, change_id, commit_sha, base_sha, created_by, focus_review_id)
    VALUES (${crypto.randomUUID()}::uuid, ${ver.id}::uuid, ${change.id}::uuid, ${change.commitSHA}, ${change.baseSHA}, ${change.userID}::uuid,
      (SELECT r.id FROM kabiro.candidate_review r JOIN kabiro.agent_turn t ON t.id=r.turn_id
       WHERE r.change_id=${change.id} AND r.commit_sha<>${change.commitSHA} AND r.state IN ('passed','changes-requested')
         AND t.state='completed' AND (r.state='passed' OR r.repair_prompted_at IS NOT NULL)
       ORDER BY r.created_at DESC, r.ordinal DESC LIMIT 1))
    ON CONFLICT (verification_id, ordinal) DO NOTHING RETURNING id`);
  if (inserted) await notifyChangeById(db, change.id);

  const [review] = await db.execute<{
    id: string;
    turnID: string | null;
    state: string;
    result: unknown;
    repairCommandID: string;
    repaired: boolean;
    userID: string;
    sessionState: string | null;
    stopping: boolean;
  }>(query`
    SELECT r.id, r.turn_id AS "turnID", r.state, r.result, r.repair_command_id AS "repairCommandID",
      r.repair_prompted_at IS NOT NULL AS repaired, r.created_by AS "userID",
      c.session_state AS "sessionState", c.session_stop_pending AS stopping
    FROM kabiro.candidate_review r JOIN kabiro.change c ON c.id=r.change_id
    WHERE r.verification_id=${ver.id} AND r.commit_sha=${change.commitSHA} ORDER BY r.ordinal DESC LIMIT 1`);
  if (
    !review ||
    review.stopping ||
    (review.sessionState && review.sessionState !== "committed") ||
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
  const [updated] = await db.execute<{ id: string }>(
    query`UPDATE kabiro.candidate_review SET repair_prompted_at=now() WHERE id=${review.id} AND repair_prompted_at IS NULL RETURNING id`,
  );
  if (updated) await notifyChangeById(db, change.id);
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
  const change = await loadDeliveryState(database.client, changeID);
  if (!change) throw new CommandError("not-found", "Change not found");
  await (deps.access
    ? deps.access.requireDevelopment(userID, change.projectID)
    : projectDevelopmentAuthorityIn(db, userID, change.projectID));
  if (!change.commitSHA)
    throw new CommandError("conflict", "Change has no delivered commit candidate");
  const commitSHA = change.commitSHA;
  const clearWaiting = async (sha?: string) => {
    const [cleared] = await db.execute<{ id: string }>(query`
      UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', NULL::text)
      WHERE id=${changeID} AND state='active' ${sha ? query`AND (meta->>'deliveryWaitingSha')=${sha}::text` : query``} RETURNING id`);
    if (cleared) await notifyChangeById(db, changeID);
  };
  if (integration) {
    await clearWaiting(commitSHA);
    if (!(await coordination.claim(change.projectID, changeID)))
      throw new CommandError(
        "conflict",
        "Another Change or its Staging recovery owns Delivery. This candidate stays queued.",
      );
  }
  const rejectIneligible = async (): Promise<never> => {
    if (integration) {
      await clearWaiting();
      void reconcile(changeID);
    }
    throw new CommandError("conflict", "Current commit is not eligible for delivery");
  };
  const repo = forgeRepositoryFromURL(change.repositoryURL);
  const [pr, base] = await Promise.all([
    forge.getPullRequest(repo, change.defaultBranch, change.branchName),
    forge.getDefaultBranch(repo),
  ]);
  if (!pr || pr.headSha !== commitSHA || base.headSha !== change.baseSHA) return rejectIneligible();
  const [approvalID, mergeID] = [crypto.randomUUID(), crypto.randomUUID()];
  try {
    await database.client.begin(async (sql) => {
      if (integration) {
        const [slot] = await sql<{ id: string }[]>`
          UPDATE kabiro.project SET delivery_queue_change_id=COALESCE(delivery_queue_change_id, ${changeID}), updated_at=now()
          WHERE id=${change.projectID} AND (delivery_queue_change_id IS NULL OR delivery_queue_change_id=${changeID}) RETURNING id`;
        if (!slot)
          throw new CommandError(
            "conflict",
            "This candidate no longer owns the Project Delivery slot.",
          );
        await notifyInvalidation(sql, { projectId: change.projectID, scope: "lifecycle" });
      }
      const fresh = await loadDeliveryState(sql, changeID);
      const ver = assertReadyForDelivery(fresh, { commitSHA, baseSHA: change.baseSHA });
      const cur = fresh?.deliveryApproval ?? null;
      const reuse =
        cur &&
        cur.verificationId === ver.id &&
        cur.candidateReviewId === ver.reviewID &&
        cur.approvedBy === userID
          ? cur
          : null;
      const effApprovalID = reuse?.id ?? approvalID;
      const needMerge =
        !fresh?.mergeState ||
        (fresh.mergeState === "failed" && fresh.mergeApprovalID !== effApprovalID);
      const approvalJson = reuse
        ? null
        : JSON.stringify({
            id: approvalID,
            verificationId: ver.id,
            commitSha: ver.commitSHA,
            approvedBy: userID,
            approvedAt: new Date().toISOString(),
            candidateReviewId: ver.reviewID,
          });
      const mergeJson = needMerge
        ? JSON.stringify({
            id: mergeID,
            approvalId: effApprovalID,
            commitSha: ver.commitSHA,
            baseSha: change.baseSHA,
            pullRequestNumber: pr.number,
            mergeSha: null,
            state: "pending",
          })
        : null;
      const [transitioned] = await sql<{ id: string }[]>`
        UPDATE kabiro.change
        SET state='delivering', failure=NULL, version=version+1,
            delivery_approval=COALESCE(${approvalJson}::jsonb, delivery_approval),
            meta=CASE WHEN ${mergeJson}::jsonb IS NOT NULL THEN meta || jsonb_build_object('merge', ${mergeJson}::jsonb) ELSE meta END
        WHERE id=${changeID} AND state='active' RETURNING id`;
      if (!transitioned)
        throw new CommandError(
          "conflict",
          "Wait for the current implementation to finish before delivery.",
        );
      await notifyChangeById(sql, changeID);
    });
  } catch (cause) {
    if (cause instanceof IneligibleCommitError) return rejectIneligible();
    throw cause;
  }
  void reconcile(changeID);
}
