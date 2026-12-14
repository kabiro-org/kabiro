import { and, eq, sql as query, type SQL } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { change as changeModel, project, type StagingPromotionRecord, ticket } from "#db/schema";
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
export async function retryPromotion(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  commandID: string,
  promotionID: string,
  defaultHead: (repositoryURL: string) => Promise<string>,
) {
  const [target] = await database.client<{ projectID: string; repositoryURL: string }[]>`
    SELECT c.project_id AS "projectID", p.repository_url AS "repositoryURL"
    FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id
    JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL WHERE c.id=${changeID}`;
  if (!target) throw new CommandError("not-found", "Change not found");
  await database.client.begin((tx) => projectDevelopmentAuthorityIn(tx, userID, target.projectID));
  const headSHA = await defaultHead(target.repositoryURL);

  return database.client.begin(async (sql) => {
    // Lock project before change, ticket to match reconcilePromotion lock order.
    const [staging] = await sql<{ attemptID: string | null }[]>`
      SELECT (staging_preview->>'runtimeAttemptId')::uuid AS "attemptID"
      FROM kabiro.project WHERE id=${target.projectID} FOR NO KEY UPDATE`;
    const [change] = await sql<
      {
        projectID: string;
        state: string;
        meta: typeof changeModel.$inferSelect.meta;
        stagingPromotion: StagingPromotionRecord | null;
      }[]
    >`
      SELECT c.project_id AS "projectID", c.state, c.meta, c.staging_promotion AS "stagingPromotion"
      FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
      WHERE c.id=${changeID} FOR UPDATE OF c, t`;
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
      ? await sql<
          { state: string }[]
        >`SELECT state FROM kabiro.runtime_attempt WHERE id=${previous.replacementRuntimeAttemptId}`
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
    const [conflict] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.change WHERE project_id=${change.projectID}
        AND (staging_promotion->>'activeKey'=${activeKey}
          OR (id=${changeID} AND ((staging_promotion->>'ordinal')::int=${nextOrdinal} OR staging_promotion->>'idempotencyKey'=${idempotencyKey})))
      LIMIT 1`;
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
    await drizzleTransaction(sql)
      .update(changeModel)
      .set({ stagingPromotion: record })
      .where(eq(changeModel.id, changeID));
    await notifyChangeById(sql, changeID, { releases: true });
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
          ? database.client<
              { id: string; state: string }[]
            >`SELECT id, state FROM kabiro.runtime_attempt WHERE id IN ${database.client(runtimeIDs)}`
          : Promise.resolve([]),
        database.client<
          {
            id: string;
            runtimeAttemptID: string | null;
            runtimeState: string | null;
            runnerID: string | null;
          }[]
        >`
          SELECT v.id, v.runtime_attempt_id AS "runtimeAttemptID", a.state AS "runtimeState", v.meta->>'runnerId' AS "runnerID"
          FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
          WHERE v.change_id=${change.id}`,
      ]);
      const attemptStateByID = new Map(attemptRows.map((row) => [row.id, row.state]));
      const steps: Promise<unknown>[] = verificationRows.map((rec) =>
        stopVerificationResources({ db: database.db, runtime, forge }, repository, rec),
      );
      if (stopPreviousID && attemptStateByID.get(stopPreviousID) !== "stopped")
        steps.push(runtime.stop(stopPreviousID));
      const workspaceState = change.runtimeAttemptID
        ? attemptStateByID.get(change.runtimeAttemptID)
        : undefined;
      if (
        change.runtimeAttemptID &&
        (!workspaceState || !["paused", "stopped"].includes(workspaceState))
      )
        steps.push(runtime.pause(change.runtimeAttemptID));

      const settled = await Promise.allSettled(steps);
      settled.push(...(await Promise.allSettled([retireBranch(change.id)])));
      const failed = settled.find((item) => item.status === "rejected");
      if (failed) throw failed.reason;

      await patchChangePromotion(
        change.id,
        promotion.id,
        query`jsonb_build_object('lastError', NULL::text, 'completedAt', COALESCE(NULLIF(${changeModel.stagingPromotion}->>'completedAt','')::timestamptz, now()), 'updatedAt', now())`,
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
      query`jsonb_build_object('state', 'failed', 'activeKey', NULL::text, 'lastError', 'Replacement Staging failed before readiness', 'completedAt', now(), 'updatedAt', now())`,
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
    const [row] = await database.client<
      { promotion: StagingPromotionRecord | null; replacementState: string | null }[]
    >`
      SELECT c.staging_promotion AS promotion, a.state AS "replacementState"
      FROM kabiro.change c LEFT JOIN kabiro.runtime_attempt a ON a.id=(c.staging_promotion->>'replacementRuntimeAttemptId')::uuid
      WHERE c.id=${change.id}`;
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
      if (started?.state === "ready") await reconcilePromotionInner(change, repository, false);
      return;
    }
    if (row.replacementState === "failed" || row.replacementState === "stopped") {
      await failPromotion(change, current.id);
      return;
    }
    if (row.replacementState !== "ready") return;

    const transitioned = await database.client.begin(async (tx) => {
      const db = drizzleTransaction(tx);
      // Lock project (FOR NO KEY UPDATE) before change, ticket to match lock order.
      await tx`SELECT id FROM kabiro.project WHERE id=${change.projectID} FOR NO KEY UPDATE`;
      const [delivered] = await db
        .update(changeModel)
        .set({
          stagingPromotion: query`${changeModel.stagingPromotion} || jsonb_build_object('state', 'succeeded', 'activeKey', NULL::text, 'completedAt', NULL::timestamptz, 'updatedAt', now(), 'lastError', NULL::text)`,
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
      await broadcastWorkerGateIn(tx, {
        projectId: change.projectID,
        ticketId: change.ticketID,
        gate: "delivered",
        gateKey: `delivered:${change.id}`,
      });
      await notifyInvalidation(tx, [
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

  return (change: PromotionChange, repository: ForgeRepository) =>
    reconcilePromotionInner(change, repository, true);
}
