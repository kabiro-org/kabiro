import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import type { promotionRetryInput } from "#domain/change";
import type { candidateReviewRetryInput, verificationResumeInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import { publishWorkspaceCandidate } from "../../agents/agent/api";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import { deliveryViewSchema } from "./contracts";
import { approveDelivery, ensureCandidateReview } from "./controller-review";
import { createDeliveryCoordination } from "./integration";
import { createDeliveryPromotion, ensurePullRequest, reconcileMerge } from "./promotion";
import { type RetryDeliveryStep, retryDeliveryStep } from "./retry";
import {
  type AgentController,
  countFailedCorrections,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  getDeliveryView,
  listReconcilableChanges,
  loadDeliveryState,
  nextDeliveryAction,
  type RuntimeController,
} from "./state";
import { createDeliveryVerification } from "./verification";

export function createDeliveryController(
  database: Database,
  runtime: RuntimeController,
  agent: AgentController,
  retireBranch: (changeID: string) => Promise<void>,
  forgeBinding: { client: ForgeClient; owner: string },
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
  const projectQueue = createKeyedQueue();
  let [closed, reconcilingAll] = [false, false];
  let closing: Promise<void> | undefined;
  const coordination = createDeliveryCoordination(database);
  const failedCorrections = (changeID: string) => countFailedCorrections(db, changeID);
  const checks = createDeliveryVerification(database, runtime, forge, agent, failedCorrections);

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
    const repo = forgeRepositoryFromURL(change.repositoryURL);
    const base =
      typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repo)
        : await forge.getDefaultBranch(repo);
    if (base.headSha === change.baseSHA) return change;
    if (!(await activeIntegration.reconcile(change.id, base.headSha))) {
      await coordination.release(change.id);
      return null;
    }
    const updated = await loadDeliveryState(database.client, change.id);
    return updated && updated.baseSHA === base.headSha ? updated : null;
  }

  async function settleReviewSlot(change: DeliveryState) {
    const refreshed = await loadDeliveryState(database.client, change.id);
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

  async function checkAndReview(
    state: DeliveryState,
    pull: Awaited<ReturnType<typeof ensurePullRequest>>,
  ) {
    await checks.ensure(state, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged)
      await ensureCandidateReview(db, agent, checks, failedCorrections, state);
  }

  async function prepareIntegrated(
    state: DeliveryState,
    action: ReturnType<typeof nextDeliveryAction>,
    activeIntegration: DeliveryIntegration,
  ): Promise<DeliveryState | boolean> {
    if (action.kind === "release-waiting") {
      await coordination.release(state.id);
      return false;
    }
    if (action.kind === "review-with-open-threads") {
      await coordination.release(state.id);
      if (action.terminal) return false;
      await checkAndReview(state, await ensurePullRequest(db, forge, allowedOwner, state));
      return true;
    }
    if (!(await coordination.claim(state.projectID, state.id))) return true;
    return (await syncBaseBranch(state, activeIntegration)) ?? true;
  }

  async function reconcileActivePull(
    state: DeliveryState,
    action: ReturnType<typeof nextDeliveryAction>,
  ) {
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    if (action.kind === "reconcile-merge") {
      await reconcileMerge(database, forge, state, pull.repository);
      await reconcilePromotion(state, pull.repository);
      if (
        integration &&
        (await loadDeliveryState(database.client, state.id))?.mergeState === "failed"
      )
        await coordination.release(state.id);
      return true;
    }
    await checkAndReview(state, pull);
    if (integration) await settleReviewSlot(state);
    return true;
  }

  async function runReconcile(initial: DeliveryState): Promise<boolean> {
    let state = initial;
    let action = nextDeliveryAction(state);
    const repo = forgeRepositoryFromURL(state.repositoryURL);
    if (action.kind === "cancel" || action.kind === "noop") {
      if (integration) await coordination.release(state.id);
      if (action.kind === "cancel") await checks.cancel(state.id, repo);
      return action.kind === "cancel";
    }
    await publishWorkspaceCandidate(database, state.id);
    await checks.cancel(state.id, repo, state.commitSHA);
    if (action.kind === "reconcile-delivered") {
      await reconcilePromotion(state, repo);
      if (integration) await coordination.release(state.id);
      return true;
    }
    if (integration) {
      const next = await prepareIntegrated(state, action, integration);
      if (typeof next === "boolean") return next;
      state = next;
      action = nextDeliveryAction(state);
    }
    return reconcileActivePull(state, action);
  }

  async function reconcilePass(changeID: string): Promise<boolean> {
    try {
      const initial = await loadDeliveryState(database.client, changeID);
      if (!initial) return false;
      if (!integration) return await runReconcile(initial);
      return await projectQueue.run(initial.projectID, async () => {
        if (closed) return false;
        const current = await loadDeliveryState(database.client, changeID);
        return current ? await runReconcile(current) : false;
      });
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
        const byProject = new Map<string, string[]>();
        for (const c of changes)
          byProject.set(c.projectID, [...(byProject.get(c.projectID) ?? []), c.id]);
        let progressed = false;
        await runBounded([...byProject.values()], 6, async (ids) => {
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
      return getDeliveryView(database, changeID);
    },
    async cancel(changeID: string) {
      const change = await loadDeliveryState(database.client, changeID);
      if (change) await checks.cancel(changeID, forgeRepositoryFromURL(change.repositoryURL));
    },
    async retryStep(
      changeID: string,
      userID: string,
      commandID: string,
      step:
        | { kind: "promotion"; promotionID: string }
        | { kind: "bootstrap"; verificationID: string; runtimeAttemptID: string }
        | { kind: "resume-checks" }
        | { kind: "review"; previousReviewID: string },
    ) {
      const resolved: RetryDeliveryStep =
        step.kind === "promotion"
          ? {
              ...step,
              defaultHead: async (url) =>
                (await forge.getDefaultBranch(forgeRepositoryFromURL(url))).headSha,
            }
          : step.kind === "review"
            ? { ...step, agent }
            : step;
      const admitted = await retryDeliveryStep(database, changeID, userID, commandID, resolved);
      if (step.kind === "resume-checks" || (admitted && step.kind !== "review"))
        await reconcile(changeID);
      return getDeliveryView(database, changeID);
    },
    async stopForTrash(changeID: string) {
      const change = await loadDeliveryState(database.client, changeID);
      if (!change) return;
      const repo = forgeRepositoryFromURL(change.repositoryURL);
      await checks.cancel(changeID, repo);
      const deadline = Date.now() + 60_000;
      while (running.has(changeID) || dirty.has(changeID)) {
        const rem = deadline - Date.now();
        const active = rem > 0 ? running.get(changeID) : undefined;
        if (
          !active ||
          (await Promise.race([
            active.then(
              () => false,
              () => false,
            ),
            Bun.sleep(rem).then(() => true),
          ]))
        )
          break;
      }
      if (running.has(changeID) || dirty.has(changeID))
        throw new Error("Verification stop is not confirmed");
      await checks.cancel(changeID, repo);
      await checks.revokeRetainedRunners(changeID, repo);
    },
    get: (changeID: string) => getDeliveryView(database, changeID),
    reconcile,
  };
}

export function createDeliveryService(options: {
  access: Pick<ReturnType<typeof createAccessController>, "requireChange" | "requireDevelopment">;
  controller: Pick<ReturnType<typeof createDeliveryController>, "get" | "approve" | "retryStep">;
}) {
  const dto = (value: Record<string, unknown> | null) => {
    if (!value) throw new CommandError("not-found", "Change not found");
    const approvedAt = value["approvedAt"];
    return deliveryViewSchema.parse({
      ...value,
      approvedAt: approvedAt instanceof Date ? approvedAt.toISOString() : approvedAt,
    });
  };
  const retry = (
    userID: string,
    changeID: string,
    cmd: string,
    step: Parameters<typeof options.controller.retryStep>[3],
  ) => options.controller.retryStep(changeID, userID, cmd, step).then(dto);
  return {
    async get(userID: string, changeID: string) {
      await options.access.requireChange(userID, changeID);
      return dto(await options.controller.get(changeID));
    },
    approve: (u: string, c: string) => options.controller.approve(c, u).then(dto),
    retryReview: (u: string, c: string, i: z.output<typeof candidateReviewRetryInput>) =>
      retry(u, c, i.commandId, { kind: "review", previousReviewID: i.reviewId }),
    retryPromotion: (u: string, c: string, i: z.output<typeof promotionRetryInput>) =>
      retry(u, c, i.commandId, { kind: "promotion", promotionID: i.promotionId }),
    resumeChecks: (u: string, c: string, i: z.output<typeof verificationResumeInput>) =>
      retry(
        u,
        c,
        i.commandId,
        "runtimeAttemptId" in i
          ? {
              kind: "bootstrap",
              verificationID: i.verificationId,
              runtimeAttemptID: i.runtimeAttemptId,
            }
          : { kind: "resume-checks" },
      ),
  };
}
