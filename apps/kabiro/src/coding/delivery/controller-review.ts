import {
  and,
  desc,
  eq,
  exists,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  auditEvent,
  candidateReview,
  changeCommitOperation,
  change as changeTable,
  deliveryApproval,
  operation as operationTable,
  project,
  runtimeAttempt,
  ticket,
  verification as verificationTable,
} from "#db/schema";
import { candidateReviewResultInput } from "#domain/conversation/candidate-review";
import { forgeRepositoryFromURL } from "#forge/repository";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeWriterIn } from "../../platform/access/change-writer";
import { submittedCandidate } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import { monitoringCandidate } from "../../integrations/monitoring/api";
import { monitoringChangeAuthorityIn } from "../../integrations/monitoring/authority";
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
  recordPolicyCommand,
  replayPolicyCommand,
} from "./controller-projection";

type ApprovalTx = ReturnType<typeof drizzleTransaction>;

function eligibleReviewPredicate(
  sql: Database["client"] | DatabaseTransaction,
  allowHumanIncomplete: boolean,
) {
  return sql`(
    review.state = 'passed'
    OR (
      ${allowHumanIncomplete}::boolean
      AND review.state = 'incomplete'
      AND review.finding_source_id IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(review.result->'findings', '[]'::jsonb)) finding
        WHERE finding->>'severity' = 'blocking'
      )
    )
  )`;
}

function pendingReviewColumns() {
  // INSERT SELECT must supply every model column in model order. Reset the
  // fields omitted by the original insert to their native fresh-review defaults.
  return {
    ...getTableColumns(candidateReview),
    supersedesId: query<null>`NULL::uuid`.as("supersedes_id"),
    findingChecks: query<null>`NULL::jsonb`.as("finding_checks"),
    turnId: query<null>`NULL::uuid`.as("turn_id"),
    state: query<string>`'pending'::text`.as("state"),
    uiRequired: query<boolean>`false`.as("ui_required"),
    result: query<null>`NULL::jsonb`.as("result"),
    evidence: query<unknown[]>`'[]'::jsonb`.as("evidence"),
    repairCommandId: query<string>`gen_random_uuid()`.as("repair_command_id"),
    repairPromptedAt: query<null>`NULL::timestamptz`.as("repair_prompted_at"),
    createdAt: query<Date>`now()`.as("created_at"),
    completedAt: query<null>`NULL::timestamptz`.as("completed_at"),
  };
}

