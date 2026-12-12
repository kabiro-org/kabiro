import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import {
  agentTurn,
  change,
  project,
  requirementRevision,
  reviewFeedback,
  runtimeAttempt,
  ticket,
} from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { createAgentController } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { hasActiveCodingTurnIn, lockChangeIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { type RuntimeHub, RuntimeParentOperationError } from "../runtime/api";
import { currentPromotionSubquery } from "./controller-projection";

function deterministicIntegrationOperationId(
  changeID: string,
  headSHA: string,
  base: string,
): string {
  const bytes = createHash("sha256")
    .update(`kabiro:integration:${changeID}:${headSHA}:${base}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function createDeliveryCoordination(database: ReturnType<typeof createDatabase>) {
  // Both queue operations retain the same unsettled merge/promotion fence.
  const unsettledPromotionFor = (
    changeRef: typeof change,
    promotionState: ReturnType<typeof currentPromotionSubquery>["state"],
  ) =>
    and(
      query`${changeRef.meta}->'merge' IS NOT NULL`,
      query`(${changeRef.meta}->'merge'->>'state') <> 'failed'`,
      or(
        query`(${changeRef.meta}->'merge'->>'state') <> 'succeeded'`,
        isNull(promotionState),
        ne(promotionState, "succeeded"),
      ),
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
          .from(change)
          .leftJoin(currentPromotion, eq(currentPromotion.changeId, change.id))
          .where(
            and(
              eq(change.projectId, projectID),
              unsettledPromotionFor(change, currentPromotion.state),
            ),
          )
          .orderBy(change.id)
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
                  eq(query<string | null>`${change.meta}->>'deliveryWaitingSha'`, change.headSha),
                  eq(change.sessionStopPending, true),
                  inArray(change.sessionState, ["failed", "stopped", "waiting"]),
                  and(
                    inArray(change.sessionState, ["starting", "working"]),
                    query`${agentTurn.authority}->'review' IS NULL`,
                  ),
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
        const claimedSlot = await db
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
          )
          .returning({ id: project.id });
        if (claimedSlot.length > 0) {
          await notifyInvalidation(sql, { projectId: projectID, scope: "lifecycle" });
        }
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
        const released = await db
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
                  .select({ id: change.id })
                  .from(change)
                  .leftJoin(currentPromotion, eq(currentPromotion.changeId, change.id))
                  .where(
                    and(
                      eq(change.id, changeID),
                      unsettledPromotionFor(change, currentPromotion.state),
                    ),
                  ),
              ),
            ),
          )
          .returning({ id: project.id });
        if (released.length > 0) {
          await notifyInvalidation(sql, { projectId: slot.projectID, scope: "lifecycle" });
        }
      });
    },
  };
}

// Integration merges current defaultBranch directly in the existing Ticket checkout.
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
  async function authorizeIntegrationSend(input: {
    changeID: string;
    userID: string;
    attemptID: string;
    parentSHA: string;
    repositoryURL: string;
    forward: () => void;
  }) {
    const currentAttempt = alias(runtimeAttempt, "current");
    const lockedProject = alias(project, "project");
    await database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, input.changeID);
      await projectAuthorityIn(sql, input.userID, locked.projectID);
      const db = drizzleTransaction(sql);
      const [valid] = await db
        .select({
          id: change.id,
          repository: lockedProject.repositoryUrl,
          nativeIntent: query<unknown>`NULLIF(${currentAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
        })
        .from(change)
        .innerJoin(lockedProject, eq(lockedProject.id, change.projectId))
        .innerJoin(
          ticket,
          and(
            eq(ticket.id, change.ticketId),
            eq(ticket.requirementApprovalId, change.requirementApprovalId),
          ),
        )
        .innerJoin(currentAttempt, eq(currentAttempt.id, change.runtimeAttemptId))
        .where(
          and(
            eq(change.id, input.changeID),
            eq(lockedProject.deliveryQueueChangeId, change.id),
            eq(change.headSha, input.parentSHA),
            eq(change.state, "active"),
            isNull(change.cancelRequestedAt),
            isNull(ticket.trashedAt),
            eq(change.sessionState, "committed"),
            eq(change.sessionStopPending, false),
            eq(currentAttempt.id, input.attemptID),
            eq(currentAttempt.state, "ready"),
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
                    inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
                  ),
                ),
            ),
          ),
        )
        .for("share", { of: [currentAttempt, lockedProject] });
      if (!valid || !locked.available)
        throw new CommandError(
          "conflict",
          "Integration writing authority changed before dispatch.",
        );
      if (substrateRepositoryCloneURL(valid.repository, valid.nativeIntent) !== input.repositoryURL)
        throw new CommandError("conflict", "Integration destination changed before dispatch.");
      input.forward();
    });
  }

  async function loadIntegrationCandidate(changeID: string) {
    const [row] = await database.db
      .select({
        id: change.id,
        projectID: change.projectId,
        userID: change.createdBy,
        branch: change.branchName,
        headSHA: change.headSha,
        integrationBaseSHA: change.integrationBaseSha,
        failure: change.failure,
        conflictBaseSHA: query<string | null>`${change.meta}->>'integrationConflictBaseSha'`,
        repository: project.repositoryUrl,
      })
      .from(change)
      .innerJoin(
        project,
        and(eq(project.id, change.projectId), eq(project.deliveryQueueChangeId, change.id)),
      )
      .where(
        and(
          eq(change.id, changeID),
          eq(change.state, "active"),
          isNull(change.cancelRequestedAt),
          eq(change.sessionState, "committed"),
          eq(change.sessionStopPending, false),
          isNotNull(change.headSha),
          notExists(
            database.db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.changeId, change.id),
                  inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
                ),
              ),
          ),
        ),
      );
    return row;
  }

  async function ensureReadyRuntime(changeID: string, userID: string, headSHA: string) {
    try {
      await runtime.startPersisted(changeID, userID);
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "forbidden") {
        const failure =
          `Integration did not start. Open the Workspace or start Coding again to continue. ${plainErrorMessage(cause.message)}`.slice(
            0,
            2000,
          );
        await database.client.begin(async (sql) => {
          const locked = await lockChangeIn(sql, changeID);
          if (!locked.available || (await hasActiveCodingTurnIn(sql, changeID))) return;
          const failedStart = await drizzleTransaction(sql)
            .update(change)
            .set({ failure })
            .where(
              and(eq(change.id, changeID), eq(change.state, "active"), eq(change.headSha, headSHA)),
            )
            .returning({ id: change.id });
          if (failedStart.length > 0) await notifyChangeById(sql, changeID);
        });
      }
      return null;
    }
    const [ready] = await database.db
      .select({
        id: runtimeAttempt.id,
        nativeIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(
        and(
          eq(change.id, changeID),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.stopIntendedAt),
          isNotNull(runtimeAttempt.atespace),
          isNull(runtimeAttempt.deleteIntendedAt),
          isNull(runtimeAttempt.deletedAt),
        ),
      );
    return ready ?? null;
  }

  async function recordIntegrationFailure(
    input: { changeID: string; userID: string; headSHA: string; base: string; operationId: string },
    cause: unknown,
  ) {
    const conflict =
      cause instanceof RuntimeParentOperationError && cause.message === "integration has conflicts";
    const message = (cause instanceof Error ? cause.message : "Integration outcome unknown").slice(
      0,
      2000,
    );
    const recorded = await database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, input.changeID);
      if (!locked.available || (await hasActiveCodingTurnIn(sql, input.changeID))) return false;
      const rows = await drizzleTransaction(sql)
        .update(change)
        .set({
          failure: message,
          ...(conflict
            ? {
                meta: query`${change.meta} || jsonb_build_object(
                  'integrationConflictBaseSha', ${input.base}::text
                )`,
              }
            : {}),
        })
        .where(
          and(
            eq(change.id, input.changeID),
            eq(change.state, "active"),
            eq(change.headSha, input.headSHA),
          ),
        )
        .returning({ id: change.id });
      if (rows.length === 1) await notifyChangeById(sql, input.changeID);
      return rows.length === 1;
    });
    if (!recorded || !conflict) return;
    try {
      await agent.prompt(
        input.changeID,
        [
          `Kabiro started integration of exact main commit ${input.base} into candidate ${input.headSHA}. Git reported conflicts.`,
          "The existing Ticket checkout retains this exact merge. Resolve only where both approved intentions are clear.",
          "If resolution needs a product or architecture decision, ask the human and stop. Do not silently change approved scope.",
          "Do not start another merge, abort this merge, rebase, commit or push. Preserve MERGE_HEAD. Resolve the files and run relevant checks.",
          "Kabiro will create the two-parent commit, fresh Verification and independent review.",
        ].join("\n\n"),
        input.userID,
        input.operationId,
        true,
      );
    } catch (promptCause) {
      reportFailure("Integration conflict repair prompt failed", {
        changeId: input.changeID,
      })(promptCause);
    }
  }

  return {
    async reconcile(changeID: string, base: string) {
      const row = await loadIntegrationCandidate(changeID);
      if (!row?.headSHA) return false;
      const headSHA = row.headSHA;
      if (row.integrationBaseSHA === base) return true;
      if (row.conflictBaseSHA === base && row.failure === "integration has conflicts") return false;

      const ready = await ensureReadyRuntime(changeID, row.userID, headSHA);
      if (!ready) return false;

      const operationId = deterministicIntegrationOperationId(changeID, headSHA, base);
      try {
        const repositoryURL = substrateRepositoryCloneURL(row.repository, ready.nativeIntent);
        const basePayload = {
          operationId,
          expectedSha: headSHA,
          mergeParentSha: base,
          commitMessage: "Integrate current main",
          authorName: "Kabiro",
          authorEmail: "kabiro@localhost",
          repositoryURL,
          branch: row.branch,
          username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
          password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
        };
        const send = (action: "git-prepare-integration" | "git-push", commitSha = "") =>
          hub.parentOperation(ready.id, { ...basePayload, action, commitSha }, (forward) =>
            authorizeIntegrationSend({
              changeID,
              userID: row.userID,
              attemptID: ready.id,
              parentSHA: headSHA,
              repositoryURL,
              forward,
            }),
          );

        const prepared = await send("git-prepare-integration");
        if (!prepared.commitSHA) throw new Error("Integrated commit was not confirmed.");
        const pushed = await send("git-push", prepared.commitSHA);
        if (pushed.remoteSHA !== prepared.commitSHA)
          throw new Error("Integrated remote commit was not confirmed.");
        const updated = await database.client.begin(async (sql) => {
          const locked = await lockChangeIn(sql, changeID);
          if (!locked.available || (await hasActiveCodingTurnIn(sql, changeID))) return false;
          const rows = await drizzleTransaction(sql)
            .update(change)
            .set({
              headSha: prepared.commitSHA,
              integrationBaseSha: base,
              failure: null,
              meta: query`${change.meta} || jsonb_build_object(
                'committedAt', now()::text,
                'commitSource', 'integration',
                'integrationConflictBaseSha', NULL::text
              )`,
            })
            .where(
              and(eq(change.id, changeID), eq(change.state, "active"), eq(change.headSha, headSHA)),
            )
            .returning({ id: change.id });
          if (rows.length === 1) await notifyChangeById(sql, changeID);
          return rows.length === 1;
        });
        return updated;
      } catch (cause) {
        await recordIntegrationFailure(
          { changeID, userID: row.userID, headSHA, base, operationId },
          cause,
        );
        return false;
      }
    },
  };
}
