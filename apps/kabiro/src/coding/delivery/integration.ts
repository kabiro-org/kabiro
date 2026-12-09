import {
  and,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  operation as operationTable,
  project,
  requirementRevision,
  reviewFeedback,
  runtimeAttempt,
  ticket,
} from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import { projectAuthorityIn } from "../../platform/access/authority";
import { lockChangeWriterIn } from "../../platform/access/change-writer";
import type { createAgentController } from "../../agents/agent/api";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { type RuntimeHub, RuntimeParentOperationError } from "../runtime/api";
import { currentPromotionSubquery } from "./controller-projection";

export function createDeliveryCoordination(database: ReturnType<typeof createDatabase>) {
  // Both queue operations retain the same unsettled merge/promotion fence.
  const mergeOp = alias(operationTable, "merge_op");
  const unsettledPromotionFor = (
    op: typeof operationTable | typeof mergeOp,
    promotionState: ReturnType<typeof currentPromotionSubquery>["state"],
  ) =>
    and(
      eq(op.kind, "delivery.merge"),
      eq(op.scopeType, "change"),
      ne(op.state, "failed"),
      or(ne(op.state, "succeeded"), isNull(promotionState), ne(promotionState, "succeeded")),
    );
  return {
    async claim(projectID: string, changeID: string) {
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [slot] = await db
          .select({ changeID: project.deliveryQueueChangeId })
          .from(project)
          .where(eq(project.id, projectID))
          .for("update");
        if (!slot) return false;
        const currentPromotion = currentPromotionSubquery(db);
        const [promotion] = await db
          .select({ changeID: change.id })
          .from(operationTable)
          .innerJoin(change, eq(query<string>`${change.id}::text`, operationTable.scopeId))
          .leftJoin(currentPromotion, eq(currentPromotion.changeId, change.id))
          .where(
            and(
              eq(change.projectId, projectID),
              unsettledPromotionFor(operationTable, currentPromotion.state),
            ),
          )
          .orderBy(operationTable.id)
          .limit(1);
        if (promotion && promotion.changeID !== changeID) return false;
        if (slot.changeID && slot.changeID !== changeID) {
          const [blocked] = await db
            .select({ id: change.id })
            .from(change)
            .innerJoin(ticket, eq(ticket.id, change.ticketId))
            .leftJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
            .where(
              and(
                eq(change.id, slot.changeID),
                or(
                  inArray(change.state, ["cancelled", "cancelling", "failed", "delivered"]),
                  isNotNull(ticket.trashedAt),
                  eq(
                    query<string | null>`${change.meta}->>'deliveryWaitingSha'`,
                    db
                      .select({ sha: changeCommitOperation.commitSha })
                      .from(changeCommitOperation)
                      .where(
                        and(
                          eq(changeCommitOperation.changeId, change.id),
                          eq(changeCommitOperation.state, "succeeded"),
                        ),
                      )
                      .orderBy(desc(changeCommitOperation.sequence))
                      .limit(1),
                  ),
                  eq(change.sessionStopPending, true),
                  inArray(change.sessionState, ["failed", "stopped", "waiting"]),
                  and(
                    inArray(change.sessionState, ["starting", "working"]),
                    query`${agentTurn.authority}->'review' IS NULL`,
                  ),
                  inArray(change.writerState, ["human", "handoff"]),
                  exists(
                    db
                      .select({ id: reviewFeedback.id })
                      .from(reviewFeedback)
                      .where(
                        and(
                          eq(reviewFeedback.changeId, change.id),
                          eq(reviewFeedback.kind, "thread"),
                          ne(reviewFeedback.state, "resolved"),
                        ),
                      ),
                  ),
                ),
              ),
            );
          if (!blocked) return false;
        }
        await db
          .update(project)
          .set({
            deliveryQueueChangeId: changeID,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(project.id, projectID),
              query`${project.deliveryQueueChangeId} IS DISTINCT FROM ${changeID}`,
            ),
          );
        return true;
      });
    },
    async release(changeID: string) {
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [slot] = await db
          .select({ projectID: project.id })
          .from(project)
          .where(eq(project.deliveryQueueChangeId, changeID))
          .for("update");
        if (!slot) return;
        // A concurrent approval can persist its merge intent while this waits.
        // Check that intent in a fresh statement after acquiring the slot.
        const currentPromotion = currentPromotionSubquery(db);
        await db
          .update(project)
          .set({
            deliveryQueueChangeId: null,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(project.id, slot.projectID),
              eq(project.deliveryQueueChangeId, changeID),
              notExists(
                db
                  .select({ id: mergeOp.id })
                  .from(mergeOp)
                  .leftJoin(
                    currentPromotion,
                    eq(query<string>`${currentPromotion.changeId}::text`, mergeOp.scopeId),
                  )
                  .where(
                    and(
                      eq(mergeOp.scopeId, changeID),
                      unsettledPromotionFor(mergeOp, currentPromotion.state),
                    ),
                  ),
              ),
            ),
          );
      });
    },
  };
}

