import { and, eq, inArray, isNull, or, sql as query, type SQL } from "drizzle-orm";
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
import { bounded } from "./controller-projection";
import { stopVerificationResources } from "./verification";

const DELIVERY_PROMOTION_KIND = "delivery.promotion";

export const promotionActiveKey = (projectID: string) => `${DELIVERY_PROMOTION_KIND}:${projectID}`;
export const promotionIdempotencyKey = (changeID: string, ordinal: number) =>
  `${DELIVERY_PROMOTION_KIND}:${changeID}:${ordinal}`;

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
        meta: lockedChange.meta,
        stagingPromotion: lockedChange.stagingPromotion,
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

    const previous = change.stagingPromotion;
    if (previous?.id === commandID) {
      if (previous.supersedesId !== promotionID || previous.createdBy !== userID)
        throw new CommandError("conflict", "Promotion retry changed target");
      return false;
    }

    if (!previous || previous.id !== promotionID)
      throw new CommandError(
        "conflict",
        "Promotion changed. Refresh before retrying Main Preview.",
      );

    const [replacement] = previous.replacementRuntimeAttemptId
      ? await db
          .select({ state: runtimeAttempt.state })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, previous.replacementRuntimeAttemptId))
      : [];
    const merge = change.meta?.merge ?? null;
    const merged =
      merge?.state === "succeeded" &&
      merge.commitSha === previous.commitSha &&
      merge.mergeSha === previous.commitSha;

    if (
      change.state !== "delivering" ||
      previous.state !== "failed" ||
      !merged ||
      !previous.replacementRuntimeAttemptId ||
      replacement?.state !== "stopped"
    )
      throw new CommandError(
        "conflict",
        "Retry Main Preview only after its failed replacement and owned cleanup are confirmed.",
      );
    if ((staging?.attemptID ?? null) !== previous.previousRuntimeAttemptId)
      throw new CommandError(
        "conflict",
        "The current Main Preview changed. Its identity was retained.",
      );
    if (headSHA !== previous.commitSha)
      throw new CommandError("conflict", "The default branch changed after this merge.");

    const nextOrdinal = previous.ordinal + 1;
    const activeKey = promotionActiveKey(change.projectID);
    const idempotencyKey = promotionIdempotencyKey(changeID, nextOrdinal);
    const [conflict] = await db
      .select({ id: changeModel.id })
      .from(changeModel)
      .where(
        and(
          eq(changeModel.projectId, change.projectID),
          or(
            query`${changeModel.stagingPromotion}->>'activeKey' = ${activeKey}`,
            and(
              eq(changeModel.id, changeID),
              or(
                query`(${changeModel.stagingPromotion}->>'ordinal')::integer = ${nextOrdinal}`,
                query`${changeModel.stagingPromotion}->>'idempotencyKey' = ${idempotencyKey}`,
              ),
            ),
          ),
        ),
      )
      .limit(1);
    if (conflict)
      throw new CommandError("conflict", "Another Main Preview promotion is already active.");

    const now = new Date().toISOString();
    const record: StagingPromotionRecord = {
      id: commandID,
      ordinal: nextOrdinal,
      commitSha: previous.commitSha,
      previousRuntimeAttemptId: previous.previousRuntimeAttemptId,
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
      .set({ stagingPromotion: record })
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
      .set({ stagingPromotion: query`${changeModel.stagingPromotion} || ${patch}` })
      .where(
        and(
          eq(changeModel.id, changeID),
          query`${changeModel.stagingPromotion}->>'id' = ${promotionID}`,
        ),
      );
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
          'completedAt', COALESCE(NULLIF(${changeModel.stagingPromotion}->>'completedAt', '')::timestamptz, now()),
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

  async function failPromotion(change: PromotionChange, promotionID: string) {
    await patchChangePromotion(
      change.id,
      promotionID,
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
          gateKey: `blocked-promotion:${change.id}:${promotionID}`,
          summary: "Replacement Staging failed before readiness.",
        }),
      )
      .catch(reportFailure("Delivery promotion blocked gate notification failed"));
  }

  async function reconcilePromotionInner(
    change: PromotionChange,
    repository: ForgeRepository,
    allowStart: boolean,
  ) {
    const [row] = await database.db
      .select({
        promotion: changeModel.stagingPromotion,
        replacementState: runtimeAttempt.state,
      })
      .from(changeModel)
      .leftJoin(
        runtimeAttempt,
        eq(
          runtimeAttempt.id,
          query<string>`(${changeModel.stagingPromotion}->>'replacementRuntimeAttemptId')::uuid`,
        ),
      )
      .where(eq(changeModel.id, change.id));

    const current = row?.promotion;
    if (!current || current.state === "failed") return;
    const cleanupTarget = {
      id: current.id,
      previousAttemptID: current.previousRuntimeAttemptId,
      replacementAttemptID: current.replacementRuntimeAttemptId,
    };
    if (current.state === "succeeded") {
      if (!current.completedAt || current.lastError !== null)
        await cleanupDelivery(change, repository, cleanupTarget);
      return;
    }
    if (!current.replacementRuntimeAttemptId) {
      if (!allowStart) return;
      const started = await runtime.startStagingReplacement(
        current.id,
        current.createdBy ?? change.userID,
      );
      if (started?.state === "ready") {
        await reconcilePromotionInner(change, repository, false);
      }
      return;
    }
    if (row.replacementState === "failed" || row.replacementState === "stopped") {
      await failPromotion(change, current.id);
      return;
    }
    if (row.replacementState !== "ready") return;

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
          stagingPromotion: query`${changeModel.stagingPromotion} || jsonb_build_object(
            'state', 'succeeded',
            'activeKey', NULL::text,
            'completedAt', NULL::timestamptz,
            'updatedAt', now(),
            'lastError', NULL::text
          )`,
          state: "delivered",
          cancelRequestedAt: query`now()`,
          failure: null,
          version: query`${changeModel.version} + 1`,
        })
        .where(
          and(
            eq(changeModel.id, change.id),
            eq(changeModel.state, "delivering"),
            query`${changeModel.stagingPromotion}->>'id' = ${current.id}`,
          ),
        )
        .returning({ id: changeModel.id });
      if (!delivered) return false;
      await db
        .update(project)
        .set({
          stagingPreview: {
            state: "attached",
            revision: current.commitSha,
            runtimeAttemptId: current.replacementRuntimeAttemptId,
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
    if (transitioned) await cleanupDelivery(change, repository, cleanupTarget);
  }

  return function reconcilePromotion(change: PromotionChange, repository: ForgeRepository) {
    return reconcilePromotionInner(change, repository, true);
  };
}
