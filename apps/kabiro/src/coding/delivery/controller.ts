import { and, desc, eq, notInArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  candidateReview,
  change as changeTable,
  runtimeAttempt,
  verification as verificationTable,
} from "#db/schema";
import type { promotionRetryInput } from "#domain/change";
import type { candidateReviewRetryInput, verificationResumeInput } from "#domain/review";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { publishWorkspaceCandidate } from "../../agents/agent/api";
import type { BroadcastPhraser } from "../../agents/conversations/api";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { deliveryViewSchema } from "./contracts";
import { ensurePullRequest, reconcileMerge } from "./controller-pr";
import {
  type AgentController,
  countFailedCorrections,
  type Database,
  type DeliveryIntegration,
  failureMessage,
  getDeliveryView,
  hasOpenReviewThread,
  isChangeBlockedForDelivery,
  listReconcilableChanges,
  type RuntimeController,
  readDeliveryChange,
} from "./controller-projection";
import {
  approveDelivery,
  ensureCandidateReview,
  resumeDeliveryChecks,
  retryCandidateReview,
} from "./controller-review";
import { createDeliveryCoordination } from "./integration";
import { createDeliveryPromotion, retryPromotion } from "./promotion";
import { createDeliveryVerification, retryVerificationBootstrap } from "./verification";

type DeliveryChange = NonNullable<Awaited<ReturnType<typeof readDeliveryChange>>>;

const activeDeliveryProjects = new Set<string>();

