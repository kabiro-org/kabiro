import { and, eq, inArray, isNull, sql as query, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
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
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import { bounded, currentPromotionSubquery } from "./controller-projection";
import { stopVerificationResources } from "./verification";

export const MAX_STAGING_PROMOTIONS = 5;
const DELIVERY_PROMOTION_KIND = "delivery.promotion";

export const promotionActiveKey = (projectID: string) => `${DELIVERY_PROMOTION_KIND}:${projectID}`;
export const promotionIdempotencyKey = (changeID: string, ordinal: number) =>
  `${DELIVERY_PROMOTION_KIND}:${changeID}:${ordinal}`;

export async function hasPromotionConflictIn(
  db: ReturnType<typeof drizzleTransaction>,
  projectID: string,
  changeID: string,
  ordinal: number,
): Promise<boolean> {
  const activeKey = promotionActiveKey(projectID);
  const idempotencyKey = promotionIdempotencyKey(changeID, ordinal);
  const [conflict] = await db
    .select({ id: changeModel.id })
    .from(changeModel)
    .where(
      and(
        eq(changeModel.projectId, projectID),
        query`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${changeModel.stagingPromotions}) AS el
          WHERE el->>'activeKey' = ${activeKey}
             OR (${changeModel.id} = ${changeID} AND ((el->>'ordinal')::integer = ${ordinal} OR el->>'idempotencyKey' = ${idempotencyKey}))
        )`,
      ),
    )
    .limit(1);
  return Boolean(conflict);
}

export function appendStagingPromotion(
  existing: readonly StagingPromotionRecord[],
  record: StagingPromotionRecord,
): StagingPromotionRecord[] {
  const combined = [...existing, record];
  if (combined.length <= MAX_STAGING_PROMOTIONS) return combined;
  const protectedIds = new Set(
    combined
      .filter((item) => item.state !== "failed" || item.activeKey !== null)
      .map((item) => item.id),
  );
  protectedIds.add(record.id);
  const retained: StagingPromotionRecord[] = [];
  let remainingFailed = Math.max(0, MAX_STAGING_PROMOTIONS - protectedIds.size);
  for (let index = combined.length - 1; index >= 0; index--) {
    const item = combined[index];
    if (!item) continue;
    if (protectedIds.has(item.id)) {
      retained.push(item);
    } else if (remainingFailed > 0) {
      retained.push(item);
      remainingFailed--;
    }
  }
  return retained.reverse();
}

const patchPromotion = (promotionID: string, patch: SQL): SQL =>
  query`(
    SELECT COALESCE(jsonb_agg(
      CASE WHEN el->>'id' = ${promotionID} THEN el || ${patch} ELSE el END
      ORDER BY idx
    ), '[]'::jsonb)
    FROM jsonb_array_elements(${changeModel.stagingPromotions}) WITH ORDINALITY AS t(el, idx)
  )`;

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
    .select({ projectID: changeModel.projectId, repositoryURL: project.repositoryUrl })
    .from(changeModel)
    .innerJoin(project, eq(project.id, changeModel.projectId))
    .innerJoin(ticket, and(eq(ticket.id, changeModel.ticketId), isNull(ticket.trashedAt)))
    .where(eq(changeModel.id, changeID));
  if (!target) throw new CommandError("not-found", "Change not found");
  await database.client.begin((tx) => projectDevelopmentAuthorityIn(tx, userID, target.projectID));
  const headSHA = await defaultHead(target.repositoryURL);

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    // Lock project before change, ticket to match reconcilePromotion lock order.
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
        stagingPromotions: lockedChange.stagingPromotions,
      })
      .from(lockedChange)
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
      previous.replacementState !== "stopped"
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

    const nextOrdinal = previous.ordinal + 1;
    if (await hasPromotionConflictIn(db, change.projectID, changeID, nextOrdinal))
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
      activeKey: promotionActiveKey(change.projectID),
      idempotencyKey: promotionIdempotencyKey(changeID, nextOrdinal),
      createdBy: userID,
      requestedAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await db
      .update(changeModel)
      .set({
        stagingPromotions: appendStagingPromotion(change.stagingPromotions, record),
      })
      .where(eq(changeModel.id, changeID));
    await notifyChangeById(db, changeID, { releases: true });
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
) {
  async function patchChangePromotion(changeID: string, promotionID: string, patch: SQL) {
    await database.db
      .update(changeModel)
      .set({ stagingPromotions: patchPromotion(promotionID, patch) })
      .where(eq(changeModel.id, changeID));
    await notifyChangeById(database.db, changeID, { releases: true });
  }

  async function cleanupDelivery(
    change: PromotionChange,
    repository: ForgeRepository,
    promotion: {
      id: string;
      previousAttemptID: string | null;
      replacementAttemptID: string | null;
    },
  ) {
    const stopPreviousID =
      promotion.previousAttemptID && promotion.previousAttemptID !== promotion.replacementAttemptID
        ? promotion.previousAttemptID
        : null;

    try {
      const runtimeIDs = [
        ...(stopPreviousID ? [stopPreviousID] : []),
        ...(change.runtimeAttemptID ? [change.runtimeAttemptID] : []),
      ];
      const [attemptRows, verificationRows] = await Promise.all([
        runtimeIDs.length
          ? database.db
              .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
              .from(runtimeAttempt)
              .where(inArray(runtimeAttempt.id, runtimeIDs))
          : Promise.resolve([]),
        database.db
          .select({
            id: verification.id,
            runtimeAttemptID: verification.runtimeAttemptId,
            runtimeState: runtimeAttempt.state,
            runnerID: query<string | null>`${verification.meta}->>'runnerId'`,
          })
          .from(verification)
          .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verification.runtimeAttemptId))
          .where(eq(verification.changeId, change.id)),
      ]);
      const attemptStateByID = new Map(attemptRows.map((row) => [row.id, row.state]));
      const steps: Promise<unknown>[] = verificationRows.map((recorded) =>
        stopVerificationResources({ db: database.db, runtime, forge }, repository, recorded),
      );
      if (stopPreviousID && attemptStateByID.get(stopPreviousID) !== "stopped") {
        steps.push(runtime.stop(stopPreviousID));
      }
      const workspaceState = change.runtimeAttemptID
        ? attemptStateByID.get(change.runtimeAttemptID)
        : undefined;
      if (
        change.runtimeAttemptID &&
        (!workspaceState || !["paused", "stopped"].includes(workspaceState))
      ) {
        steps.push(runtime.pause(change.runtimeAttemptID));
      }

      const settled = await Promise.allSettled(steps);
      settled.push(...(await Promise.allSettled([retireBranch(change.id)])));
      const failed = settled.find((item) => item.status === "rejected");
      if (failed) throw failed.reason;

      await patchChangePromotion(
        change.id,
        promotion.id,
        query`jsonb_build_object(
          'lastError', NULL::text,
          'completedAt', COALESCE(NULLIF(el->>'completedAt', '')::timestamptz, now()),
          'updatedAt', now()
        )`,
      );
    } catch (cause) {
      const error = bounded(cause instanceof Error ? cause.message : "Delivery cleanup failed");
      await patchChangePromotion(
        change.id,
        promotion.id,
        query`jsonb_build_object('lastError', ${error}::text, 'updatedAt', now())`,
      );
    }
  }

  async function reconcilePromotionInner(
    change: PromotionChange,
    repository: ForgeRepository,
    allowStart: boolean,
  ) {
    const currentPromotion = currentPromotionSubquery(database.db);
    const [promotion] = await database.db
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

    if (!promotion || promotion.state === "failed") return;
    if (promotion.state === "succeeded") {
      if (!promotion.completedAt || promotion.lastError !== null)
        await cleanupDelivery(change, repository, promotion);
      return;
    }
    if (!promotion.replacementAttemptID) {
      if (!allowStart) return;
      const started = await runtime.startStagingReplacement(
        promotion.id,
        promotion.createdBy ?? change.userID,
      );
      if (started?.state === "ready") {
        await reconcilePromotionInner(change, repository, false);
      }
      return;
    }
    if (["failed", "stopped"].includes(promotion.replacementState ?? "")) {
      await patchChangePromotion(
        change.id,
        promotion.id,
        query`jsonb_build_object(
          'state', 'failed',
          'activeKey', NULL::text,
          'lastError', 'Replacement Staging failed before readiness',
          'completedAt', now(),
          'updatedAt', now()
        )`,
      );
      await database.client
        .begin((tx) =>
          broadcastWorkerGateIn(tx, {
            projectId: change.projectID,
            ticketId: change.ticketID,
            gate: "blocked",
            gateKey: `blocked-promotion:${change.id}:${promotion.id}`,
            summary: "Replacement Staging failed before readiness.",
          }),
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
          stagingPromotions: patchPromotion(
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
      await broadcastWorkerGateIn(transaction, {
        projectId: change.projectID,
        ticketId: change.ticketID,
        gate: "delivered",
        gateKey: `delivered:${change.id}`,
      });
      await notifyInvalidation(transaction, [
        ...changeInvalidationEvents({
          projectId: change.projectID,
          changeId: change.id,
          ticketId: change.ticketID,
          releases: true,
        }),
        ...ticketInvalidationEvents({
          projectId: change.projectID,
          ticketId: change.ticketID,
          planning: true,
          conversation: true,
        }),
      ]);
      return true;
    });
    if (transitioned) await cleanupDelivery(change, repository, promotion);
  }

  return function reconcilePromotion(change: PromotionChange, repository: ForgeRepository) {
    return reconcilePromotionInner(change, repository, true);
  };
}
