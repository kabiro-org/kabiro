import { sql as query } from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import type { promotionRetryInput } from "#domain/change";
import type { candidateReviewRetryInput, verificationResumeInput } from "#domain/review";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { publishWorkspaceCandidate } from "../../agents/agent/api";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { deliveryViewSchema } from "./contracts";
import { ensurePullRequest, reconcileMerge } from "./controller-pr";
import {
  type AgentController,
  countFailedCorrections,
  type Database,
  type DeliveryChangeRow,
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

const activeDeliveryProjects = new Set<string>();

export function createDeliveryController(
  database: Database,
  runtime: RuntimeController,
  agent: AgentController,
  retireBranch: (changeID: string) => Promise<void>,
  forgeBinding: { client: ReturnType<typeof createForgejoClient>; owner: string },
  integration?: DeliveryIntegration,
  options?: { access?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment"> },
) {
  const db = drizzleTransaction(database.client);
  const access = options?.access ?? createAccessController(database);
  const { client: forge, owner: allowedOwner } = forgeBinding;
  const reconcilePromotion = createDeliveryPromotion(database, runtime, forge, retireBranch);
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
  );
  const changeRow = (changeID: string) => readDeliveryChange(db, changeID);
  const ensureReview = (change: DeliveryChangeRow) =>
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
    const settled = () => void pending.delete(task);
    void task.then(settled, settled);
    return task;
  }

  const reconcile = (changeID: string): Promise<void> => reconcileTracked(changeID).then(() => {});

  async function settleInactiveOrDeliveredChange(
    change: DeliveryChangeRow,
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

  async function hasTerminalCandidateReviewForCommit(change: DeliveryChangeRow): Promise<boolean> {
    if (!change.commitSHA) return true;
    const [row] = await database.client<
      {
        verificationState: string;
        runnerId: string | null;
        verificationRepairPromptedAt: string | null;
        runtimeState: string | null;
        reviewState: string | null;
        reviewRepairPromptedAt: Date | null;
      }[]
    >`
      SELECT v.state AS "verificationState", v.meta->>'runnerId' AS "runnerId",
        v.meta->>'repairPromptedAt' AS "verificationRepairPromptedAt",
        a.state AS "runtimeState", r.state AS "reviewState", r.repair_prompted_at AS "reviewRepairPromptedAt"
      FROM kabiro.verification v
      LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
      LEFT JOIN kabiro.candidate_review r ON r.verification_id=v.id AND r.commit_sha=${change.commitSHA}
        AND r.ordinal=(SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id=v.id)
      WHERE v.change_id=${change.id} AND v.commit_sha=${change.commitSHA} LIMIT 1`;
    if (
      !row ||
      row.runnerId !== null ||
      (row.runtimeState !== null && row.runtimeState !== "stopped")
    )
      return false;
    if (row.verificationState === "cancelled") return true;
    if (row.verificationState === "failed") return row.verificationRepairPromptedAt !== null;
    if (row.verificationState !== "succeeded") return false;
    return (
      row.reviewState === "passed" ||
      row.reviewState === "incomplete" ||
      (row.reviewState === "changes-requested" && row.reviewRepairPromptedAt !== null)
    );
  }

  async function syncActiveBaseBranch(
    change: DeliveryChangeRow,
    activeIntegration: DeliveryIntegration,
  ): Promise<DeliveryChangeRow | null> {
    if (change.state !== "active") return change;
    const currentBase = await forge.getDefaultBranch(forgeRepositoryFromURL(change.repositoryURL));
    if (currentBase.headSha === change.baseSHA) return change;
    if (!(await activeIntegration.reconcile(change.id, currentBase.headSha))) {
      await coordination.release(change.id);
      return null;
    }
    const updated = await changeRow(change.id);
    return updated && updated.baseSHA === currentBase.headSha ? updated : null;
  }

  async function claimIntegrationSlot(
    change: DeliveryChangeRow,
    activeIntegration: DeliveryIntegration,
  ): Promise<{ change: DeliveryChangeRow | null; progressed: boolean }> {
    const waitingOrBlocked =
      change.commitSHA &&
      ((change.state === "active" && change.deliveryWaitingSHA === change.commitSHA) ||
        (change.state !== "delivering" &&
          (await isChangeBlockedForDelivery(db, change.id, { commitSHA: change.commitSHA }))));
    if (waitingOrBlocked) {
      await coordination.release(change.id);
      return { change: null, progressed: false };
    }
    if (change.state !== "delivering" && (await hasOpenReviewThread(db, change.id))) {
      await coordination.release(change.id);
      if (await hasTerminalCandidateReviewForCommit(change))
        return { change: null, progressed: false };
      const pull = await ensurePullRequest(db, forge, allowedOwner, change);
      await verificationChecks.ensure(change, pull.repository, pull.pullRequest);
      if (pull.pullRequest.headSha === change.commitSHA && !pull.pullRequest.merged)
        await ensureReview(change);
      return { change: null, progressed: true };
    }
    if (!(await coordination.claim(change.projectID, change.id)))
      return { change: null, progressed: true };
    return { change: await syncActiveBaseBranch(change, activeIntegration), progressed: true };
  }

  async function reconcileExistingMerge(change: DeliveryChangeRow, repository: ForgeRepository) {
    await reconcileMerge(database, db, forge, change, repository);
    await reconcilePromotion(change, repository);
    if (!integration) return;
    const [terminal] = await database.client<{ id: string }[]>`
      SELECT id FROM kabiro.change WHERE id=${change.id} AND meta->'merge'->>'state'='failed'`;
    if (terminal) await coordination.release(change.id);
  }

  async function settleIntegratedReviewOutcome(change: DeliveryChangeRow) {
    const [review] = await database.client<{ state: string }[]>`
      SELECT r.state FROM kabiro.candidate_review r JOIN kabiro.verification v ON v.id=r.verification_id
      WHERE r.change_id=${change.id} AND r.commit_sha=${change.commitSHA} AND r.base_sha=${change.baseSHA} AND v.state='succeeded'
      ORDER BY r.created_at DESC, r.ordinal DESC LIMIT 1`;
    if (review?.state === "passed") {
      const updated = await database.client<{ id: string }[]>`
        UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', ${change.commitSHA}::text)
        WHERE id=${change.id} AND state='active' AND (meta->>'deliveryWaitingSha') IS DISTINCT FROM ${change.commitSHA}::text
        RETURNING id`;
      if (updated.length > 0) await notifyChangeById(db, change.id);
      await coordination.release(change.id);
    } else if (review && !["pending", "running"].includes(review.state)) {
      await coordination.release(change.id);
    }
  }

  async function runReconcile(initial: DeliveryChangeRow): Promise<boolean> {
    let change = initial;
    const settled = await settleInactiveOrDeliveredChange(change);
    if (settled.handled) return settled.progressed;
    if (integration) {
      const claimed = await claimIntegrationSlot(change, integration);
      if (!claimed.change) return claimed.progressed;
      change = claimed.change;
    }
    const pull = await ensurePullRequest(db, forge, allowedOwner, change);
    const [merge] = await db.execute<{ exists: boolean }>(
      query`SELECT (meta->'merge' IS NOT NULL AND (meta->'merge'->>'state')<>'failed') AS exists FROM kabiro.change WHERE id=${change.id}`,
    );
    if (merge?.exists) {
      await reconcileExistingMerge(change, pull.repository);
      return true;
    }
    await verificationChecks.ensure(change, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === change.commitSHA && !pull.pullRequest.merged)
      await ensureReview(change);
    if (integration) await settleIntegratedReviewOutcome(change);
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
      const failed = await database.client<{ id: string }[]>`
        UPDATE kabiro.change SET failure=${message}, version=version+1
        WHERE id=${changeID} AND state NOT IN ('cancelled','delivered') AND failure IS DISTINCT FROM ${message}
        RETURNING id`;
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
      const projects = new Map<string, string[]>();
      for (const change of changes)
        projects.set(change.projectID, [...(projects.get(change.projectID) ?? []), change.id]);
      let progressed = false;
      await Promise.all(
        [...projects.values()].map(async (ids) => {
          for (const id of ids) if (await reconcileTracked(id)) progressed = true;
        }),
      );
      return progressed;
    } finally {
      reconcilingAll = false;
    }
  }

  return {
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
      if (change)
        await verificationChecks.cancel(changeID, forgeRepositoryFromURL(change.repositoryURL));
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
      if (
        await retryVerificationBootstrap(
          database,
          changeID,
          userID,
          commandID,
          verificationID,
          runtimeAttemptID,
        )
      )
        await reconcile(changeID);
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
        const active = remaining > 0 ? running.get(changeID) : undefined;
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
      await verificationChecks.cancel(changeID, repository);
      await verificationChecks.revokeRetainedRunners(changeID, repository);
    },
    get: (changeID: string) => getDeliveryView(database, changeID),
    reconcile,
  };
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
    approve: async (userID: string, changeID: string) =>
      dto(await options.controller.approve(changeID, userID)),
    retryReview: async (
      userID: string,
      changeID: string,
      input: z.output<typeof candidateReviewRetryInput>,
    ) =>
      dto(await options.controller.retryReview(changeID, userID, input.commandId, input.reviewId)),
    retryPromotion: async (
      userID: string,
      changeID: string,
      input: z.output<typeof promotionRetryInput>,
    ) =>
      dto(
        await options.controller.retryPromotion(
          changeID,
          userID,
          input.commandId,
          input.promotionId,
        ),
      ),
    resumeChecks: async (
      userID: string,
      changeID: string,
      input: z.output<typeof verificationResumeInput>,
    ) =>
      dto(
        "runtimeAttemptId" in input
          ? await options.controller.retryBootstrap(
              changeID,
              userID,
              input.commandId,
              input.verificationId,
              input.runtimeAttemptId,
            )
          : await options.controller.resumeChecks(
              changeID,
              userID,
              input.commandId,
              input.verificationId,
              input.stopId,
            ),
      ),
  };
}