export function createDeliveryController(
  database: Database,
  runtime: RuntimeController,
  agent: AgentController,
  retireBranch: (changeID: string) => Promise<void>,
  forgeBinding: { client: ReturnType<typeof createForgejoClient>; owner: string },
  integration?: DeliveryIntegration,
  options?: {
    access?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment">;
    broadcastPhraser?: BroadcastPhraser;
  },
) {
  const db = drizzleTransaction(database.client);
  const access = options?.access ?? createAccessController(database);
  const { client: forge, owner: allowedOwner } = forgeBinding;
  const reconcilePromotion = createDeliveryPromotion(
    database,
    runtime,
    forge,
    retireBranch,
    options?.broadcastPhraser,
  );
  const running = new Map<string, Promise<boolean>>();
  const dirty = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let reconcilingAll = false;
  const coordination = createDeliveryCoordination(database);
  const failedCorrections = (changeID: string) => countFailedCorrections(db, changeID);
  const verificationChecks = createDeliveryVerification(
    database,
    runtime,
    forge,
    agent,
    failedCorrections,
    options?.broadcastPhraser,
  );
  const changeRow = (changeID: string) => readDeliveryChange(db, changeID);
  const ensureReview = (change: DeliveryChange) =>
    ensureCandidateReview(db, agent, verificationChecks, failedCorrections, change);

  function reconcileTracked(changeID: string): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    const active = running.get(changeID);
    if (active) {
      dirty.add(changeID);
      return active;
    }
    const task = (async (): Promise<boolean> => {
      let progressed = false;
      try {
        do {
          dirty.delete(changeID);
          if (await reconcilePass(changeID)) progressed = true;
        } while (dirty.delete(changeID) && !closed);
        return progressed;
      } finally {
        running.delete(changeID);
      }
    })();
    running.set(changeID, task);
    pending.add(task);
    const settled = () => {
      pending.delete(task);
    };
    void task.then(settled, settled);
    return task;
  }

  function reconcile(changeID: string): Promise<void> {
    return reconcileTracked(changeID).then(() => {});
  }

  async function settleInactiveOrDeliveredChange(
    change: DeliveryChange,
  ): Promise<{ handled: boolean; progressed: boolean }> {
    if (change.trashed || ["cancelling", "cancelled"].includes(change.state)) {
      if (integration) await coordination.release(change.id);
      await verificationChecks.cancel(change.id, forgeRepositoryFromURL(change.repositoryURL));
      return { handled: true, progressed: true };
    }
    if (!change.commitSHA || change.state === "failed") {
      if (integration) await coordination.release(change.id);
      return { handled: true, progressed: false };
    }
    await publishWorkspaceCandidate(database, change.id);
    await verificationChecks.cancel(
      change.id,
      forgeRepositoryFromURL(change.repositoryURL),
      change.commitSHA,
    );
    if (change.state === "delivered") {
      await reconcilePromotion(change, forgeRepositoryFromURL(change.repositoryURL));
      if (integration) await coordination.release(change.id);
      return { handled: true, progressed: true };
    }
    return { handled: false, progressed: false };
  }

  async function resolveDeliveryWait(change: DeliveryChange): Promise<boolean> {
    if (
      !change.commitSHA ||
      change.state !== "active" ||
      change.deliveryWaitingSHA !== change.commitSHA
    ) {
      return true;
    }
    await coordination.release(change.id);
    return false;
  }

  async function hasTerminalCandidateReviewForCommit(change: DeliveryChange): Promise<boolean> {
    if (!change.commitSHA) return true;
    const [row] = await db
      .select({
        verificationState: verificationTable.state,
        runnerId: query<string | null>`${verificationTable.meta}->>'runnerId'`,
        verificationRepairPromptedAt: query<
          string | null
        >`${verificationTable.meta}->>'repairPromptedAt'`,
        runtimeState: runtimeAttempt.state,
        reviewState: candidateReview.state,
        reviewRepairPromptedAt: candidateReview.repairPromptedAt,
      })
      .from(verificationTable)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verificationTable.runtimeAttemptId))
      .leftJoin(
        candidateReview,
        and(
          eq(candidateReview.verificationId, verificationTable.id),
          eq(candidateReview.commitSha, change.commitSHA),
          query`${candidateReview.ordinal} = (SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id = ${verificationTable.id})`,
        ),
      )
      .where(
        and(
          eq(verificationTable.changeId, change.id),
          eq(verificationTable.commitSha, change.commitSHA),
        ),
      )
      .limit(1);
    if (!row) return false;
    const cleanupDone =
      row.runnerId === null && (row.runtimeState === null || row.runtimeState === "stopped");
    if (!cleanupDone) return false;
    if (row.verificationState === "cancelled") return true;
    if (row.verificationState === "failed") return row.verificationRepairPromptedAt !== null;
    if (row.verificationState !== "succeeded") return false;
    return (
      row.reviewState === "passed" ||
      row.reviewState === "incomplete" ||
      (row.reviewState === "changes-requested" && row.reviewRepairPromptedAt !== null)
    );
  }

  async function refreshOpenReviewCandidate(change: DeliveryChange): Promise<boolean> {
    // A human needs exact-candidate checks and QA to recheck a correction.
    // Do not integrate or hold the Project Delivery slot while they decide.
    await coordination.release(change.id);
    if (await hasTerminalCandidateReviewForCommit(change)) return false;
    const pull = await ensurePullRequest(db, forge, allowedOwner, change);
    await verificationChecks.ensure(change, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === change.commitSHA && !pull.pullRequest.merged) {
      await ensureReview(change);
    }
    return true;
  }

  async function syncActiveBaseBranch(
    change: DeliveryChange,
    activeIntegration: DeliveryIntegration,
  ): Promise<DeliveryChange | null> {
    if (change.state !== "active") return change;
    const currentBase = await forge.getDefaultBranch(forgeRepositoryFromURL(change.repositoryURL));
    if (currentBase.headSha === change.baseSHA) return change;
    if (!(await activeIntegration.reconcile(change.id, currentBase.headSha))) {
      await coordination.release(change.id);
      return null;
    }
    const updatedChange = await changeRow(change.id);
    if (!updatedChange || updatedChange.baseSHA !== currentBase.headSha) return null;
    return updatedChange;
  }

  async function claimIntegrationSlot(
    change: DeliveryChange,
    activeIntegration: DeliveryIntegration,
  ): Promise<{ change: DeliveryChange | null; progressed: boolean }> {
    if (!(await resolveDeliveryWait(change))) return { change: null, progressed: false };
    if (change.commitSHA) {
      const blocked = await isChangeBlockedForDelivery(database, change.id, change.commitSHA);
      if (blocked && change.state !== "delivering") {
        await coordination.release(change.id);
        return { change: null, progressed: false };
      }
    }
    if ((await hasOpenReviewThread(db, change.id)) && change.state !== "delivering") {
      const progressed = await refreshOpenReviewCandidate(change);
      return { change: null, progressed };
    }
    if (!(await coordination.claim(change.projectID, change.id))) {
      return { change: null, progressed: true };
    }
    const synced = await syncActiveBaseBranch(change, activeIntegration);
    return { change: synced, progressed: true };
  }

  async function hasPendingOrActiveMerge(changeID: string): Promise<boolean> {
    const merge = await db
      .select({
        exists: query<boolean>`(${changeTable.meta}->'merge' IS NOT NULL AND (${changeTable.meta}->'merge'->>'state') <> 'failed')`,
      })
      .from(changeTable)
      .where(eq(changeTable.id, changeID));
    return Boolean(merge[0]?.exists);
  }

  async function reconcileExistingMerge(
    change: DeliveryChange,
    repository: ForgeRepository,
  ): Promise<void> {
    await reconcileMerge(database, db, forge, change, repository);
    await reconcilePromotion(change, repository);
    if (!integration) return;
    const [terminal] = await db
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.id, change.id),
          query`${changeTable.meta}->'merge'->>'state' = 'failed'`,
        ),
      );
    if (terminal) await coordination.release(change.id);
  }

  async function settleIntegratedReviewOutcome(change: DeliveryChange): Promise<void> {
    const [review] = await db
      .select({ state: candidateReview.state })
      .from(candidateReview)
      .innerJoin(verificationTable, eq(verificationTable.id, candidateReview.verificationId))
      .where(
        and(
          eq(candidateReview.changeId, change.id),
          eq(candidateReview.commitSha, query`${change.commitSHA}`),
          eq(candidateReview.baseSha, change.baseSHA),
          eq(verificationTable.state, "succeeded"),
        ),
      )
      .orderBy(desc(candidateReview.createdAt), desc(candidateReview.ordinal))
      .limit(1);
    if (review?.state === "passed") {
      const updated = await db
        .update(changeTable)
        .set({
          meta: query`${changeTable.meta} || jsonb_build_object('deliveryWaitingSha', ${change.commitSHA}::text)`,
        })
        .where(
          and(
            eq(changeTable.id, change.id),
            eq(changeTable.state, "active"),
            query`(${changeTable.meta}->>'deliveryWaitingSha') IS DISTINCT FROM ${change.commitSHA}::text`,
          ),
        )
        .returning({ id: changeTable.id });
      if (updated.length > 0) await notifyChangeById(db, change.id);
      await coordination.release(change.id);
    } else if (review && !["pending", "running"].includes(review.state)) {
      await coordination.release(change.id);
    }
  }

  async function runReconcile(initial: DeliveryChange): Promise<boolean> {
    let change = initial;
    const settled = await settleInactiveOrDeliveredChange(change);
    if (settled.handled) return settled.progressed;
    if (integration) {
      const claimed = await claimIntegrationSlot(change, integration);
      if (!claimed.change) return claimed.progressed;
      change = claimed.change;
    }
    const pull = await ensurePullRequest(db, forge, allowedOwner, change);
    if (await hasPendingOrActiveMerge(change.id)) {
      await reconcileExistingMerge(change, pull.repository);
      return true;
    }
    await verificationChecks.ensure(change, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === change.commitSHA && !pull.pullRequest.merged) {
      await ensureReview(change);
    }
    if (integration) {
      await settleIntegratedReviewOutcome(change);
    }
    return true;
  }

  async function reconcilePass(changeID: string): Promise<boolean> {
    try {
      const initialChange = await changeRow(changeID);
      if (!initialChange) return false;
      if (integration) {
        if (activeDeliveryProjects.has(initialChange.projectID)) return true;
        activeDeliveryProjects.add(initialChange.projectID);
        try {
          return await runReconcile(initialChange);
        } finally {
          activeDeliveryProjects.delete(initialChange.projectID);
        }
      }
      return await runReconcile(initialChange);
    } catch (cause) {
      if (integration) await coordination.release(changeID);
      const message = failureMessage(cause, "Delivery failed");
      const failed = await db
        .update(changeTable)
        .set({ failure: message, version: query`${changeTable.version}+1` })
        .where(
          and(
            eq(changeTable.id, changeID),
            notInArray(changeTable.state, ["cancelled", "delivered"]),
            query`${changeTable.failure} IS DISTINCT FROM ${message}`,
          ),
        )
        .returning({ id: changeTable.id });
      if (failed.length > 0) await notifyChangeById(db, changeID);
      return false;
    }
  }

  async function reconcileAll(): Promise<boolean> {
    if (closed) return false;
    if (reconcilingAll) return true;
    reconcilingAll = true;
    try {
      const changes = await listReconcilableChanges(db);
      if (changes.length === 0) return false;
      // Let blocked work release its slot before the next independent candidate
      // competes for it. Overlapping sweeps cannot repeatedly starve that candidate.
      const projects = new Map<string, string[]>();
      for (const change of changes)
        projects.set(change.projectID, [...(projects.get(change.projectID) ?? []), change.id]);
      let progressed = false;
      await Promise.all(
        [...projects.values()].map(async (ids) => {
          for (const id of ids) {
            if (await reconcileTracked(id)) progressed = true;
          }
        }),
      );
      return progressed;
    } finally {
      reconcilingAll = false;
    }
  }

  const api = {
    async recover() {},
    sweep: reconcileAll,
    close() {
      closed = true;
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
    async approve(changeID: string, userID: string) {
      await approveDelivery(
        { database, db, forge, coordination, integration, reconcile, access },
        changeID,
        userID,
      );
      return this.get(changeID);
    },
    async cancel(changeID: string) {
      const change = await changeRow(changeID);
      if (!change) return;
      const repository = forgeRepositoryFromURL(change.repositoryURL);
      await verificationChecks.cancel(changeID, repository);
    },
    async retryPromotion(changeID: string, userID: string, commandID: string, promotionID: string) {
      const admitted = await retryPromotion(
        database,
        changeID,
        userID,
        commandID,
        promotionID,
        async (url) => (await forge.getDefaultBranch(forgeRepositoryFromURL(url))).headSha,
      );
      if (admitted) await reconcile(changeID);
      return this.get(changeID);
    },
    async retryBootstrap(
      changeID: string,
      userID: string,
      commandID: string,
      verificationID: string,
      runtimeAttemptID: string,
    ) {
      const admitted = await retryVerificationBootstrap(
        database,
        changeID,
        userID,
        commandID,
        verificationID,
        runtimeAttemptID,
      );
      if (admitted) await reconcile(changeID);
      return this.get(changeID);
    },
    async resumeChecks(
      changeID: string,
      userID: string,
      commandID: string,
      verificationID: string,
      stopID: string,
    ) {
      await resumeDeliveryChecks(database, changeID, userID, commandID, verificationID, stopID);
      await reconcile(changeID);
      return this.get(changeID);
    },
    async retryReview(
      changeID: string,
      userID: string,
      commandID: string,
      previousReviewID: string,
    ) {
      await retryCandidateReview(database, agent, changeID, userID, commandID, previousReviewID);
      return this.get(changeID);
    },
    async stopForTrash(changeID: string) {
      const change = await changeRow(changeID);
      if (!change) return;
      const repository = forgeRepositoryFromURL(change.repositoryURL);
      await verificationChecks.cancel(changeID, repository);
      const deadline = Date.now() + 60_000;
      while (running.has(changeID) || dirty.has(changeID)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const active = running.get(changeID);
        if (!active) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
          active.then(
            () => false,
            () => false,
          ),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), remaining);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (timedOut) break;
      }
      if (running.has(changeID) || dirty.has(changeID))
        throw new Error("Verification stop is not confirmed");
      // Observe late runner registration before allowing Restore, then revoke it.
      await verificationChecks.cancel(changeID, repository);
      await verificationChecks.revokeRetainedRunners(changeID, repository);
    },
    get(changeID: string) {
      return getDeliveryView(database, changeID);
    },
    reconcile,
  };
  return api;
}

