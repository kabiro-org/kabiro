import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import type { promotionRetryInput } from "#domain/change";
import type { candidateReviewRetryInput, verificationResumeInput } from "#domain/review";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { publishWorkspaceCandidate } from "../../agents/agent/api";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { deliveryViewSchema } from "./contracts";
import { approveDelivery, ensureCandidateReview } from "./controller-review";
import { createDeliveryCoordination } from "./integration";
import { createDeliveryPromotion, ensurePullRequest, reconcileMerge } from "./promotion";
import { retryDeliveryStep } from "./retry";
import {
  type AgentController,
  countFailedCorrections,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  failureMessage,
  getDeliveryView,
  listReconcilableChanges,
  loadDeliveryState,
  nextDeliveryAction,
  type RuntimeController,
} from "./state";
import { createDeliveryVerification } from "./verification";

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
  const ensureReview = (change: DeliveryState) =>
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
    void task.finally(() => void pending.delete(task)).catch(() => {});
    return task;
  }

  const reconcile = (changeID: string): Promise<void> => reconcileTracked(changeID).then(() => {});

  async function syncBaseBranch(change: DeliveryState, activeIntegration: DeliveryIntegration) {
    if (change.state !== "active") return change;
    const repository = forgeRepositoryFromURL(change.repositoryURL);
    const currentBase =
      typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repository)
        : await forge.getDefaultBranch(repository);
    if (currentBase.headSha === change.baseSHA) return change;
    if (!(await activeIntegration.reconcile(change.id, currentBase.headSha))) {
      await coordination.release(change.id);
      return null;
    }
    const updated = await loadDeliveryState(db, change.id);
    return updated && updated.baseSHA === currentBase.headSha ? updated : null;
  }

  async function settleReviewSlot(change: DeliveryState) {
    const refreshed = await loadDeliveryState(db, change.id);
    const review =
      refreshed?.verification?.state === "succeeded" &&
      refreshed.latestReview?.baseSHA === change.baseSHA
        ? refreshed.latestReview
        : null;
    if (review?.state === "passed") {
      const [updated] = await database.client<{ id: string }[]>`
        UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', ${change.commitSHA}::text)
        WHERE id=${change.id} AND state='active' AND (meta->>'deliveryWaitingSha') IS DISTINCT FROM ${change.commitSHA}::text RETURNING id`;
      if (updated) await notifyChangeById(db, change.id);
      await coordination.release(change.id);
    } else if (review && !["pending", "running"].includes(review.state)) {
      await coordination.release(change.id);
    }
  }

  const releaseIfIntegrated = async (changeID: string) => {
    if (integration) await coordination.release(changeID);
  };

  async function ensureVerificationAndReview(
    state: DeliveryState,
    pull: Awaited<ReturnType<typeof ensurePullRequest>>,
  ) {
    await verificationChecks.ensure(state, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged)
      await ensureReview(state);
  }

  async function reconcileIntegratedStep(
    state: DeliveryState,
    action: ReturnType<typeof nextDeliveryAction>,
    activeIntegration: DeliveryIntegration,
  ): Promise<{ done: true; progressed: boolean } | { done: false; state: DeliveryState }> {
    if (action.kind === "release-waiting") {
      await coordination.release(state.id);
      return { done: true, progressed: false };
    }
    if (action.kind === "review-with-open-threads") {
      await coordination.release(state.id);
      if (action.terminal) return { done: true, progressed: false };
      const pull = await ensurePullRequest(db, forge, allowedOwner, state);
      await ensureVerificationAndReview(state, pull);
      return { done: true, progressed: true };
    }
    if (!(await coordination.claim(state.projectID, state.id)))
      return { done: true, progressed: true };
    const synced = await syncBaseBranch(state, activeIntegration);
    if (!synced) return { done: true, progressed: true };
    return { done: false, state: synced };
  }

  async function reconcileActivePull(
    state: DeliveryState,
    action: ReturnType<typeof nextDeliveryAction>,
  ): Promise<boolean> {
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    if (action.kind === "reconcile-merge") {
      await reconcileMerge(database, db, forge, state, pull.repository);
      await reconcilePromotion(state, pull.repository);
      if (integration) {
        const after = await loadDeliveryState(db, state.id);
        if (after?.mergeState === "failed") await coordination.release(state.id);
      }
      return true;
    }
    await ensureVerificationAndReview(state, pull);
    if (integration) await settleReviewSlot(state);
    return true;
  }

  async function runReconcile(initial: DeliveryState): Promise<boolean> {
    let state = initial;
    let action = nextDeliveryAction(state);
    if (action.kind === "cancel") {
      await releaseIfIntegrated(state.id);
      await verificationChecks.cancel(state.id, forgeRepositoryFromURL(state.repositoryURL));
      return true;
    }
    if (action.kind === "noop") {
      await releaseIfIntegrated(state.id);
      return false;
    }
    await publishWorkspaceCandidate(database, state.id);
    await verificationChecks.cancel(
      state.id,
      forgeRepositoryFromURL(state.repositoryURL),
      state.commitSHA,
    );
    if (action.kind === "reconcile-delivered") {
      await reconcilePromotion(state, forgeRepositoryFromURL(state.repositoryURL));
      await releaseIfIntegrated(state.id);
      return true;
    }
    if (integration) {
      const step = await reconcileIntegratedStep(state, action, integration);
      if (step.done) return step.progressed;
      state = step.state;
      action = nextDeliveryAction(state);
    }
    return reconcileActivePull(state, action);
  }

  async function reconcilePass(changeID: string): Promise<boolean> {
    try {
      const initial = await loadDeliveryState(db, changeID);
      if (!initial) return false;
      if (!integration) return await runReconcile(initial);
      if (activeDeliveryProjects.has(initial.projectID)) return true;
      activeDeliveryProjects.add(initial.projectID);
      try {
        return await runReconcile(initial);
      } finally {
        activeDeliveryProjects.delete(initial.projectID);
      }
    } catch (cause) {
      if (integration) await coordination.release(changeID);
      const message = failureMessage(cause, "Delivery failed");
      const [failed] = await database.client<{ id: string }[]>`
        UPDATE kabiro.change SET failure=${message}, version=version+1
        WHERE id=${changeID} AND state NOT IN ('cancelled','delivered') AND failure IS DISTINCT FROM ${message} RETURNING id`;
      if (failed) await notifyChangeById(db, changeID);
      return false;
    }
  }

  return {
    async sweep(): Promise<boolean> {
      if (closed) return false;
      if (reconcilingAll) return true;
      reconcilingAll = true;
      try {
        const changes = await listReconcilableChanges(db);
        if (!changes.length) return false;
        const projects = new Map<string, string[]>();
        for (const c of changes)
          projects.set(c.projectID, [...(projects.get(c.projectID) ?? []), c.id]);
        let progressed = false;
        await runBounded([...projects.values()], 6, async (ids) => {
          for (const id of ids) if (await reconcileTracked(id)) progressed = true;
        });
        return progressed;
      } finally {
        reconcilingAll = false;
      }
    },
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
      const change = await loadDeliveryState(db, changeID);
      if (change)
        await verificationChecks.cancel(changeID, forgeRepositoryFromURL(change.repositoryURL));
    },
    // Stage 2: server-functions/coding.ts can unify these four 1-line delegates onto retryDeliveryStep.
    async retryPromotion(changeID: string, userID: string, commandID: string, promotionID: string) {
      const admitted = await retryDeliveryStep(database, changeID, userID, commandID, {
        kind: "promotion",
        promotionID,
        defaultHead: async (url) =>
          (await forge.getDefaultBranch(forgeRepositoryFromURL(url))).headSha,
      });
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
      const admitted = await retryDeliveryStep(database, changeID, userID, commandID, {
        kind: "bootstrap",
        verificationID,
        runtimeAttemptID,
      });
      if (admitted) await reconcile(changeID);
      return this.get(changeID);
    },
    async resumeChecks(
      changeID: string,
      userID: string,
      commandID: string,
      _verificationID: string,
      _stopID: string,
    ) {
      await retryDeliveryStep(database, changeID, userID, commandID, { kind: "resume-checks" });
      await reconcile(changeID);
      return this.get(changeID);
    },
    async retryReview(
      changeID: string,
      userID: string,
      commandID: string,
      previousReviewID: string,
    ) {
      await retryDeliveryStep(database, changeID, userID, commandID, {
        kind: "review",
        previousReviewID,
        agent,
      });
      return this.get(changeID);
    },
    async stopForTrash(changeID: string) {
      const change = await loadDeliveryState(db, changeID);
      if (!change) return;
      const repository = forgeRepositoryFromURL(change.repositoryURL);
      await verificationChecks.cancel(changeID, repository);
      const deadline = Date.now() + 60_000;
      while (running.has(changeID) || dirty.has(changeID)) {
        const remaining = deadline - Date.now();
        const active = remaining > 0 ? running.get(changeID) : undefined;
        if (!active) break;
        const timedOut = await Promise.race([
          active.then(
            () => false,
            () => false,
          ),
          Bun.sleep(remaining).then(() => true),
        ]);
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