export async function ensureCandidateReview(
  db: DrizzleDB,
  agent: AgentController,
  verificationChecks: DeliveryVerificationChecks,
  failedCorrections: (changeID: string) => Promise<number>,
  change: DeliveryChangeRow,
) {
  const [verification] = await db
    .select({ id: verificationTable.id })
    .from(verificationTable)
    .where(
      and(
        eq(verificationTable.changeId, change.id),
        eq(verificationTable.commitSha, query`${change.commitSHA}`),
        eq(verificationTable.state, "succeeded"),
      ),
    );
  if (!verification || !(await verificationChecks.cleanupConfirmed(verification.id))) return;
  const focusReview = db
    .select({ id: candidateReview.id })
    .from(candidateReview)
    .innerJoin(agentTurn, eq(agentTurn.id, candidateReview.turnId))
    .where(
      and(
        eq(candidateReview.changeId, change.id),
        ne(candidateReview.commitSha, query`${change.commitSHA}`),
        inArray(candidateReview.state, ["passed", "changes-requested"]),
        eq(agentTurn.state, "completed"),
        or(eq(candidateReview.state, "passed"), isNotNull(candidateReview.repairPromptedAt)),
      ),
    )
    .orderBy(desc(candidateReview.createdAt), desc(candidateReview.ordinal))
    .limit(1);
  await db
    .insert(candidateReview)
    .values({
      id: crypto.randomUUID(),
      verificationId: verification.id,
      changeId: change.id,
      commitSha: query`${change.commitSHA}`,
      baseSha: change.baseSHA,
      createdBy: change.userID,
      focusReviewId: query<string | null>`(${focusReview})`,
    })
    .onConflictDoNothing({ target: [candidateReview.verificationId, candidateReview.ordinal] });
  const [review] = await db
    .select({
      id: candidateReview.id,
      turnID: candidateReview.turnId,
      state: candidateReview.state,
      result: candidateReview.result,
      repairCommandID: candidateReview.repairCommandId,
      repaired: query<boolean>`${candidateReview.repairPromptedAt} IS NOT NULL`,
      userID: candidateReview.createdBy,
      findingSourceID: candidateReview.findingSourceId,
    })
    .from(candidateReview)
    .where(
      and(
        eq(candidateReview.verificationId, verification.id),
        eq(candidateReview.commitSha, query`${change.commitSHA}`),
      ),
    )
    .orderBy(desc(candidateReview.ordinal))
    .limit(1);
  if (!review) return;
  const [session] = await db
    .select({ state: changeTable.sessionState, stopping: changeTable.sessionStopPending })
    .from(changeTable)
    .where(eq(changeTable.id, change.id));
  if (session?.stopping || (session?.state && session.state !== "committed")) return;
  if (await hasActiveAgentTurn(db, change.id)) return;
  if (!review.turnID) {
    if (!agent.review) throw new Error("Independent candidate review is not configured");
    await agent.review(change.id, review.id, review.userID);
    return;
  }
  if (review.state !== "changes-requested" || review.repaired) return;
  if (!review.findingSourceID) {
    // One fresh, batched check only when discovery proposes blockers. Its
    // separate row retains the original report and uses all existing lifecycle gates.
    const [created] = await db
      .insert(candidateReview)
      .select(
        db
          .select({
            ...pendingReviewColumns(),
            id: query<string>`${crypto.randomUUID()}::uuid`.as("id"),
            ordinal: query<number>`${candidateReview.ordinal}+1`.as("ordinal"),
            findingSourceId: candidateReview.id,
          })
          .from(candidateReview)
          .where(
            and(
              eq(candidateReview.id, review.id),
              exists(
                db
                  .select({ id: agentTurn.id })
                  .from(agentTurn)
                  .where(
                    and(eq(agentTurn.id, candidateReview.turnId), eq(agentTurn.state, "completed")),
                  ),
              ),
            ),
          ),
      )
      .onConflictDoNothing()
      .returning({ id: candidateReview.id });
    if (created)
      await ensureCandidateReview(db, agent, verificationChecks, failedCorrections, change);
    return;
  }
  if ((await failedCorrections(change.id)) >= 3)
    throw new Error(
      "Automatic correction paused after three failed candidates. Review the findings and resume Build manually.",
    );
  const result = candidateReviewResultInput.parse(review.result);
  const findings = result.findings.filter((finding) => finding.severity === "blocking");
  await agent.prompt(
    change.id,
    [
      `Independent review of commit ${change.commitSHA} found these reproducible defects within the approved scope:`,
      ...findings.map(
        (finding, index) =>
          `${index + 1}. ${finding.title}${finding.path ? ` (${finding.path}${finding.line ? `:${finding.line}` : ""})` : ""}\n${finding.explanation}\nReproduction: ${finding.reproduction}`,
      ),
      "Add or extend regression coverage for each fixed defect where the existing test toolchain supports it. Do not replace failing checks with skipped or weaker tests.",
      "Fix these defects in the retained checkout, preserve unrelated human edits and run the relevant checks. Do not weaken tests, expand scope for cosmetic preferences, commit or push. Kabiro will submit the corrected candidate for new exact Verification and independent review.",
    ].join("\n\n"),
    change.userID,
    review.repairCommandID,
    true,
  );
  await db
    .update(candidateReview)
    .set({ repairPromptedAt: query`now()` })
    .where(and(eq(candidateReview.id, review.id), isNull(candidateReview.repairPromptedAt)));
}