export function createDeliveryService(options: {
  access: Pick<ReturnType<typeof createAccessController>, "requireChange" | "requireDevelopment">;
  controller: Pick<
    ReturnType<typeof createDeliveryController>,
    "get" | "approve" | "retryReview" | "retryPromotion" | "resumeChecks" | "retryBootstrap"
  >;
}) {
  const dto = (value: Record<string, unknown> | null) => {
    if (!value) throw new CommandError("not-found", "Change not found");
    return deliveryViewSchema.parse({
      ...value,
      approvedAt:
        value["approvedAt"] instanceof Date
          ? value["approvedAt"].toISOString()
          : value["approvedAt"],
    });
  };
  return {
    async get(userID: string, changeID: string) {
      await options.access.requireChange(userID, changeID);
      return dto(await options.controller.get(changeID));
    },
    async approve(userID: string, changeID: string) {
      return dto(await options.controller.approve(changeID, userID));
    },
    async retryReview(
      userID: string,
      changeID: string,
      input: z.output<typeof candidateReviewRetryInput>,
    ) {
      return dto(
        await options.controller.retryReview(changeID, userID, input.commandId, input.reviewId),
      );
    },
    async retryPromotion(
      userID: string,
      changeID: string,
      input: z.output<typeof promotionRetryInput>,
    ) {
      return dto(
        await options.controller.retryPromotion(
          changeID,
          userID,
          input.commandId,
          input.promotionId,
        ),
      );
    },
    async resumeChecks(
      userID: string,
      changeID: string,
      input: z.output<typeof verificationResumeInput>,
    ) {
      if ("runtimeAttemptId" in input)
        return dto(
          await options.controller.retryBootstrap(
            changeID,
            userID,
            input.commandId,
            input.verificationId,
            input.runtimeAttemptId,
          ),
        );
      return dto(
        await options.controller.resumeChecks(
          changeID,
          userID,
          input.commandId,
          input.verificationId,
          input.stopId,
        ),
      );
    },
  };
}
