import { and, eq, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import { candidateReview, change as changeTable, type DeliveryApprovalRecord } from "#db/schema";
import { candidateReviewResultInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import { submittedCandidate } from "../../agents/agent/api";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import {
  type AgentController,
  type Database,
  type DeliveryChangeRow,
  type DeliveryCoordination,
  type DeliveryIntegration,
  type DeliveryVerificationChecks,
  type DrizzleDB,
  type ForgeClient,
  hasActiveAgentTurn,
  hasOpenReviewThread,
  readDeliveryChange,
} from "./controller-projection";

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
  const updatedRepair = await db
    .update(candidateReview)
    .set({ repairPromptedAt: query`now()` })
    .where(and(eq(candidateReview.id, review.id), isNull(candidateReview.repairPromptedAt)))
    .returning({ id: candidateReview.id });
  if (updatedRepair.length > 0) await notifyChangeById(db, change.id);
}

export async function resumeDeliveryChecks(
  database: Database,
  changeID: string,
  userID: string,
  commandID: string,
  verificationID?: string,
  stopID?: string,
) {
  await database.client.begin(async (sql) => {
    const locked = await lockChangeIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, locked.projectID);
    const [recorded] = await sql<{ entry: { commandId?: string; userId?: string } | null }[]>`
      SELECT meta->'checksResumes' AS entry FROM kabiro.change WHERE id=${changeID}`;
    if (recorded?.entry?.commandId === commandID) {
      if (recorded.entry.userId !== userID)
        throw new CommandError("conflict", "Checks resume changed target");
      return;
    }
    const [candidate] = await sql<
      { state: string | null; stopping: boolean; submitted: boolean }[]
    >`
      SELECT change.session_state AS state, change.session_stop_pending AS stopping, ${submittedCandidate(sql)} AS submitted
      FROM kabiro.change change WHERE change.id=${changeID} AND change.session_state IS NOT NULL AND change.state='active'`;
    if (
      !locked.available ||
      !candidate?.submitted ||
      candidate.state !== "stopped" ||
      candidate.stopping
    )
      throw new CommandError(
        "conflict",
        "Resume checks only after Stop is confirmed and the current implementation is submitted",
      );
    const resumeEntry = JSON.stringify({
      commandId: commandID,
      userId: userID,
      ...(verificationID ? { verificationId: verificationID } : {}),
      ...(stopID ? { stopId: stopID } : {}),
    });
    await sql`
      UPDATE kabiro.change
      SET session_state='committed', session_updated_at=now(),
          meta=meta || jsonb_build_object('sessionLastError', NULL::text, 'checksResumes', ${resumeEntry}::jsonb)
      WHERE id=${changeID}`;
    await notifyChangeById(sql, changeID);
  });
}

