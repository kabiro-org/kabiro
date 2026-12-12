import { and, eq, inArray, isNotNull, isNull, sql as query, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change as changeModel,
  project,
  runtimeAttempt,
  type StagingPromotionRecord,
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
import { bounded, currentPromotionSubquery } from "./controller-projection";

function patchStagingPromotion(promotionID: string, patch: SQL): SQL {
  return query`(
    SELECT COALESCE(jsonb_agg(
      CASE
        WHEN el->>'id' = ${promotionID} THEN el || ${patch}
        ELSE el
      END
      ORDER BY idx
    ), '[]'::jsonb)
    FROM jsonb_array_elements(${changeModel.stagingPromotions}) WITH ORDINALITY AS t(el, idx)
  )`;
}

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
      .for("no key update");
    const lockedChange = alias(changeModel, "change");
    const lockedTicket = alias(ticket, "ticket");
    const [change] = await db
      .select({
        projectID: lockedChange.projectId,
        state: lockedChange.state,
        repositoryURL: project.repositoryUrl,
        stagingPromotions: lockedChange.stagingPromotions,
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
    const replayed = change.stagingPromotions.find((item) => item.id === commandID);
    if (replayed) {
      if (replayed.supersedesId !== promotionID || replayed.createdBy !== userID)
        throw new CommandError("conflict", "Promotion retry changed target");
      return false;
    }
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
        merged: query<boolean>`(
          ${changeModel.meta}->'merge'->>'state' = 'succeeded'
          AND ${changeModel.meta}->'merge'->>'commitSha' = ${promotion.commitSha}
          AND ${changeModel.meta}->'merge'->>'mergeSha' = ${promotion.commitSha}
        )`,
      })
      .from(promotion)
      .innerJoin(changeModel, eq(changeModel.id, promotion.changeId))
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
    const activeKey = `delivery.promotion:${change.projectID}`;
    const nextOrdinal = previous.ordinal + 1;
    const idempotencyKey = `delivery.promotion:${changeID}:${nextOrdinal}`;
    const [activeConflict] = await db
      .select({ id: changeModel.id })
      .from(changeModel)
      .where(
        and(
          eq(changeModel.projectId, change.projectID),
          query`EXISTS (
            SELECT 1 FROM jsonb_array_elements(${changeModel.stagingPromotions}) AS el
            WHERE el->>'activeKey' = ${activeKey}
               OR (${changeModel.id} = ${changeID} AND ((el->>'ordinal')::integer = ${nextOrdinal} OR el->>'idempotencyKey' = ${idempotencyKey}))
          )`,
        ),
      )
      .limit(1);
    if (activeConflict)
      throw new CommandError("conflict", "Another Main Preview promotion is already active.");
    const now = new Date().toISOString();
    const record: StagingPromotionRecord = {
      id: commandID,
      ordinal: nextOrdinal,
      commitSha: previous.commitSHA,
      previousRuntimeAttemptId: previous.previousAttemptID,
      replacementRuntimeAttemptId: null,
      supersedesId: previous.id,
      retryCommandId: commandID,
      state: "pending",
      lastError: null,
      activeKey,
      idempotencyKey,
      createdBy: userID,
      requestedAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await db
      .update(changeModel)
      .set({
        stagingPromotions: query`${changeModel.stagingPromotions} || ${JSON.stringify([record])}::jsonb`,
      })
      .where(eq(changeModel.id, changeID));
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
  type CleanupStep = "stoppedPreviousStaging" | "pausedWorkspace" | "retiredBranch";
  type CleanupTracker = {
    status: "pending" | "failed";
    completedSteps: Set<CleanupStep>;
  };
  const MAX_CLEANUP_TRACKERS = 256;
  const cleanupByPromotion = new Map<string, CleanupTracker>();
  const trackCleanup = (promotionID: string, tracker: CleanupTracker) => {
    if (cleanupByPromotion.has(promotionID)) {
      cleanupByPromotion.delete(promotionID);
    } else if (cleanupByPromotion.size >= MAX_CLEANUP_TRACKERS) {
      const oldest = cleanupByPromotion.keys().next().value;
      if (oldest !== undefined) cleanupByPromotion.delete(oldest);
    }
    cleanupByPromotion.set(promotionID, tracker);
  };
  async function reconcilePromotion(change: PromotionChange, repository: ForgeRepository) {
    const currentPromotion = currentPromotionSubquery(database.db);
    const rows = await database.db
      .select({
        id: currentPromotion.id,
        commitSHA: currentPromotion.commitSha,
        state: currentPromotion.state,
        lastError: currentPromotion.lastError,
        completedAt: currentPromotion.completedAt,
        previousAttemptID: currentPromotion.previousRuntimeAttemptId,
        replacementAttemptID: currentPromotion.replacementRuntimeAttemptId,
        replacementState: runtimeAttempt.state,
        createdBy: currentPromotion.createdBy,
      })
      .from(currentPromotion)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, currentPromotion.replacementRuntimeAttemptId))
      .where(eq(currentPromotion.changeId, change.id));
    const promotion = rows[0];
    if (!promotion || promotion.state === "failed") return;
    if (promotion.state === "succeeded") {
      if (!promotion.completedAt || promotion.lastError !== null)
        await cleanupDelivery(change, repository, promotion);
      return;
    }
    if (!promotion.replacementAttemptID) {
      await runtime.startStagingReplacement(promotion.id, promotion.createdBy ?? change.userID);
      return;
    }
    if (["failed", "stopped", "cleanup-failed"].includes(promotion.replacementState ?? "")) {
      await database.db
        .update(changeModel)
        .set({
          stagingPromotions: patchStagingPromotion(
            promotion.id,
            query`jsonb_build_object(
              'state', 'failed',
              'activeKey', NULL::text,
              'lastError', 'Replacement Staging failed before readiness',
              'completedAt', now(),
              'updatedAt', now()
            )`,
          ),
        })
        .where(eq(changeModel.id, change.id));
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
    const transitioned = await database.client.begin(async (transaction) => {
      const db = drizzleTransaction(transaction);
      // Lock project (FOR NO KEY UPDATE) before change, ticket to match lock order without
      // conflicting with FOR KEY SHARE FK checks on child inserts.
      await db
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, change.projectID))
        .for("no key update");
      const [delivered] = await db
        .update(changeModel)
        .set({
          stagingPromotions: patchStagingPromotion(
            promotion.id,
            query`jsonb_build_object(
              'state', 'succeeded',
              'activeKey', NULL::text,
              'completedAt', NULL::timestamptz,
              'updatedAt', now(),
              'lastError', NULL::text
            )`,
          ),
          state: "delivered",
          cancelRequestedAt: query`now()`,
          failure: null,
          version: query`${changeModel.version} + 1`,
        })
        .where(and(eq(changeModel.id, change.id), eq(changeModel.state, "delivering")))
        .returning({ id: changeModel.id });
      if (!delivered) return false;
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
      return true;
    });
    if (transitioned) await cleanupDelivery(change, repository, promotion);
  }

  async function buildVerificationCleanupSteps(
    changeID: string,
    repository: ForgeRepository,
  ): Promise<Promise<unknown>[]> {
    const verifications = await database.db
      .select({
        id: verification.id,
        runtimeAttemptID: verification.runtimeAttemptId,
        runtimeState: runtimeAttempt.state,
        runtimeDeletedAt: runtimeAttempt.deletedAt,
        runnerID: query<string | null>`${verification.meta}->>'runnerId'`,
      })
      .from(verification)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verification.runtimeAttemptId))
      .where(eq(verification.changeId, changeID));
    const steps: Promise<unknown>[] = [];
    for (const recorded of verifications) {
      const alreadyStopped =
        recorded.runtimeState === "stopped" && recorded.runtimeDeletedAt !== null;
      if (recorded.runtimeAttemptID && !alreadyStopped)
        steps.push(runtime.stop(recorded.runtimeAttemptID));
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

  async function recordCleanupOutcome(
    changeID: string,
    promotionID: string,
    lastError: string | null,
  ) {
    const patch =
      lastError === null
        ? query`jsonb_build_object(
            'lastError', NULL::text,
            'completedAt', COALESCE(NULLIF(el->>'completedAt', '')::timestamptz, now()),
            'updatedAt', now()
          )`
        : query`jsonb_build_object(
            'lastError', ${lastError}::text,
            'updatedAt', now()
          )`;
    await database.db
      .update(changeModel)
      .set({ stagingPromotions: patchStagingPromotion(promotionID, patch) })
      .where(eq(changeModel.id, changeID));
  }

  async function syncCompletedRuntimeCleanup(
    tracker: CleanupTracker,
    previousAttemptID: string | null,
    workspaceAttemptID: string | null,
  ) {
    const attemptIDs = [
      ...(previousAttemptID && !tracker.completedSteps.has("stoppedPreviousStaging")
        ? [previousAttemptID]
        : []),
      ...(workspaceAttemptID && !tracker.completedSteps.has("pausedWorkspace")
        ? [workspaceAttemptID]
        : []),
    ];
    if (attemptIDs.length === 0) return;
    const rows = await database.db
      .select({
        id: runtimeAttempt.id,
        state: runtimeAttempt.state,
        deletedAt: runtimeAttempt.deletedAt,
      })
      .from(runtimeAttempt)
      .where(inArray(runtimeAttempt.id, attemptIDs));
    const byID = new Map(rows.map((row) => [row.id, row]));
    const previous = previousAttemptID ? byID.get(previousAttemptID) : undefined;
    if (previous?.state === "stopped" && previous.deletedAt !== null)
      tracker.completedSteps.add("stoppedPreviousStaging");
    const workspace = workspaceAttemptID ? byID.get(workspaceAttemptID) : undefined;
    if (workspace && ["paused", "stopped"].includes(workspace.state))
      tracker.completedSteps.add("pausedWorkspace");
  }

  async function cleanupDelivery(
    change: PromotionChange,
    repository: ForgeRepository,
    promotion: { id: string; previousAttemptID: string | null },
  ) {
    const tracker: CleanupTracker = cleanupByPromotion.get(promotion.id) ?? {
      status: "pending",
      completedSteps: new Set<CleanupStep>(),
    };
    tracker.status = "pending";
    trackCleanup(promotion.id, tracker);
    try {
      const done = (step: CleanupStep) => tracker.completedSteps.has(step);
      const mark = (step: CleanupStep) => {
        tracker.completedSteps.add(step);
      };
      const failures: unknown[] = [];
      const collectFailures = (settledList: PromiseSettledResult<unknown>[]) => {
        for (const settled of settledList) {
          if (settled.status === "rejected") failures.push(settled.reason);
        }
      };
      await syncCompletedRuntimeCleanup(
        tracker,
        promotion.previousAttemptID,
        change.runtimeAttemptID,
      );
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
      await recordCleanupOutcome(change.id, promotion.id, null);
      cleanupByPromotion.delete(promotion.id);
    } catch (cause) {
      tracker.status = "failed";
      await recordCleanupOutcome(
        change.id,
        promotion.id,
        bounded(cause instanceof Error ? cause.message : "Delivery cleanup failed"),
      );
    }
  }
  return reconcilePromotion;
}
