import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql as query,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import { agentTurn, change as changeTable, runtimeAttempt, verification } from "#db/schema";

const CHANGE_VIEW_LIST_LIMIT = 200;

function latestDeliveryApprovalAt(
  changeRef: Pick<typeof changeTable, "deliveryApproval" | "meta">,
  verificationId: SQLWrapper,
  verificationCommitSha: SQLWrapper,
) {
  return query<Date | null>`CASE
    WHEN ${changeRef.deliveryApproval}->>'verificationId' = ${verificationId}::text
      AND (
        CASE WHEN ${changeRef.meta}->'merge'->>'commitSha' = ${verificationCommitSha}
          THEN ${changeRef.meta}->'merge'->>'approvalId' END IS NULL
        OR ${changeRef.deliveryApproval}->>'id' = ${changeRef.meta}->'merge'->>'approvalId'
      )
    THEN (${changeRef.deliveryApproval}->>'approvedAt')::timestamptz ELSE NULL END`;
}

export type ChangeView = {
  id: string;
  projectId: string;
  ticketId: string;
  approvedRequirementRevisionId: string;
  branchName: string;
  baseSha: string;
  headSha: string | null;
  state: string;
  version: number;
  runtimeAttemptId: string | null;
  failure: string | null;
  runtimeState: string | null;
  verificationState: string | null;
  buildTurnState: string | null;
  buildTurnPurpose?: string | null;
  implementationState: string | null;
  deliveryApprovedAt: string | null;
  mergeState: string | null;
  promotionState: string | null;
};

type Database = ReturnType<typeof createDatabase>;

function currentBuildTurn(db: Database["db"]) {
  // Latest turn for the change, suppressed when a confirmed human workspace
  // submission supersedes an older terminal implementation turn.
  const turn = db
    .select({
      turnState: query<string>`${agentTurn.state}`.as("turn_state"),
      turnInput: query<unknown>`${agentTurn.input}`.as("turn_input"),
      turnUpdatedAt: query<Date>`${agentTurn.updatedAt}`.as("turn_updated_at"),
    })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, changeTable.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("turn");
  const supersededByWorkspaceSubmission = and(
    query`${changeTable.meta}->>'commitSource' = 'workspace'`,
    query`${changeTable.meta}->'submission'->>'state' = 'succeeded'`,
    query`${changeTable.meta}->'submission'->>'commitSha' = ${changeTable.headSha}`,
    eq(changeTable.sessionState, "committed"),
    eq(changeTable.sessionStopPending, false),
    isNull(changeTable.cancelRequestedAt),
    ne(query<string>`${turn.turnInput}->>'kind'`, "change-review"),
    inArray(turn.turnState, ["completed", "failed", "stopped"]),
    lt(
      turn.turnUpdatedAt,
      query<Date>`(${changeTable.meta}->'submission'->>'createdAt')::timestamptz`,
    ),
  );
  return db
    .select({
      state: query<string | null>`CASE WHEN ${supersededByWorkspaceSubmission}
        THEN NULL ELSE ${turn.turnState}::text END`.as("build_turn_state"),
      purpose: query<string | null>`CASE WHEN ${supersededByWorkspaceSubmission}
        THEN NULL WHEN ${turn.turnInput}->>'kind' = 'change-review'
        THEN 'review' ELSE 'implementation' END`.as("build_turn_purpose"),
    })
    .from(turn)
    .as("build");
}

function changeViewQuery(db: Database["db"], filter?: SQL) {
  const build = currentBuildTurn(db);
  const verified = db
    .select({
      id: verification.id,
      state: verification.state,
      commitSha: verification.commitSha,
      runtimeAttemptId: verification.runtimeAttemptId,
    })
    .from(verification)
    .where(
      and(
        eq(verification.changeId, changeTable.id),
        eq(verification.commitSha, changeTable.headSha),
      ),
    )
    .orderBy(desc(verification.createdAt))
    .limit(1)
    .as("verification");
  const failedVerification = alias(runtimeAttempt, "failed_verification");
  return db
    .select({
      id: changeTable.id,
      projectId: changeTable.projectId,
      ticketId: changeTable.ticketId,
      approvedRequirementRevisionId: changeTable.approvedRequirementRevisionId,
      branchName: changeTable.branchName,
      baseSha: changeTable.baseSha,
      headSha: changeTable.headSha,
      state: changeTable.state,
      // Retain the existing Postgres.js bigint representation in this DTO.
      version: query<number>`${changeTable.version}`,
      runtimeAttemptId: changeTable.runtimeAttemptId,
      failure: changeTable.failure,
      runtimeState: runtimeAttempt.state,
      verificationState: query<string | null>`CASE WHEN ${isNotNull(failedVerification.id)}
        THEN 'failed' ELSE ${verified.state}::text END`,
      buildTurnState: build.state,
      buildTurnPurpose: build.purpose,
      implementationState: changeTable.sessionState,
      deliveryApprovedAt: query<string | null>`(${latestDeliveryApprovalAt(
        changeTable,
        verified.id,
        verified.commitSha,
      )})::text`,
      mergeState: query<string | null>`CASE
        WHEN ${changeTable.meta}->'merge'->>'commitSha' = ${verified.commitSha}
        THEN ${changeTable.meta}->'merge'->>'state' END`,
      promotionState: query<string | null>`${changeTable.stagingPromotion}->>'state'`,
    })
    .from(changeTable)
    .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
    .leftJoinLateral(build, query`true`)
    .leftJoinLateral(verified, query`true`)
    .leftJoin(
      failedVerification,
      and(
        eq(failedVerification.id, verified.runtimeAttemptId),
        inArray(verified.state, ["pending", "runner-starting", "running"]),
        or(
          eq(failedVerification.state, "failed"),
          and(eq(failedVerification.state, "stopped"), isNotNull(failedVerification.failure)),
        ),
      ),
    )
    .where(filter);
}

export async function getChangeView(
  database: Database,
  changeID: string,
): Promise<ChangeView | null> {
  const rows: ChangeView[] = await changeViewQuery(database.db, eq(changeTable.id, changeID));
  return rows[0] ?? null;
}

export async function listChangeViews(
  database: Database,
  projectID: string | undefined,
  _userID?: string,
): Promise<ChangeView[]> {
  const rows: ChangeView[] = await changeViewQuery(
    database.db,
    projectID === undefined || projectID === null
      ? undefined
      : eq(changeTable.projectId, projectID),
  )
    .orderBy(
      query`CASE WHEN ${changeTable.state} IN ('starting', 'active', 'cancelling', 'delivering') THEN 0 ELSE 1 END`,
      desc(changeTable.createdAt),
    )
    .limit(CHANGE_VIEW_LIST_LIMIT);
  return rows;
}
