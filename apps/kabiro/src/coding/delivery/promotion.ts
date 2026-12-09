import { and, eq, exists, isNotNull, isNull, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  auditEvent,
  change as changeModel,
  operation,
  project,
  runtimeAttempt,
  stagingPromotion,
  ticket,
  verification,
} from "#db/schema";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { type BroadcastPhraser, broadcastWorkerGateIn } from "../../agents/conversations/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import {
  bounded,
  currentPromotionSubquery,
  recordPolicyCommand,
  replayPolicyCommand,
} from "./controller-projection";

// Persist a new Promotion, never reset the failed operation or repeat merge.
// The command's identity is also the new immutable Promotion identity.
export async function retryPromotion(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  commandID: string,
  promotionID: string,
  defaultHead: (repositoryURL: string) => Promise<string>,
) {
  const [target] = await database.db
    .select({
      projectID: changeModel.projectId,
      repositoryURL: project.repositoryUrl,
    })
    .from(changeModel)
    .innerJoin(project, eq(project.id, changeModel.projectId))
    .innerJoin(ticket, and(eq(ticket.id, changeModel.ticketId), isNull(ticket.trashedAt)))
    .where(eq(changeModel.id, changeID));
  if (!target) throw new CommandError("not-found", "Change not found");
  const headSHA = await defaultHead(target.repositoryURL);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    // Lock project before change, ticket to match promotion.ts lock order.
    const [staging] = await db
      .select({
        attemptID: query<string | null>`(${project.stagingPreview}->>'runtimeAttemptId')::uuid`,
      })
      .from(project)
      .where(eq(project.id, target.projectID))
      .for("update");
    const lockedChange = alias(changeModel, "change");
    const lockedTicket = alias(ticket, "ticket");
    const [change] = await db
      .select({
        projectID: lockedChange.projectId,
        state: lockedChange.state,
        repositoryURL: project.repositoryUrl,
      })
      .from(lockedChange)
      .innerJoin(project, eq(project.id, lockedChange.projectId))
      .innerJoin(
        lockedTicket,
        and(eq(lockedTicket.id, lockedChange.ticketId), isNull(lockedTicket.trashedAt)),
      )
      .where(eq(lockedChange.id, changeID))
      .for("update", { of: [lockedChange, lockedTicket] });
    if (!change) throw new CommandError("not-found", "Change not found");
    await projectDevelopmentAuthorityIn(sql, userID, change.projectID);
    const scope = `promotion-retry:${changeID}`;
    const input = { changeID, promotionID };
    if (
      await replayPolicyCommand(db, {
        commandID,
        scope,
        userID,
        input,
        conflictMessage: "Promotion retry changed target",
      })
    )
      return false;
    const promotion = currentPromotionSubquery(db);
    const [previous] = await db
      .select({
        id: promotion.id,
        ordinal: promotion.ordinal,
        state: promotion.state,
        commitSHA: promotion.commitSha,
        previousAttemptID: promotion.previousRuntimeAttemptId,
        replacementAttemptID: promotion.replacementRuntimeAttemptId,
        replacementState: runtimeAttempt.state,
        released: query<boolean>`(${isNull(runtimeAttempt.id)} OR ${isNotNull(runtimeAttempt.deletedAt)})`,
        merged: exists(
          db
            .select({ id: operation.id })
            .from(operation)
            .where(
              and(
                eq(operation.kind, "delivery.merge"),
                eq(operation.scopeType, "change"),
                eq(operation.scopeId, query<string>`${promotion.changeId}::text`),
                eq(operation.state, "succeeded"),
                eq(query<string>`${operation.payload}->>'commitSha'`, promotion.commitSha),
                eq(query<string>`${operation.result}->>'mergeSha'`, promotion.commitSha),
              ),
            ),
        ),
      })
      .from(promotion)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, promotion.replacementRuntimeAttemptId))
      .where(eq(promotion.changeId, changeID));
    if (!previous || previous.id !== promotionID)
      throw new CommandError(
        "conflict",
        "Promotion changed. Refresh before retrying Main Preview.",
      );
    if (
      change.state !== "delivering" ||
      previous.state !== "failed" ||
      !previous.merged ||
      !previous.replacementAttemptID ||
      !["failed", "stopped"].includes(previous.replacementState ?? "") ||
      !previous.released
    )
      throw new CommandError(
        "conflict",
        "Retry Main Preview only after its failed replacement and owned cleanup are confirmed.",
      );
    if ((staging?.attemptID ?? null) !== previous.previousAttemptID)
      throw new CommandError(
        "conflict",
        "The current Main Preview changed. Its identity was retained.",
      );
    if (headSHA !== previous.commitSHA)
      throw new CommandError("conflict", "The default branch changed after this merge.");
    await recordPolicyCommand(db, {
      commandID,
      scope,
      userID,
      input,
      result: { promotionID: commandID },
    });
    const nextOrdinal = previous.ordinal + 1;
    await db.insert(stagingPromotion).values({
      id: commandID,
      changeId: changeID,
      projectId: change.projectID,
      ordinal: nextOrdinal,
      commitSha: previous.commitSHA,
      previousRuntimeAttemptId: previous.previousAttemptID,
      replacementRuntimeAttemptId: null,
      supersedesId: previous.id,
      retryCommandId: commandID,
      state: "pending",
      activeKey: `delivery.promotion:${change.projectID}`,
      idempotencyKey: `delivery.promotion:${changeID}:${nextOrdinal}`,
      createdBy: userID,
    });
    return true;
  });
}