export async function resumeDeliveryChecks(
  database: Database,
  changeID: string,
  userID: string,
  commandID: string,
  verificationID: string,
  stopID: string,
) {
  await database.client.begin(async (sql) => {
    const writer = await lockChangeWriterIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, writer.projectID);
    const input = { changeID, verificationID, stopID };
    const scope = `checks-resume:${changeID}`;
    const tx = drizzleTransaction(sql);
    if (
      await replayPolicyCommand(tx, {
        commandID,
        scope,
        userID,
        input,
        conflictMessage: "Checks resume changed target",
      })
    )
      return;
    const [candidate] = await sql<
      { state: string | null; stopping: boolean; stopID: string | null; submitted: boolean }[]
    >`
      SELECT change.session_state AS state,change.session_stop_pending AS stopping,change.meta->>'sessionStopId' AS "stopID",
        ${submittedCandidate(sql)} AS submitted
      FROM kabiro.verification verification
      JOIN kabiro.change change ON change.id=verification.change_id
      JOIN LATERAL (
        SELECT id,commit_sha FROM kabiro.change_commit_operation
        WHERE change_id=change.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1
      ) commit ON commit.commit_sha=verification.commit_sha
      WHERE verification.id=${verificationID} AND change.id=${changeID}
        AND change.session_state IS NOT NULL
        AND verification.state<>'cancelled' AND change.state='active'`;
    if (
      !writer.available ||
      !["agent", "unassigned"].includes(writer.state) ||
      !candidate?.submitted ||
      candidate.state !== "stopped" ||
      candidate.stopping ||
      candidate.stopID !== stopID
    )
      throw new CommandError(
        "conflict",
        "Resume checks only after Stop is confirmed and the current implementation is submitted",
      );
    // Restore only the submitted candidate's delivery eligibility. No turn,
    // prompt, source edit or Stop confirmation is created or replayed here.
    await tx
      .update(changeTable)
      .set({
        sessionState: "committed",
        meta: query`${changeTable.meta} || jsonb_build_object('sessionLastError', NULL::text)`,
        sessionUpdatedAt: query`now()`,
      })
      .where(eq(changeTable.id, changeID));
    await recordPolicyCommand(tx, { commandID, scope, userID, input, result: {} });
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
    await lockChangeWriterIn(sql, changeID);
    const tx = drizzleTransaction(sql);
    const commit = tx
      .select({
        sha: changeCommitOperation.commitSha,
        base: query<string | null>`${changeCommitOperation.meta}->>'integrationBaseSha'`.as(
          "commit_base_sha",
        ),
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
    const [change] = await tx
      .select({
        projectID: changeTable.projectId,
        base: query<string>`COALESCE(${commit.base},${changeTable.baseSha})`,
        state: changeTable.state,
        runtimeState: runtimeAttempt.state,
        sha: commit.sha,
      })
      .from(changeTable)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
      .leftJoinLateral(commit, query`true`)
      .where(eq(changeTable.id, changeID));
    if (!change) throw new CommandError("not-found", "Change not found");
    await projectAuthorityIn(sql, userID, change.projectID);
    const [old] = await tx
      .select({
        changeID: candidateReview.changeId,
        userID: candidateReview.createdBy,
        previousID: candidateReview.supersedesId,
      })
      .from(candidateReview)
      .where(eq(candidateReview.id, commandID));
    if (old) {
      if (old.changeID !== changeID || old.userID !== userID || old.previousID !== previousReviewID)
        throw new CommandError("conflict", "Review retry changed target");
      return;
    }
    const [previous] = await tx
      .select({
        id: candidateReview.id,
        verificationID: candidateReview.verificationId,
        ordinal: candidateReview.ordinal,
        state: candidateReview.state,
        turnState: agentTurn.state,
      })
      .from(candidateReview)
      .leftJoin(agentTurn, eq(agentTurn.id, candidateReview.turnId))
      .innerJoin(verificationTable, eq(verificationTable.id, candidateReview.verificationId))
      .where(
        and(
          eq(candidateReview.changeId, changeID),
          eq(candidateReview.commitSha, query`${change.sha}`),
          eq(verificationTable.state, "succeeded"),
        ),
      )
      .orderBy(desc(candidateReview.ordinal))
      .limit(1);
    const [session] = await tx
      .select({ stopping: changeTable.sessionStopPending })
      .from(changeTable)
      .where(eq(changeTable.id, changeID));
    const active = await hasActiveAgentTurn(tx, changeID);
    if (
      !(
        change.state === "active" ||
        (["starting", "failed"].includes(change.state) &&
          ["stopped", "failed"].includes(change.runtimeState ?? ""))
      ) ||
      !previous ||
      previous.id !== previousReviewID ||
      active ||
      session?.stopping ||
      !(previous.state === "incomplete" || ["failed", "stopped"].includes(previous.turnState ?? ""))
    )
      throw new CommandError(
        "conflict",
        "Resolve active, stale or uncertain work before retrying an incomplete review",
      );
    await tx.insert(candidateReview).select(
      tx
        .select({
          ...pendingReviewColumns(),
          id: query<string>`${commandID}::uuid`.as("id"),
          verificationId: query<string>`${previous.verificationID}::uuid`.as("verification_id"),
          ordinal: query<number>`${previous.ordinal + 1}::integer`.as("ordinal"),
          changeId: query<string>`${changeID}::uuid`.as("change_id"),
          commitSha: query<string>`${change.sha}::text`.as("commit_sha"),
          baseSha: query<string>`${change.base}::text`.as("base_sha"),
          createdBy: query<string>`${userID}::uuid`.as("created_by"),
          supersedesId: query<string>`${previousReviewID}::uuid`.as("supersedes_id"),
        })
        .from(candidateReview)
        .where(eq(candidateReview.id, previousReviewID)),
    );
  });
  await agent.review(changeID, commandID, userID);
}

async function reclaimDeliveryQueueSlotIn(tx: ApprovalTx, projectID: string, changeID: string) {
  // A waiting reconciler may release our first claim during Forge reads.
  // Reclaim only a vacant slot, then keep it locked through admission.
  // Project-before-Change matches claim's lock order.
  await tx
    .update(project)
    .set({
      deliveryQueueChangeId: changeID,
      updatedAt: query`now()`,
    })
    .where(and(eq(project.id, projectID), isNull(project.deliveryQueueChangeId)));
  const [slot] = await tx
    .select({ projectId: project.id })
    .from(project)
    .where(and(eq(project.id, projectID), eq(project.deliveryQueueChangeId, changeID)))
    .for("share");
  if (!slot)
    throw new CommandError("conflict", "This candidate no longer owns the Project Delivery slot.");
}

async function verifyDelegatedDeliveryIn(
  database: Database,
  transaction: DatabaseTransaction,
  tx: ApprovalTx,
  params: {
    changeID: string;
    userID: string;
    monitoringIncidentID: string | undefined;
  },
) {
  const { changeID, userID, monitoringIncidentID } = params;
  const delegated = monitoringIncidentID
    ? await monitoringChangeAuthorityIn(database, transaction, changeID, monitoringIncidentID)
    : null;
  if (delegated && delegated.userId !== userID)
    throw new CommandError("forbidden", "Autofix must use its recorded Project delegation");
  if (delegated) {
    const [human] = await tx
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(eq(agentTurn.changeId, changeID), query`${agentTurn.input}->>'kind'='change-prompt'`),
      )
      .limit(1);
    const [writer] = await tx
      .select({ changeId: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.id, changeID),
          or(
            inArray(changeTable.writerState, ["human", "handoff"]),
            isNotNull(changeTable.writerUserId),
          ),
        ),
      );
    if (human || writer)
      throw new CommandError(
        "conflict",
        "A human took over this Change. Automatic Delivery is disabled.",
      );
  }
  return delegated;
}

