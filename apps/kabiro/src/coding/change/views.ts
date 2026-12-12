import {
  and,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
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
  developmentWorkspace,
  projectMembership,
  runtimeAttempt,
  verification,
} from "#db/schema";
import { currentPromotionSubquery } from "../delivery/api";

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
  branchState: string;
  branchHeadSha: string | null;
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
  // A confirmed human submission can supersede terminal Coding history, not
  // create a completed turn. Keep history and native/Stop identities untouched.
  // Select the latest turn first so newer work or review can never fall back
  // to an older, apparently successful input.
  // The retained Coding Session can own an earlier runtime of this Workspace.
  // A human Source submission does not rebind that native identity.
  const turn = db
    .select({
      id: agentTurn.id,
      state: agentTurn.state,
      input: agentTurn.input,
      createdAt: agentTurn.createdAt,
      updatedAt: agentTurn.updatedAt,
    })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, changeTable.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("turn");
  const codingRuntime = alias(runtimeAttempt, "coding_runtime");
  return db
    .select({
      state: turn.state,
      purpose: query<string>`CASE WHEN ${turn.input}->>'kind'='change-review'
        THEN 'review' ELSE 'implementation' END`.as("purpose"),
    })
    .from(turn)
    .where(
      notExists(
        db
          .select({ id: developmentWorkspace.id })
          .from(developmentWorkspace)
          .where(
            and(
              eq(
                developmentWorkspace.id,
                query<string>`(${changeTable.meta}->'submission'->>'workspaceId')::uuid`,
              ),
              eq(developmentWorkspace.changeId, changeTable.id),
              query`${changeTable.meta}->>'commitSource' = 'workspace'`,
              query`${changeTable.meta}->'submission'->>'state' = 'succeeded'`,
              query`${changeTable.meta}->'submission'->>'commitSha' = ${changeTable.headSha}`,
              query`(${changeTable.meta}->'submission'->>'completedAt') IS NOT NULL`,
              query`(${changeTable.meta}->'submission'->>'attemptId')::uuid = ${changeTable.runtimeAttemptId}`,
              exists(
                db
                  .select({ id: codingRuntime.id })
                  .from(codingRuntime)
                  .where(
                    and(
                      eq(codingRuntime.id, changeTable.sessionRuntimeAttemptId),
                      eq(codingRuntime.workspaceId, developmentWorkspace.id),
                      eq(codingRuntime.changeId, changeTable.id),
                    ),
                  ),
              ),
              eq(changeTable.sessionState, "committed"),
              eq(changeTable.sessionStopPending, false),
              query`(${changeTable.meta}->>'sessionActiveInboxId') IS NULL`,
              query`(${changeTable.meta}->>'sessionLastError') IS NULL`,
              or(
                isNull(changeTable.sessionActiveTurnId),
                eq(changeTable.sessionActiveTurnId, turn.id),
              ),
              or(
                query`(${changeTable.meta}->>'sessionStopTurnId') IS NULL`,
                query`(${changeTable.meta}->>'sessionStopTurnId')::uuid = ${turn.id}`,
              ),
              gte(
                changeTable.sessionUpdatedAt,
                query<Date>`(${changeTable.meta}->'submission'->>'completedAt')::timestamptz`,
              ),
              ne(query<string>`${turn.input}->>'kind'`, "change-review"),
              inArray(turn.state, ["completed", "failed", "stopped"]),
              lt(
                turn.createdAt,
                query<Date>`(${changeTable.meta}->'submission'->>'createdAt')::timestamptz`,
              ),
              lt(
                turn.updatedAt,
                query<Date>`(${changeTable.meta}->'submission'->>'createdAt')::timestamptz`,
              ),
              isNull(changeTable.cancelRequestedAt),
              notExists(
                db
                  .select({ id: agentTurn.id })
                  .from(agentTurn)
                  .where(
                    and(
                      eq(agentTurn.changeId, changeTable.id),
                      inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
                    ),
                  ),
              ),
            ),
          ),
      ),
    )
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
      branchState: query<string>`${changeTable.meta}->'branchCreate'->>'state'`,
      branchHeadSha: query<string | null>`${changeTable.meta}->'branchCreate'->>'observedHeadSha'`,
      runtimeState: runtimeAttempt.state,
      verificationState: query<string | null>`CASE WHEN ${isNotNull(failedVerification.id)}
        THEN 'failed' ELSE ${verified.state}::text END`,
      buildTurnState: build.state,
      buildTurnPurpose: build.purpose,
      implementationState: changeTable.sessionState,
      deliveryApprovedAt: query<string | null>`(
        SELECT ((el->>'approvedAt')::timestamptz)::text
        FROM jsonb_array_elements(${changeTable.deliveryApprovals}) AS el
        WHERE el->>'verificationId' = ${verified.id}::text
          AND (
            CASE WHEN ${changeTable.meta}->'merge'->>'commitSha' = ${verified.commitSha}
              THEN ${changeTable.meta}->'merge'->>'approvalId' END IS NULL
            OR el->>'id' = ${changeTable.meta}->'merge'->>'approvalId'
          )
        ORDER BY (el->>'approvedAt')::timestamptz DESC, (el->>'id')::uuid DESC
        LIMIT 1
      )`,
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
    .where(and(query`(${changeTable.meta}->'branchCreate'->>'state') IS NOT NULL`, filter));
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
