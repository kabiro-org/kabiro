import { and, eq, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  auditEvent,
  change as changeModel,
  operation as operationTable,
  runtimeAttempt,
  ticket,
  verification,
} from "#db/schema";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { type BroadcastPhraser, broadcastWorkerGateIn } from "../conversations/api";
import { reportFailure } from "../failure-log";
import type { RuntimeAttemptView } from "../runtime/types";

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
  const bounded = (value: string) => (value.length <= 2000 ? value : `${value.slice(0, 1999)}…`);
  async function reconcilePromotion(change: PromotionChange, repository: ForgeRepository) {
    // The native view selects the current immutable promotion attempt.
    const rows = await database.db
      .select({
        id: query<string>`promotion.id`,
        commitSHA: query<string>`promotion.commit_sha`,
        state: query<string>`promotion.state`,
        lastError: query<string | null>`promotion.last_error`,
        previousAttemptID: query<string | null>`promotion.previous_runtime_attempt_id`,
        replacementAttemptID: query<string | null>`promotion.replacement_runtime_attempt_id`,
        replacementState: runtimeAttempt.state,
        retryActorID: auditEvent.actorId,
      })
      .from(query`kabiro.current_promotion promotion`)
      .leftJoin(
        auditEvent,
        and(
          eq(auditEvent.id, query`promotion.retry_command_id`),
          eq(auditEvent.kind, "usage.policy_command"),
        ),
      )
      .leftJoin(
        runtimeAttempt,
        eq(runtimeAttempt.id, query`promotion.replacement_runtime_attempt_id`),
      )
      .where(eq(query`promotion.change_id`, change.id));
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
        .update(operationTable)
        .set({
          state: "failed",
          activeKey: null,
          error: "Replacement Staging failed before readiness",
          completedAt: query`now()`,
          updatedAt: query`now()`,
        })
        .where(
          and(eq(operationTable.id, promotion.id), eq(operationTable.kind, "delivery.promotion")),
        );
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
        .update(operationTable)
        .set({ state: "switching", updatedAt: query`now()` })
        .where(
          and(
            eq(operationTable.id, promotion.id),
            eq(operationTable.kind, "delivery.promotion"),
            eq(operationTable.state, "starting"),
          ),
        );
      await db
        .update(operationTable)
        .set({
          state: promotion.replacementAttemptID ? "attached" : "pending",
          payload: query`jsonb_build_object(
            'projectId', ${change.projectID}::text,
            'revision', ${promotion.commitSHA}::text,
            'runtimeAttemptId', ${promotion.replacementAttemptID}::text
          )`,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(operationTable.kind, "delivery.staging_preview"),
            eq(operationTable.scopeType, "project"),
            eq(operationTable.scopeId, change.projectID),
            eq(operationTable.idempotencyKey, `delivery.staging_preview:${change.projectID}`),
          ),
        );
      await db
        .update(operationTable)
        .set({
          state: "succeeded",
          activeKey: null,
          completedAt: query`now()`,
          updatedAt: query`now()`,
          error: "Delivery cleanup pending",
        })
        .where(
          and(eq(operationTable.id, promotion.id), eq(operationTable.kind, "delivery.promotion")),
        );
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
        runnerID: verification.runnerId,
      })
      .from(verification)
      .where(eq(verification.changeId, changeID));
    const steps: Promise<unknown>[] = [];
    for (const recorded of verifications) {
      if (recorded.runtimeAttemptID) steps.push(runtime.stop(recorded.runtimeAttemptID));
      if (recorded.runnerID) {
        steps.push(
          forge
            .deleteRunner(repository, Number(recorded.runnerID))
            .then(() =>
              database.db
                .update(verification)
                .set({ runnerId: null, updatedAt: query`now()` })
                .where(eq(verification.id, recorded.id)),
            ),
        );
      }
    }
    return steps;
  }

  async function updatePromotionCleanupOperation(
    promotionID: string,
    completedNow: Record<string, true>,
    includeResult: boolean,
    error: string | null,
  ) {
    await database.db
      .update(operationTable)
      .set({
        ...(includeResult
          ? {
              result: query`COALESCE(${operationTable.result}, '{}'::jsonb) || ${JSON.stringify(completedNow)}::jsonb`,
            }
          : {}),
        error,
        updatedAt: query`now()`,
      })
      .where(
        and(eq(operationTable.id, promotionID), eq(operationTable.kind, "delivery.promotion")),
      );
  }

  async function cleanupDelivery(
    change: PromotionChange,
    repository: ForgeRepository,
    promotion: { id: string; previousAttemptID: string | null },
  ) {
    type CleanupFlag = "stoppedPreviousStaging" | "pausedWorkspace" | "retiredBranch";
    const completedNow: Partial<Record<CleanupFlag, true>> = {};
    let persistedNow = false;
    const hasCompletedNow = () => !persistedNow && Object.keys(completedNow).length > 0;
    const persistFlags = async () => {
      if (!hasCompletedNow()) return;
      await database.db
        .update(operationTable)
        .set({
          result: query`COALESCE(${operationTable.result}, '{}'::jsonb) || ${JSON.stringify(completedNow)}::jsonb`,
          updatedAt: query`now()`,
        })
        .where(
          and(eq(operationTable.id, promotion.id), eq(operationTable.kind, "delivery.promotion")),
        );
      persistedNow = true;
    };
    try {
      const [existing] = await database.db
        .select({ result: operationTable.result })
        .from(operationTable)
        .where(
          and(eq(operationTable.id, promotion.id), eq(operationTable.kind, "delivery.promotion")),
        );
      const prior = existing?.result ?? {};
      const done = (flag: CleanupFlag) => prior[flag] === true;
      const mark = (flag: CleanupFlag) => {
        completedNow[flag] = true;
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
      if (failures.length) {
        await persistFlags();
        throw failures[0];
      }
      await updatePromotionCleanupOperation(promotion.id, completedNow, hasCompletedNow(), null);
    } catch (cause) {
      await updatePromotionCleanupOperation(
        promotion.id,
        completedNow,
        hasCompletedNow(),
        bounded(cause instanceof Error ? cause.message : "Delivery cleanup failed"),
      );
    }
  }
  return reconcilePromotion;
}
