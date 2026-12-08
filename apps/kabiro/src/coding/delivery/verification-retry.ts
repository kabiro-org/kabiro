import { eq, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { verification } from "#db/schema";
import { verificationDiagnosisInput } from "#domain/conversation/verification";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeWriterIn } from "../../platform/access/change-writer";
import { submittedCandidate } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import { recordPolicyCommand, replayPolicyCommand } from "./controller-projection";

// Retry only a queued workflow whose environment failed before accepting work.
// Forgejo still owns the original run; this does not retry executed checks.
export async function retryVerificationBootstrap(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  commandID: string,
  verificationID: string,
  runtimeAttemptID: string,
) {
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const writer = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
    const scope = `checks-bootstrap-retry:${changeID}`;
    const input = { changeID, verificationID, runtimeAttemptID };
    if (
      await replayPolicyCommand(db, {
        commandID,
        scope,
        userID,
        input,
        conflictMessage: "Checks retry changed target",
      })
    )
      return false;
    const [candidate] = await sql<
      {
        diagnosis: unknown;
        summary: string | null;
        actionRunID: string;
        completedAt: Date;
      }[]
    >`SELECT NULLIF(verification.meta->'diagnosis', 'null'::jsonb) AS diagnosis,verification.summary,
        verification.action_run_id AS "actionRunID",verification.completed_at AS "completedAt"
      FROM kabiro.verification verification
      JOIN kabiro.change change ON change.id=verification.change_id
      JOIN LATERAL (
        SELECT id,commit_sha FROM kabiro.change_commit_operation
        WHERE change_id=change.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1
      ) commit ON commit.commit_sha=verification.commit_sha
      JOIN kabiro.runtime_attempt attempt ON attempt.id=verification.runtime_attempt_id
        AND attempt.verification_id=verification.id AND attempt.state='stopped'
      WHERE verification.id=${verificationID} AND change.id=${changeID}
        AND change.state='active'
        AND (change.session_state IS NULL OR (change.session_state='committed' AND NOT change.session_stop_pending))
        AND ${submittedCandidate(sql)}
        AND verification.state='failed' AND verification.runtime_attempt_id=${runtimeAttemptID}
        AND (verification.meta->>'runnerId') IS NULL AND verification.action_run_id IS NOT NULL
        AND (verification.meta->>'repairPromptedAt') IS NULL AND verification.completed_at IS NOT NULL
        AND attempt.deleted_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback WHERE change_id=change.id
          AND kind='thread' AND state<>'resolved')
      FOR UPDATE OF verification`;
    const diagnosis = verificationDiagnosisInput.safeParse(candidate?.diagnosis);
    if (
      !writer.available ||
      !["agent", "unassigned"].includes(writer.state) ||
      !candidate ||
      !diagnosis.success ||
      diagnosis.data.kind !== "execution-failed" ||
      diagnosis.data.runtimeAttemptId !== runtimeAttemptID ||
      diagnosis.data.jobs.length !== 0
    )
      throw new CommandError(
        "conflict",
        "Retry checks only after the failed queued environment is cleaned up and the current implementation is submitted",
      );
    // Keep the failed outcome and its exact Runtime identity with the explicit
    // decision before releasing the Verification's pending bootstrap reference.
    await recordPolicyCommand(db, {
      commandID,
      scope,
      userID,
      input,
      result: {
        verificationID,
        runtimeAttemptID,
        actionRunID: candidate.actionRunID,
        state: "failed",
        summary: candidate.summary,
        diagnosis: diagnosis.data,
        completedAt: candidate.completedAt,
      },
    });
    await db
      .update(verification)
      .set({
        state: "pending",
        runtimeAttemptId: null,
        summary: null,
        meta: query`${verification.meta} || jsonb_build_object(
          'runnerUuid', NULL::text,
          'runnerToken', NULL::text,
          'diagnosis', NULL::jsonb
        )`,
        completedAt: null,
        updatedAt: query`now()`,
      })
      .where(eq(verification.id, verificationID));
    return true;
  });
}