export async function retryCandidateReview(
  database: Database,
  agent: AgentController,
  changeID: string,
  userID: string,
  commandID: string,
  previousReviewID: string,
) {
  if (!agent.review)
    throw new CommandError("unavailable", "Independent candidate review is not configured");
  await database.client.begin(async (sql) => {
    const locked = await lockChangeIn(sql, changeID);
    await projectAuthorityIn(sql, userID, locked.projectID);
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
    const [old] = await sql<{ changeID: string; userID: string; previousID: string | null }[]>`
      SELECT change_id AS "changeID", created_by AS "userID", supersedes_id AS "previousID"
      FROM kabiro.candidate_review WHERE id=${commandID}`;
    if (old) {
      if (old.changeID !== changeID || old.userID !== userID || old.previousID !== previousReviewID)
        throw new CommandError("conflict", "Review retry changed target");
      return;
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
    const changeEligible =
      change.state === "active" ||
      (["starting", "failed"].includes(change.state) &&
        ["stopped", "failed"].includes(change.runtimeState ?? ""));
    if (
      !changeEligible ||
      !previous ||
      previous.id !== previousReviewID ||
      active ||
      change.stopping ||
      !(previous.state === "incomplete" || ["failed", "stopped"].includes(previous.turnState ?? ""))
    )
      throw new CommandError(
        "conflict",
        "Resolve active, stale or uncertain work before retrying an incomplete review",
      );
    await sql`
      INSERT INTO kabiro.candidate_review (id, verification_id, ordinal, change_id, commit_sha, base_sha, created_by, supersedes_id, focus_review_id)
      VALUES (${commandID}::uuid, ${previous.verificationID}::uuid, ${previous.ordinal + 1}, ${changeID}::uuid,
        ${change.sha}, ${change.base}, ${userID}::uuid, ${previousReviewID}::uuid, ${previous.focusReviewID}::uuid)`;
    await notifyChangeById(sql, changeID);
  });
  await agent.review(changeID, commandID, userID);
}

class IneligibleCommitError extends Error {}

async function verifyChangeReadyForDeliveryIn(
  sql: DatabaseTransaction,
  params: { changeID: string; commitSHA: string; baseSHA: string },
): Promise<{ id: string; commitSHA: string; reviewID: string }> {
  const { changeID, commitSHA, baseSHA } = params;
  const [verified] = await sql<{ id: string; commitSHA: string; reviewID: string }[]>`
    SELECT v.id, v.commit_sha AS "commitSHA", r.id AS "reviewID"
    FROM kabiro.verification v
    JOIN kabiro.candidate_review r ON r.verification_id=v.id
    JOIN kabiro.agent_turn t ON t.id=r.turn_id
    WHERE v.change_id=${changeID} AND v.commit_sha=${commitSHA} AND v.state='succeeded'
      AND r.change_id=v.change_id AND r.commit_sha=v.commit_sha AND r.base_sha=${baseSHA}
      AND (r.state='passed' OR (r.state='incomplete' AND NOT EXISTS(
        SELECT 1 FROM jsonb_array_elements(COALESCE(r.result->'findings','[]'::jsonb)) f WHERE f->>'severity'='blocking')))
      AND t.state='completed'
      AND r.ordinal=(SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id=v.id)
    FOR SHARE OF r, v, t`;
  if (!verified) throw new IneligibleCommitError();
  const [current] = await sql<
    {
      state: string;
      sessionState: string | null;
      headSha: string | null;
      requirementsCurrent: boolean;
    }[]
  >`
    SELECT c.state, c.session_state AS "sessionState", c.head_sha AS "headSha",
      t.approved_requirement_revision_id=(SELECT id FROM kabiro.ticket_revision WHERE ticket_id=t.id AND kind='requirement' ORDER BY ordinal DESC LIMIT 1) AS "requirementsCurrent"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.approved_requirement_revision_id=c.approved_requirement_revision_id
    WHERE c.id=${changeID} AND t.trashed_at IS NULL`;
  if (current && !current.requirementsCurrent)
    throw new CommandError(
      "conflict",
      "Requirements changed. Verify and review the current approved scope before Delivery.",
    );
  const tx = drizzleTransaction(sql);
  if (await hasOpenReviewThread(tx, changeID))
    throw new CommandError("conflict", "Resolve the open review Threads before Delivery.");
  if (
    current?.state !== "active" ||
    (await hasActiveAgentTurn(tx, changeID)) ||
    (current.sessionState !== null && current.sessionState !== "committed") ||
    current.headSha !== verified.commitSHA
  )
    throw new CommandError(
      "conflict",
      "Wait for the current implementation to finish before delivery.",
    );
  return verified;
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
  const access = deps.access ?? createAccessController(database);
  const change = await readDeliveryChange(db, changeID);
  if (!change) throw new CommandError("not-found", "Change not found");
  await access.requireDevelopment(userID, change.projectID);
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
      await projectDevelopmentAuthorityIn(sql, userID, change.projectID);
      if (integration) {
        const reclaimed = await sql<{ id: string }[]>`
          UPDATE kabiro.project SET delivery_queue_change_id=${changeID}, updated_at=now()
          WHERE id=${change.projectID} AND delivery_queue_change_id IS NULL RETURNING id`;
        if (reclaimed.length > 0)
          await notifyInvalidation(sql, { projectId: change.projectID, scope: "lifecycle" });
        const [slot] = await sql<{ id: string }[]>`
          SELECT id FROM kabiro.project WHERE id=${change.projectID} AND delivery_queue_change_id=${changeID} FOR SHARE`;
        if (!slot)
          throw new CommandError(
            "conflict",
            "This candidate no longer owns the Project Delivery slot.",
          );
      }
      const [lockedRow] = await sql<
        {
          deliveryApproval: DeliveryApprovalRecord | null;
          merge: { state?: string; approvalId?: string } | null;
        }[]
      >`
        SELECT c.delivery_approval AS "deliveryApproval", c.meta->'merge' AS merge
        FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id WHERE c.id=${changeID} FOR UPDATE OF c, t`;
      const verification = await verifyChangeReadyForDeliveryIn(sql, {
        changeID,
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
      await drizzleTransaction(sql)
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