async function verifyChangeReadyForDeliveryIn(
  transaction: DatabaseTransaction,
  tx: ApprovalTx,
  params: {
    changeID: string;
    baseSHA: string;
    verification: { id: string; commitSHA: string; reviewID: string };
    allowHumanIncomplete: boolean;
  },
) {
  const { changeID, baseSHA, verification, allowHumanIncomplete } = params;
  const [current] = await transaction<
    Array<{ state: string; requirementsCurrent: boolean }>
  >`SELECT change.state,ticket.approved_requirement_revision_id=(SELECT id FROM kabiro.requirement_revision
      WHERE ticket_id=ticket.id ORDER BY ordinal DESC LIMIT 1) AS "requirementsCurrent"
    FROM kabiro.change change
    JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
      AND ticket.requirement_approval_id = change.requirement_approval_id
    WHERE change.id = ${changeID} AND ticket.trashed_at IS NULL`;
  if (current && !current.requirementsCurrent)
    throw new CommandError(
      "conflict",
      "Requirements changed. Verify and review the current approved scope before Delivery.",
    );
  if (await hasOpenReviewThread(tx, changeID))
    throw new CommandError("conflict", "Resolve the open review Threads before Delivery.");
  const work = await hasActiveAgentTurn(tx, changeID);
  const [session] = await tx
    .select({ state: changeTable.sessionState })
    .from(changeTable)
    .where(eq(changeTable.id, changeID));
  const [commit] = await tx
    .select({ sha: changeCommitOperation.commitSha })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, changeID),
        eq(changeCommitOperation.state, "succeeded"),
      ),
    )
    .orderBy(desc(changeCommitOperation.sequence))
    .limit(1);
  const [review] = await transaction`
    SELECT review.id FROM kabiro.candidate_review review
    JOIN kabiro.verification verification ON verification.id=review.verification_id
    JOIN kabiro.agent_turn turn ON turn.id=review.turn_id
    WHERE review.id=${verification.reviewID} AND review.change_id=${changeID}
      AND review.commit_sha=${verification.commitSHA} AND review.base_sha=${baseSHA}
      AND ${eligibleReviewPredicate(transaction, allowHumanIncomplete)}
      AND turn.state='completed' AND verification.state='succeeded'
      AND review.ordinal=(SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id=verification.id)
    FOR SHARE OF review,verification,turn`;
  if (
    current?.state !== "active" ||
    work ||
    (session?.state !== null && session?.state !== undefined && session.state !== "committed") ||
    commit?.sha !== verification.commitSHA ||
    !review
  )
    throw new CommandError(
      "conflict",
      "Wait for the current implementation to finish before delivery.",
    );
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
  monitoringIncidentID?: string,
) {
  const { database, db, forge, coordination, integration, reconcile } = deps;
  const access = deps.access ?? createAccessController(database);
  const change = await readDeliveryChange(db, changeID);
  if (change) await access.requireDevelopment(userID, change.projectID);
  if (!change?.commitSHA)
    throw new CommandError("conflict", "Change has no delivered commit candidate");
  if (integration)
    await db
      .update(changeTable)
      .set({
        meta: query`${changeTable.meta} || jsonb_build_object('deliveryWaitingSha', NULL::text)`,
      })
      .where(
        and(
          eq(changeTable.id, changeID),
          eq(changeTable.state, "active"),
          query`(${changeTable.meta}->>'deliveryWaitingSha') = ${change.commitSHA}::text`,
        ),
      );
  if (integration && !(await coordination.claim(change.projectID, changeID)))
    throw new CommandError(
      "conflict",
      "Another Change or its Staging recovery owns Delivery. This candidate stays queued.",
    );
  if (monitoringIncidentID) {
    const delegated = await database.client.begin((sql) =>
      monitoringChangeAuthorityIn(database, sql, changeID, monitoringIncidentID),
    );
    if (delegated.userId !== userID)
      throw new CommandError("forbidden", "Autofix must use its recorded Project delegation");
  }
  const repository = forgeRepositoryFromURL(change.repositoryURL);
  const pullRequest = await forge.getPullRequest(
    repository,
    change.defaultBranch,
    change.branchName,
  );
  const base = await forge.getDefaultBranch(repository);
  const allowHumanIncomplete = !monitoringIncidentID;
  const verifications = await database.client<
    Array<{ id: string; actionRunID: string; commitSHA: string; reviewID: string }>
  >`
    SELECT verification.id,verification.action_run_id AS "actionRunID",verification.commit_sha AS "commitSHA",
      review.id AS "reviewID"
    FROM kabiro.verification verification
    JOIN kabiro.candidate_review review ON review.verification_id=verification.id
    JOIN kabiro.agent_turn turn ON turn.id=review.turn_id
    WHERE verification.change_id = ${changeID} AND verification.commit_sha = ${change.commitSHA}
      AND verification.state = 'succeeded'
      AND ${eligibleReviewPredicate(database.client, allowHumanIncomplete)}
      AND turn.state='completed'
      AND review.change_id=verification.change_id AND review.commit_sha=verification.commit_sha
      AND review.base_sha=${change.baseSHA}
      AND review.ordinal=(SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id=verification.id)
  `;
  const verification = verifications[0];
  if (
    !verification ||
    !pullRequest ||
    pullRequest.headSha !== verification.commitSHA ||
    base.headSha !== change.baseSHA
  ) {
    if (integration) {
      await db
        .update(changeTable)
        .set({
          meta: query`${changeTable.meta} || jsonb_build_object('deliveryWaitingSha', NULL::text)`,
        })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "active")));
      void reconcile(changeID);
    }
    throw new CommandError("conflict", "Current commit is not eligible for delivery");
  }
  const approvalID = crypto.randomUUID();
  const mergeID = crypto.randomUUID();
  const candidateDigest = monitoringIncidentID
    ? await monitoringCandidate(forge, repository, change.baseSHA, verification.commitSHA)
    : null;
  await database.client.begin(async (transaction) => {
    const tx = drizzleTransaction(transaction);
    await projectDevelopmentAuthorityIn(transaction, userID, change.projectID);
    if (integration) await reclaimDeliveryQueueSlotIn(tx, change.projectID, changeID);
    // Read scope only after the lock wait. A joined statement's earlier
    // snapshot cannot authorize Requirements committed while it waited.
    const lockedChange = alias(changeTable, "change");
    const lockedTicket = alias(ticket, "ticket");
    await tx
      .select({ id: lockedChange.id })
      .from(lockedChange)
      .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
      .where(eq(lockedChange.id, changeID))
      .for("update", { of: [lockedChange, lockedTicket] });
    const delegated = await verifyDelegatedDeliveryIn(database, transaction, tx, {
      changeID,
      userID,
      monitoringIncidentID,
    });
    await verifyChangeReadyForDeliveryIn(transaction, tx, {
      changeID,
      baseSHA: change.baseSHA,
      verification,
      allowHumanIncomplete,
    });
    await tx
      .insert(deliveryApproval)
      .values({
        id: approvalID,
        changeId: changeID,
        verificationId: verification.id,
        commitSha: verification.commitSHA,
        approvedBy: userID,
        candidateReviewId: verification.reviewID,
        monitoringIncidentId: monitoringIncidentID ?? null,
        monitoringPolicyId: delegated?.policyId ?? null,
      })
      .onConflictDoNothing();
    if (delegated && candidateDigest)
      await tx.insert(auditEvent).values({
        id: crypto.randomUUID(),
        kind: "monitoring.evidence",
        scopeType: "incident",
        scopeId: delegated.id,
        actorId: delegated.userId,
        payload: {
          kind: "delivery-candidate",
          digest: candidateDigest,
          path: null,
          commitSha: verification.commitSHA,
        },
      });
    await tx
      .insert(operationTable)
      .select(
        tx
          .select({
            id: query<string>`${mergeID}::uuid`.as("id"),
            kind: query<string>`'delivery.merge'::text`.as("kind"),
            scopeType: query<string>`'change'::text`.as("scope_type"),
            scopeId: query<string>`${changeID}::text`.as("scope_id"),
            idempotencyKey:
              query<string>`${`delivery.merge:change:${changeID}:merge:`} || ${deliveryApproval.id}::text`.as(
                "idempotency_key",
              ),
            activeKey: query<string>`${`delivery.merge:${changeID}`}::text`.as("active_key"),
            state: query<string>`'pending'::text`.as("state"),
            payload: query<Record<string, unknown>>`jsonb_build_object(
              'changeId', ${changeID}::text,
              'commitSha', ${verification.commitSHA}::text,
              'baseSha', ${change.baseSHA}::text,
              'pullRequestNumber', ${pullRequest.number}::bigint,
              'approvalId', ${deliveryApproval.id}::text
            )`.as("payload"),
            result: query<null>`NULL::jsonb`.as("result"),
            error: query<null>`NULL::text`.as("error"),
            createdBy: query<string>`${userID}::uuid`.as("created_by"),
            leaseOwner: query<null>`NULL::text`.as("lease_owner"),
            leaseExpiresAt: query<null>`NULL::timestamptz`.as("lease_expires_at"),
            createdAt: query<Date>`now()`.as("created_at"),
            updatedAt: query<Date>`now()`.as("updated_at"),
            completedAt: query<null>`NULL::timestamptz`.as("completed_at"),
          })
          .from(deliveryApproval)
          .where(
            and(
              eq(deliveryApproval.verificationId, verification.id),
              eq(deliveryApproval.candidateReviewId, verification.reviewID),
              eq(deliveryApproval.approvedBy, userID),
              query`${deliveryApproval.monitoringPolicyId} IS NOT DISTINCT FROM ${delegated?.policyId ?? null}::uuid`,
              notExists(
                tx
                  .select({ id: operationTable.id })
                  .from(operationTable)
                  .where(
                    and(
                      eq(operationTable.kind, "delivery.merge"),
                      eq(operationTable.scopeType, "change"),
                      eq(operationTable.scopeId, changeID),
                      eq(operationTable.state, "succeeded"),
                    ),
                  ),
              ),
            ),
          ),
      )
      .onConflictDoNothing();
    await tx
      .update(changeTable)
      .set({
        state: "delivering",
        failure: null,
        version: query`${changeTable.version}+1`,
      })
      .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "active")));
  });
  void reconcile(changeID);
}
