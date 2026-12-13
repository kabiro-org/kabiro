import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql as query,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import {
  accountAccess,
  agentTurn,
  change as changeTable,
  projectMembership,
  runtimeAttempt,
  verification,
} from "#db/schema";
import { currentPromotionSubquery, latestDeliveryApprovalAt } from "../delivery/api";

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
  const promotion = currentPromotionSubquery(db);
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
      promotionState: promotion.state,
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
    .leftJoin(promotion, eq(promotion.changeId, changeTable.id))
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
  userID: string,
): Promise<ChangeView[]> {
  const rows: ChangeView[] = await changeViewQuery(
    database.db,
    and(
      projectID === undefined || projectID === null
        ? undefined
        : eq(changeTable.projectId, projectID),
      or(
        exists(
          database.db
            .select({ userId: accountAccess.userId })
            .from(accountAccess)
            .where(
              and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)),
            ),
        ),
        exists(
          database.db
            .select({ userId: projectMembership.userId })
            .from(projectMembership)
            .where(
              and(
                eq(projectMembership.projectId, changeTable.projectId),
                eq(projectMembership.userId, userID),
              ),
            ),
        ),
      ),
    ),
  ).orderBy(desc(changeTable.createdAt));
  return rows;
}