type PromotionChange = {
  id: string;
  projectID: string;
  ticketID: string;
  userID: string;
  runtimeAttemptID: string | null;
};
export function createDeliveryPromotion(
  database: ReturnType<typeof createDatabase>,
  runtime: {
    startStagingReplacement(id: string, userID: string): Promise<RuntimeAttemptView | null>;
    pause(id: string): Promise<RuntimeAttemptView | null>;
    stop(id: string): Promise<RuntimeAttemptView | null>;
  },
  forge: Pick<ReturnType<typeof createForgejoClient>, "deleteRunner">,
  retireBranch: (id: string) => Promise<void>,
  broadcastPhraser?: BroadcastPhraser,
) {
  type CleanupFlag = "stoppedPreviousStaging" | "pausedWorkspace" | "retiredBranch";
  const completedCleanupByPromotion = new Map<string, Set<CleanupFlag>>();
  async function reconcilePromotion(change: PromotionChange, repository: ForgeRepository) {
    const currentPromotion = currentPromotionSubquery(database.db);
    const rows = await database.db
      .select({
        id: currentPromotion.id,
        commitSHA: currentPromotion.commitSha,
        state: currentPromotion.state,
        lastError: currentPromotion.lastError,
        previousAttemptID: currentPromotion.previousRuntimeAttemptId,
        replacementAttemptID: currentPromotion.replacementRuntimeAttemptId,
        replacementState: runtimeAttempt.state,
        retryActorID: auditEvent.actorId,
      })
      .from(currentPromotion)
      .leftJoin(
        auditEvent,
        and(
          eq(auditEvent.id, currentPromotion.retryCommandId),
          eq(auditEvent.kind, "usage.policy_command"),
        ),
      )
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, currentPromotion.replacementRuntimeAttemptId))
      .where(eq(currentPromotion.changeId, change.id));
    const promotion = rows[0];
    if (!promotion || promotion.state === "failed") return;
    if (promotion.state === "succeeded") {
      if (promotion.lastError) await cleanupDelivery(change, repository, promotion);
      return;
    }
    if (!promotion.replacementAttemptID) {
      await runtime.startStagingReplacement(promotion.id, promotion.retryActorID ?? change.userID);
      return;
    }
    if (["failed", "stopped", "cleanup-failed"].includes(promotion.replacementState ?? "")) {
      await database.db
        .update(stagingPromotion)
        .set({
          state: "failed",
          activeKey: null,
          lastError: "Replacement Staging failed before readiness",
          completedAt: query`now()`,
          updatedAt: query`now()`,
        })
        .where(eq(stagingPromotion.id, promotion.id));
      await database.client
        .begin((tx) =>
          broadcastWorkerGateIn(
            tx,
            {
              projectId: change.projectID,
              ticketId: change.ticketID,
              gate: "blocked",
              gateKey: `blocked-promotion:${change.id}:${promotion.id}`,
              summary: "Replacement Staging failed before readiness.",
            },
            broadcastPhraser,
          ),
        )
        .catch(reportFailure("Delivery promotion blocked gate notification failed"));
      return;
    }
    if (promotion.replacementState !== "ready") return;
    await database.client.begin(async (transaction) => {
      const db = drizzleTransaction(transaction);
      await db
        .update(stagingPromotion)
        .set({ state: "switching", updatedAt: query`now()` })
        .where(and(eq(stagingPromotion.id, promotion.id), eq(stagingPromotion.state, "starting")));
      await db
        .update(project)
        .set({
          stagingPreview: {
            state: promotion.replacementAttemptID ? "attached" : "pending",
            revision: promotion.commitSHA,
            runtimeAttemptId: promotion.replacementAttemptID,
          },
          updatedAt: query`now()`,
        })
        .where(eq(project.id, change.projectID));
      await db
        .update(stagingPromotion)
        .set({
          state: "succeeded",
          activeKey: null,
          completedAt: query`now()`,
          updatedAt: query`now()`,
          lastError: "Delivery cleanup pending",
        })
        .where(eq(stagingPromotion.id, promotion.id));
      await db
        .update(changeModel)
        .set({
          state: "delivered",
          cancelRequestedAt: query`now()`,
          failure: null,
          version: query`${changeModel.version} + 1`,
        })
        .where(eq(changeModel.id, change.id));
      await db
        .update(ticket)
        .set({ state: "done", version: query`${ticket.version} + 1`, updatedAt: query`now()` })
        .where(eq(ticket.id, change.ticketID));
      await broadcastWorkerGateIn(
        transaction,
        {
          projectId: change.projectID,
          ticketId: change.ticketID,
          gate: "delivered",
          gateKey: `delivered:${change.id}`,
        },
        broadcastPhraser,
      );
    });
    await cleanupDelivery(change, repository, promotion);
  }

  async function buildVerificationCleanupSteps(
    changeID: string,
    repository: ForgeRepository,
  ): Promise<Promise<unknown>[]> {
    const verifications = await database.db
      .select({
        id: verification.id,
        runtimeAttemptID: verification.runtimeAttemptId,
        runnerID: query<string | null>`${verification.meta}->>'runnerId'`,
      })
      .from(verification)
      .where(eq(verification.changeId, changeID));
    const steps: Promise<unknown>[] = [];
    for (const recorded of verifications) {
      if (recorded.runtimeAttemptID) steps.push(runtime.stop(recorded.runtimeAttemptID));
      if (recorded.runnerID) {
        steps.push(
          forge.deleteRunner(repository, Number(recorded.runnerID)).then(() =>
            database.db
              .update(verification)
              .set({
                meta: query`${verification.meta} || jsonb_build_object('runnerId', NULL::bigint)`,
                updatedAt: query`now()`,
              })
              .where(eq(verification.id, recorded.id)),
          ),
        );
      }
    }
    return steps;
  }

  async function updatePromotionCleanupError(promotionID: string, lastError: string | null) {
    await database.db
      .update(stagingPromotion)
      .set({
        lastError,
        updatedAt: query`now()`,
      })
      .where(eq(stagingPromotion.id, promotionID));
  }

  async function cleanupDelivery(
    change: PromotionChange,
    repository: ForgeRepository,
    promotion: { id: string; previousAttemptID: string | null },
  ) {
    const completed = completedCleanupByPromotion.get(promotion.id) ?? new Set<CleanupFlag>();
    completedCleanupByPromotion.set(promotion.id, completed);
    try {
      const done = (flag: CleanupFlag) => completed.has(flag);
      const mark = (flag: CleanupFlag) => {
        completed.add(flag);
      };
      const failures: unknown[] = [];
      const collectFailures = (settledList: PromiseSettledResult<unknown>[]) => {
        for (const settled of settledList) {
          if (settled.status === "rejected") failures.push(settled.reason);
        }
      };
      const steps = await buildVerificationCleanupSteps(change.id, repository);
      if (promotion.previousAttemptID && !done("stoppedPreviousStaging"))
        steps.push(
          runtime.stop(promotion.previousAttemptID).then(() => mark("stoppedPreviousStaging")),
        );
      if (change.runtimeAttemptID && !done("pausedWorkspace"))
        steps.push(runtime.pause(change.runtimeAttemptID).then(() => mark("pausedWorkspace")));
      collectFailures(await Promise.allSettled(steps));
      if (!done("retiredBranch")) {
        collectFailures(
          await Promise.allSettled([retireBranch(change.id).then(() => mark("retiredBranch"))]),
        );
      }
      if (failures.length) throw failures[0];
      await updatePromotionCleanupError(promotion.id, null);
      completedCleanupByPromotion.delete(promotion.id);
    } catch (cause) {
      await updatePromotionCleanupError(
        promotion.id,
        bounded(cause instanceof Error ? cause.message : "Delivery cleanup failed"),
      );
    }
  }
  return reconcilePromotion;
}
