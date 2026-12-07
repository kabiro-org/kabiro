import {
  and,
  count,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import type { Sql, TransactionSql } from "postgres";
import { drizzleTransaction } from "#db/client";
import {
  accountAccess,
  auditEvent,
  learningCase as caseRecord,
  learningReview,
  projectMembership,
} from "#db/schema";
import {
  learningReviewNowCommand,
  learningReviewWindowMs,
  legacyWikiCallPattern,
} from "#domain/conversation/learning";
import { CommandError } from "../command-error";
import { learningAuthorityIn } from "./authority";
import {
  advisoryLock,
  type LearningDatabase,
  ownerPredicate,
  recordLearningCommand,
  replayLearningCommand,
} from "./command-ledger";

export type ReviewRequest = {
  id: string;
  actorId: string;
  projectId: string;
  ownerId: string | null;
  developerOnly: boolean;
  cases: number;
  requestedAt: Date;
};

// A request is pending until its visibility group starts a work review after it, or an hour
// passes. Calibration never consumes it, so a request survives the judge's first check.
export function pendingReviewRequests(
  sql: Sql | TransactionSql,
  scope: { projectId: string; ownerId: string | null } | null = null,
) {
  const db = drizzleTransaction(sql);
  const projectId = typedSQL<string>`(${auditEvent.payload}->'input'->>'projectId')::uuid`;
  const ownerId = typedSQL<
    string | null
  >`case when ${auditEvent.payload}->'input'->>'scope'='personal' then ${auditEvent.actorId} end`;
  const developerOnly = typedSQL<boolean>`(${auditEvent.payload}->'input'->>'developerOnly')::boolean`;
  return db
    .select({
      id: auditEvent.id,
      actorId: auditEvent.actorId,
      projectId,
      ownerId,
      developerOnly,
      cases: typedSQL<number>`(${auditEvent.payload}->'input'->>'cases')::int`,
      requestedAt: auditEvent.createdAt,
    })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.kind, "learning.command"),
        eq(auditEvent.scopeType, "learning"),
        scope ? eq(auditEvent.scopeId, scope.projectId) : undefined,
        eq(typedSQL<string>`${auditEvent.payload}->'input'->>'kind'`, "review-now"),
        gt(
          auditEvent.createdAt,
          typedSQL`now()-make_interval(secs=>${learningReviewWindowMs / 1000})`,
        ),
        scope ? eq(projectId, scope.projectId) : undefined,
        scope ? typedSQL`${ownerId} is not distinct from ${scope.ownerId}::uuid` : undefined,
        notExists(
          db
            .select({ id: learningReview.id })
            .from(learningReview)
            .where(
              and(
                eq(learningReview.kind, "work"),
                eq(learningReview.projectId, projectId),
                typedSQL`${learningReview.ownerId} is not distinct from ${ownerId}`,
                eq(learningReview.developerOnly, developerOnly),
                gt(learningReview.createdAt, auditEvent.createdAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(auditEvent.createdAt)
    .limit(8);
}

export async function requestReviewNow(database: LearningDatabase, userId: string, raw: unknown) {
  const input = learningReviewNowCommand.parse(raw);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const ownerId = input.scope === "personal" ? userId : null;
    const group = { projectId: input.projectId, ownerId, developerOnly: input.developerOnly };
    // Spending Planning-model calls on shared work needs a current Project manager.
    // Private work needs only its owner, plus Developer access when required.
    await learningAuthorityIn(sql, userId, {
      ...group,
      managerOnly: input.scope === "project",
    });
    const existing = await replayLearningCommand(sql, input.commandId, userId, input);
    if (existing) return existing.result;
    await advisoryLock(
      db,
      `learning:${input.projectId}:${ownerId ?? "project"}:${input.developerOnly}`,
    );
    const [busy] = await db
      .select({ id: learningReview.id })
      .from(learningReview)
      .where(
        and(
          eq(learningReview.projectId, input.projectId),
          ownerPredicate(learningReview.ownerId, ownerId),
          eq(learningReview.developerOnly, input.developerOnly),
          eq(learningReview.state, "running"),
        ),
      );
    if (busy) throw new CommandError("conflict", "A review of this work is already running.");
    if (
      (await pendingReviewRequests(sql, { projectId: input.projectId, ownerId })).some(
        (item) => item.developerOnly === input.developerOnly,
      )
    )
      throw new CommandError("conflict", "A review of this work is already requested.");
    const limited = db
      .select({ id: caseRecord.id })
      .from(caseRecord)
      .where(
        and(
          eq(caseRecord.projectId, input.projectId),
          ownerPredicate(caseRecord.ownerId, ownerId),
          eq(caseRecord.developerOnly, input.developerOnly),
          eq(caseRecord.selected, true),
          isNull(caseRecord.batchId),
          typedSQL`NOT(${caseRecord.activity}='wiki' AND ${caseRecord.id} ~ ${legacyWikiCallPattern})`,
          or(
            ne(caseRecord.activity, "setup"),
            exists(
              db
                .select({ userId: projectMembership.userId })
                .from(projectMembership)
                .where(
                  and(
                    eq(projectMembership.projectId, caseRecord.projectId),
                    eq(projectMembership.userId, caseRecord.reviewerId),
                    eq(projectMembership.manageProject, true),
                  ),
                ),
            ),
            exists(
              db
                .select({ userId: accountAccess.userId })
                .from(accountAccess)
                .where(
                  and(
                    eq(accountAccess.userId, caseRecord.reviewerId),
                    isNotNull(accountAccess.administratorSince),
                  ),
                ),
            ),
          ),
        ),
      )
      .limit(input.cases)
      .as("limited");
    const [eligible] = await db.select({ count: count() }).from(limited);
    if (!eligible?.count)
      throw new CommandError("conflict", "No selected case is waiting for a review.");
    const result = { cases: Math.min(eligible.count, input.cases) };
    await recordLearningCommand(db, input.commandId, input.projectId, userId, input, result);
    return result;
  });
}