type Operation = {
  id: string;
  changeID: string;
  attemptID: string;
  parent: string;
  base: string;
  branch: string;
  message: string;
  state: string;
  sha: string | null;
  error: string | null;
  userID: string;
  repository: string;
};

// Integration uses the existing checkout and Kabiro commit/push protocol.
// Only an observed Git conflict enters the retained implementation Session.
export function createChangeIntegration(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  agent: {
    prompt(
      ...args: Parameters<ReturnType<typeof createAgentController>["prompt"]>
    ): Promise<unknown>;
  },
  runtime: { startPersisted(id: string, userID: string): Promise<unknown> },
) {
  async function operation(changeID: string) {
    const [row] = await database.db
      .select({
        id: changeCommitOperation.id,
        changeID: changeCommitOperation.changeId,
        attemptID: changeCommitOperation.runtimeAttemptId,
        parent: query<string>`coalesce(${changeCommitOperation.meta}->>'expectedParentSha', '')`,
        base: query<string>`${changeCommitOperation.meta}->>'integrationBaseSha'`,
        branch: query<string>`coalesce(${changeCommitOperation.meta}->>'branchName', '')`,
        message: query<string>`coalesce(${changeCommitOperation.meta}->>'commitMessage', '')`,
        state: changeCommitOperation.state,
        sha: changeCommitOperation.commitSha,
        error: query<string | null>`${changeCommitOperation.meta}->>'lastError'`,
        userID: changeCommitOperation.createdBy,
        repository: project.repositoryUrl,
      })
      .from(changeCommitOperation)
      .innerJoin(change, eq(change.id, changeCommitOperation.changeId))
      .innerJoin(project, eq(project.id, change.projectId))
      .where(
        and(
          eq(changeCommitOperation.changeId, changeID),
          eq(changeCommitOperation.source, "integration"),
        ),
      )
      .orderBy(desc(changeCommitOperation.sequence))
      .limit(1);
    return row;
  }
  async function send(
    op: Operation,
    action: "git-prepare-integration" | "git-observe-commit" | "git-push",
  ) {
    const currentAttempt = alias(runtimeAttempt, "current");
    const originalAttempt = alias(runtimeAttempt, "original");
    const [current] = await database.db
      .select({
        id: currentAttempt.id,
        nativeIntent: query<unknown>`NULLIF(${currentAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(change)
      .innerJoin(currentAttempt, eq(currentAttempt.id, change.runtimeAttemptId))
      .innerJoin(originalAttempt, eq(originalAttempt.id, op.attemptID))
      .where(
        and(
          eq(change.id, op.changeID),
          eq(currentAttempt.state, "ready"),
          eq(originalAttempt.workspaceId, currentAttempt.workspaceId),
          isNull(currentAttempt.stopIntendedAt),
          isNotNull(currentAttempt.atespace),
          isNull(currentAttempt.deleteIntendedAt),
          isNull(currentAttempt.deletedAt),
        ),
      );
    if (!current)
      throw new CommandError("unavailable", "The Ticket Workspace is not ready for integration.");
    const repositoryURL = substrateRepositoryCloneURL(op.repository, current.nativeIntent);
    return hub.parentOperation(
      current.id,
      {
        operationId: op.id,
        action,
        expectedSha: op.parent,
        mergeParentSha: op.base,
        commitMessage: op.message,
        authorName: "Kabiro",
        authorEmail: "kabiro@localhost",
        repositoryURL,
        branch: op.branch,
        commitSha: op.sha ?? "",
        username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
        password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
      },
      async (forward) => {
        await database.client.begin(async (sql) => {
          const writer = await lockChangeWriterIn(sql, op.changeID);
          await projectAuthorityIn(sql, op.userID, writer.projectID);
          const db = drizzleTransaction(sql);
          const [valid] = await db
            .select({
              id: changeCommitOperation.id,
              repository: project.repositoryUrl,
              nativeIntent: query<unknown>`NULLIF(${currentAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
            })
            .from(changeCommitOperation)
            .innerJoin(change, eq(change.id, changeCommitOperation.changeId))
            .innerJoin(project, eq(project.id, change.projectId))
            .innerJoin(
              ticket,
              and(
                eq(ticket.id, change.ticketId),
                eq(ticket.requirementApprovalId, change.requirementApprovalId),
              ),
            )
            .innerJoin(currentAttempt, eq(currentAttempt.id, change.runtimeAttemptId))
            .innerJoin(
              originalAttempt,
              eq(originalAttempt.id, changeCommitOperation.runtimeAttemptId),
            )
            .where(
              and(
                eq(project.deliveryQueueChangeId, change.id),
                eq(changeCommitOperation.id, op.id),
                eq(changeCommitOperation.source, "integration"),
                eq(query<string>`${changeCommitOperation.meta}->>'expectedParentSha'`, op.parent),
                eq(query<string>`${changeCommitOperation.meta}->>'integrationBaseSha'`, op.base),
                query`COALESCE((${changeCommitOperation.meta}->>'isMerge')::boolean, false)`,
                eq(
                  changeCommitOperation.state,
                  action === "git-push" ? "push-intended" : "commit-intended",
                ),
                action === "git-push"
                  ? eq(changeCommitOperation.commitSha, query`${op.sha}`)
                  : undefined,
                eq(change.state, "active"),
                isNull(change.cancelRequestedAt),
                isNull(ticket.trashedAt),
                eq(change.sessionState, "committed"),
                eq(change.sessionStopPending, false),
                eq(currentAttempt.id, current.id),
                eq(currentAttempt.state, "ready"),
                eq(currentAttempt.workspaceId, originalAttempt.workspaceId),
                isNull(currentAttempt.stopIntendedAt),
                isNotNull(currentAttempt.atespace),
                isNull(currentAttempt.deleteIntendedAt),
                isNull(currentAttempt.deletedAt),
                eq(
                  ticket.approvedRequirementRevisionId,
                  db
                    .select({ id: requirementRevision.id })
                    .from(requirementRevision)
                    .where(eq(requirementRevision.ticketId, ticket.id))
                    .orderBy(desc(requirementRevision.ordinal))
                    .limit(1),
                ),
                notExists(
                  db
                    .select({ id: agentTurn.id })
                    .from(agentTurn)
                    .where(
                      and(
                        eq(agentTurn.changeId, change.id),
                        inArray(agentTurn.state, [
                          "pending",
                          "dispatching",
                          "running",
                          "uncertain",
                        ]),
                      ),
                    ),
                ),
              ),
            )
            // PostgreSQL's OF list takes unqualified relation identifiers.
            .for("share", { of: [currentAttempt, alias(project, "project")] });
          if (!valid || !writer.available || writer.state !== "agent")
            throw new CommandError(
              "conflict",
              "Integration writing authority changed before dispatch.",
            );
          const destination = substrateRepositoryCloneURL(valid.repository, valid.nativeIntent);
          if (destination !== repositoryURL)
            throw new CommandError("conflict", "Integration destination changed before dispatch.");
          forward();
        });
      },
    );
  }
  async function laterSucceededCommit(changeID: string, operationID: string) {
    const previous = alias(changeCommitOperation, "previous");
    const [later] = await database.db
      .select({ id: changeCommitOperation.id })
      .from(changeCommitOperation)
      .where(
        and(
          eq(changeCommitOperation.changeId, changeID),
          gt(
            changeCommitOperation.sequence,
            database.db
              .select({ sequence: previous.sequence })
              .from(previous)
              .where(eq(previous.id, operationID)),
          ),
          eq(changeCommitOperation.state, "succeeded"),
        ),
      )
      .limit(1);
    return later;
  }
  async function handleFailedOperation(changeID: string, op: Operation): Promise<boolean> {
    if (op.state !== "failed") return false;
    const later = await laterSucceededCommit(changeID, op.id);
    if (later) return false;
    if (op.error === "integration has conflicts") {
      await agent.prompt(
        changeID,
        [
          `Kabiro started integration of exact main commit ${op.base} into candidate ${op.parent}. Git reported conflicts.`,
          "The existing Ticket checkout retains this exact merge. Resolve only where both approved intentions are clear.",
          "If resolution needs a product or architecture decision, ask the human and stop. Do not silently change approved scope.",
          "Do not start another merge, abort this merge, rebase, commit or push. Preserve MERGE_HEAD. Resolve the files and run relevant checks.",
          "Kabiro will create the two-parent commit, fresh Verification and independent review.",
        ].join("\n\n"),
        op.userID,
        op.id,
        true,
      );
    }
    return true;
  }

  async function admitIntegrationIntent(changeID: string, base: string): Promise<boolean> {
    return database.client.begin(async (sql) => {
      const writer = await lockChangeWriterIn(sql, changeID);
      if (!writer.available || writer.state !== "agent") return false;
      const db = drizzleTransaction(sql);
      const [row] = await db
        .select({
          id: change.id,
          userID: change.createdBy,
          attemptID: change.runtimeAttemptId,
          branch: change.branchName,
        })
        .from(change)
        .innerJoin(
          project,
          and(eq(project.id, change.projectId), eq(project.deliveryQueueChangeId, change.id)),
        )
        .where(
          and(
            eq(change.id, changeID),
            eq(change.sessionState, "committed"),
            eq(change.sessionStopPending, false),
            notExists(
              db
                .select({ id: agentTurn.id })
                .from(agentTurn)
                .where(
                  and(
                    eq(agentTurn.changeId, change.id),
                    inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
                  ),
                ),
            ),
            notExists(
              db
                .select({ id: changeCommitOperation.id })
                .from(changeCommitOperation)
                .where(
                  and(
                    eq(changeCommitOperation.changeId, change.id),
                    notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
                  ),
                ),
            ),
          ),
        );
      if (!row?.attemptID) return false;
      await projectAuthorityIn(sql, row.userID, writer.projectID);
      const latestCommit = db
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
      // The writer lock retains Change identity. Sequence and exact candidate
      // are still read in the same INSERT snapshot as the durable intent.
      await db.insert(changeCommitOperation).values({
        id: crypto.randomUUID(),
        changeId: row.id,
        runtimeAttemptId: row.attemptID,
        sequence: query`(${db
          .select({
            sequence: query<number>`coalesce(max(${changeCommitOperation.sequence}), 0) + 1`,
          })
          .from(changeCommitOperation)
          .where(eq(changeCommitOperation.changeId, changeID))})`,
        idempotencyKey: query`${`integration:${changeID}:${base}:`} || (${latestCommit})`,
        state: "commit-intended",
        createdBy: row.userID,
        source: "integration",
        meta: query`jsonb_build_object(
          'branchName', ${row.branch}::text,
          'expectedParentSha', (${latestCommit}),
          'integrationBaseSha', ${base}::text,
          'isMerge', true,
          'commitMessage', 'Integrate current main',
          'updatedAt', now()::text
        )`,
      });
      return true;
    });
  }

  async function retireRefusedStart(changeID: string, refused: Operation, cause: unknown) {
    if (
      !(cause instanceof CommandError) ||
      cause.code !== "forbidden" ||
      refused.state !== "commit-intended" ||
      refused.error !== null ||
      refused.sha !== null
    )
      return;
    const failure =
      `Integration did not start. Take over editing or start Coding again to continue. ${plainErrorMessage(cause.message)}`.slice(
        0,
        2000,
      );
    await database.client.begin(async (sql) => {
      const writer = await lockChangeWriterIn(sql, changeID);
      if (!writer.available) return;
      // Only retire the exact still-undispatched current intent. Another
      // reconciler may have recorded dispatch while startup was pending.
      const db = drizzleTransaction(sql);
      const history = alias(changeCommitOperation, "history");
      const [retired] = await db
        .update(changeCommitOperation)
        .set({
          state: "failed",
          completedAt: query`now()`,
          meta: query`${changeCommitOperation.meta} || jsonb_build_object(
            'lastError', ${failure}::text,
            'updatedAt', now()::text
          )`,
        })
        .from(change)
        .where(
          and(
            eq(changeCommitOperation.id, refused.id),
            eq(changeCommitOperation.changeId, change.id),
            eq(change.id, changeID),
            eq(change.state, "active"),
            eq(changeCommitOperation.source, "integration"),
            eq(changeCommitOperation.runtimeAttemptId, refused.attemptID),
            eq(changeCommitOperation.createdBy, refused.userID),
            eq(query<string>`${changeCommitOperation.meta}->>'branchName'`, refused.branch),
            eq(query<string>`${changeCommitOperation.meta}->>'expectedParentSha'`, refused.parent),
            eq(query<string>`${changeCommitOperation.meta}->>'integrationBaseSha'`, refused.base),
            query`COALESCE((${changeCommitOperation.meta}->>'isMerge')::boolean, false)`,
            eq(changeCommitOperation.state, "commit-intended"),
            query`(${changeCommitOperation.meta}->>'lastError') IS NULL`,
            isNull(changeCommitOperation.commitSha),
            query`(${changeCommitOperation.meta}->>'observedRemoteSha') IS NULL`,
            eq(
              changeCommitOperation.sequence,
              db
                .select({ sequence: query<number>`max(${history.sequence})` })
                .from(history)
                .where(eq(history.changeId, changeID)),
            ),
          ),
        )
        .returning({ id: changeCommitOperation.id });
      if (retired)
        await db
          .update(change)
          .set({ failure })
          .where(and(eq(change.id, changeID), eq(change.state, "active")));
    });
  }

  async function recordIntegrationFailure(changeID: string, op: Operation, cause: unknown) {
    const conflict =
      cause instanceof RuntimeParentOperationError && cause.message === "integration has conflicts";
    const rejected = cause instanceof CommandError && op.error === null;
    const message = (cause instanceof Error ? cause.message : "Integration outcome unknown").slice(
      0,
      2000,
    );
    await database.db
      .update(changeCommitOperation)
      .set({
        state: conflict || rejected ? "failed" : changeCommitOperation.state,
        completedAt: conflict || rejected ? query`now()` : null,
        meta: query`${changeCommitOperation.meta} || jsonb_build_object(
          'lastError', ${message}::text,
          'updatedAt', now()::text
        )`,
      })
      .where(
        and(
          eq(changeCommitOperation.id, op.id),
          notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
        ),
      );
    await database.db
      .update(change)
      .set({ failure: message })
      .where(and(eq(change.id, changeID), eq(change.state, "active")));
  }

  async function executeIntegrationGitSteps(changeID: string, op: Operation): Promise<boolean> {
    try {
      if (op.state === "commit-intended") {
        const recovering = op.error !== null;
        await database.db
          .update(changeCommitOperation)
          .set({
            meta: query`${changeCommitOperation.meta} || jsonb_build_object(
              'lastError', 'Integration dispatched; exact outcome pending',
              'updatedAt', now()::text
            )`,
          })
          .where(
            and(
              eq(changeCommitOperation.id, op.id),
              eq(changeCommitOperation.state, "commit-intended"),
            ),
          );
        const result = await send(
          op,
          recovering ? "git-observe-commit" : "git-prepare-integration",
        );
        if (!result.commitSHA) throw new Error("Integrated commit was not confirmed.");
        op.sha = result.commitSHA;
        await database.db
          .update(changeCommitOperation)
          .set({
            state: "push-intended",
            commitSha: op.sha,
            meta: query`${changeCommitOperation.meta} || jsonb_build_object('updatedAt', now()::text)`,
          })
          .where(
            and(
              eq(changeCommitOperation.id, op.id),
              eq(changeCommitOperation.state, "commit-intended"),
            ),
          );
      }
      const result = await send(op, "git-push");
      if (!op.sha || result.remoteSHA !== op.sha)
        throw new Error("Integrated remote commit was not confirmed.");
      await database.db
        .update(changeCommitOperation)
        .set({
          state: "succeeded",
          completedAt: query`now()`,
          meta: query`${changeCommitOperation.meta} || jsonb_build_object(
            'observedRemoteSha', ${op.sha}::text,
            'lastError', NULL::text,
            'updatedAt', now()::text
          )`,
        })
        .where(
          and(
            eq(changeCommitOperation.id, op.id),
            eq(changeCommitOperation.state, "push-intended"),
          ),
        );
      await database.db
        .update(change)
        .set({ failure: null })
        .where(and(eq(change.id, changeID), eq(change.state, "active"), isNotNull(change.failure)));
      return true;
    } catch (cause) {
      await recordIntegrationFailure(changeID, op, cause);
      return false;
    }
  }

  return {
    async reconcile(changeID: string, base: string) {
      let op = await operation(changeID);
      if (op && (await handleFailedOperation(changeID, op))) return false;
      if (!op || ["succeeded", "failed"].includes(op.state)) {
        const created = await admitIntegrationIntent(changeID, base);
        if (!created) return false;
        op = await operation(changeID);
      }
      if (!op) return false;
      try {
        await runtime.startPersisted(changeID, op.userID);
      } catch (cause) {
        await retireRefusedStart(changeID, op, cause);
        // Transient preparation and previously dispatched/unknown Git writes
        // retain their original evidence. A failed Start is never a replay grant.
        return false;
      }
      const [ready] = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(
              runtimeAttempt.id,
              database.db
                .select({ id: change.runtimeAttemptId })
                .from(change)
                .where(eq(change.id, changeID)),
            ),
            eq(runtimeAttempt.state, "ready"),
          ),
        );
      if (!ready) return false;
      return executeIntegrationGitSteps(changeID, op);
    },
  };
}
