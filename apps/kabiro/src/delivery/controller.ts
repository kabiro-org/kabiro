import { and, desc, eq, exists, ne, notInArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction, withTryAdvisoryLock } from "#db/client";
import {
  candidateReview,
  change as changeTable,
  operation as operationTable,
  verification as verificationTable,
} from "#db/schema";
import type { deliveryDelegationInput } from "#domain/change/delivery";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { createAccessController } from "../access/api";
import { publishWorkspaceCandidate } from "../agent/api";
import { CommandError } from "../command-error";
import type { BroadcastPhraser } from "../conversations/api";
import { approveDelivery } from "./controller-approval";
import { ensurePullRequest, reconcileMerge, recoverDeliveryOperations } from "./controller-pr";
import {
  countFailedCorrections,
  getDeliveryView,
  hasOpenReviewThread,
  isChangeBlockedForDelivery,
  listReconcilableChanges,
  readDeliveryChange,
} from "./controller-projection";
import {
  ensureCandidateReview,
  resumeDeliveryChecks,
  retryCandidateReview,
} from "./controller-review";
import {
  type AgentController,
  type Database,
  type DeliveryIntegration,
  failureMessage,
  type RuntimeController,
} from "./controller-types";
import { createDeliveryCoordination } from "./coordination";
import { createDeliveryPromotion } from "./promotion";
import { retryPromotion } from "./promotion-retry";
import { createDeliveryVerification } from "./verification";
import { retryVerificationBootstrap } from "./verification-retry";

type DeliveryChange = NonNullable<Awaited<ReturnType<typeof readDeliveryChange>>>;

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
  const running = new Set<string>();
  const dirty = new Set<string>();
  const pending = new Set<Promise<void>>();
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

  function reconcile(changeID: string): Promise<void> {
    if (closed) return Promise.resolve();
    const task = reconcileChange(changeID);
    pending.add(task);
    const settled = () => {
      pending.delete(task);
    };
    void task.then(settled, settled);
    return task;
  }

  async function reconcileChange(changeID: string) {
    if (running.has(changeID)) {
      dirty.add(changeID);
      return;
    }
    running.add(changeID);
    try {
      do {
        dirty.delete(changeID);
        await reconcilePass(changeID);
      } while (dirty.delete(changeID) && !closed);
    } finally {
      running.delete(changeID);
    }
  }

  async function settleInactiveOrDeliveredChange(change: DeliveryChange): Promise<boolean> {
    if (change.trashed || ["cancelling", "cancelled"].includes(change.state)) {
      if (integration) await coordination.release(change.id);
      await verificationChecks.cancel(change.id, forgeRepositoryFromURL(change.repositoryURL));
      return true;
    }
    if (!change.commitSHA || change.state === "failed") {
      if (integration) await coordination.release(change.id);
      return true;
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
      return true;
    }
    return false;
  }

  async function resolveDeliveryWait(change: DeliveryChange): Promise<boolean> {
    if (
      !change.commitSHA ||
      change.state !== "active" ||
      change.deliveryWaitingSHA !== change.commitSHA
    ) {
      return true;
    }
    const policy = await coordination.activePolicy(change.projectID);
    if ((policy?.id ?? null) === change.deliveryWaitingPolicyID) {
      await coordination.release(change.id);
      return false;
    }
    await db
      .update(changeTable)
      .set({ deliveryWaitingSha: null, deliveryWaitingPolicyId: null })
      .where(
        and(eq(changeTable.id, change.id), eq(changeTable.deliveryWaitingSha, change.commitSHA)),
      );
    return true;
  }

  async function refreshOpenReviewCandidate(change: DeliveryChange): Promise<void> {
    // A human needs exact-candidate checks and QA to recheck a correction.
    // Do not integrate or hold the Project Delivery slot while they decide.
    await coordination.release(change.id);
    const pull = await ensurePullRequest(db, forge, allowedOwner, change);
    if (!pull) return;
    await verificationChecks.ensure(change, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === change.commitSHA && !pull.pullRequest.merged) {
      await ensureReview(change);
    }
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
  ): Promise<DeliveryChange | null> {
    if (!(await resolveDeliveryWait(change))) return null;
    if (change.commitSHA) {
      const blocked = await isChangeBlockedForDelivery(database, change.id, change.commitSHA);
      if (blocked && change.state !== "delivering") {
        await coordination.release(change.id);
        return null;
      }
    }
    if ((await hasOpenReviewThread(db, change.id)) && change.state !== "delivering") {
      await refreshOpenReviewCandidate(change);
      return null;
    }
    if (!(await coordination.claim(change.projectID, change.id))) return null;
    return syncActiveBaseBranch(change, activeIntegration);
  }

  async function hasPendingOrActiveMerge(changeID: string): Promise<boolean> {
    const merge = await db
      .select({
        exists: exists(
          db
            .select({ id: operationTable.id })
            .from(operationTable)
            .where(
              and(
                eq(operationTable.kind, "delivery.merge"),
                eq(operationTable.scopeType, "change"),
                eq(operationTable.scopeId, changeID),
                ne(operationTable.state, "failed"),
              ),
            ),
        ),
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
      .select({ id: operationTable.id })
      .from(operationTable)
      .where(
        and(
          eq(operationTable.kind, "delivery.merge"),
          eq(operationTable.scopeType, "change"),
          eq(operationTable.scopeId, change.id),
          eq(operationTable.state, "failed"),
        ),
      );
    if (terminal) await coordination.release(change.id);
  }

  async function tryDelegatedApproval(
    changeID: string,
    policy: { id: string; userID: string },
  ): Promise<boolean> {
    try {
      await api.approve(changeID, policy.userID, undefined, policy.id);
      return true;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      const truncatedFailure = cause.message.slice(0, 2000);
      await db
        .update(changeTable)
        .set({ failure: truncatedFailure })
        .where(
          and(
            eq(changeTable.id, changeID),
            eq(changeTable.state, "active"),
            query`${changeTable.failure} IS DISTINCT FROM ${truncatedFailure}`,
          ),
        );
      return false;
    }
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
      const policy = await coordination.activePolicy(change.projectID);
      if (policy && (await tryDelegatedApproval(change.id, policy))) return;
      await db
        .update(changeTable)
        .set({
          deliveryWaitingSha: change.commitSHA,
          deliveryWaitingPolicyId: policy?.id ?? null,
        })
        .where(
          and(
            eq(changeTable.id, change.id),
            eq(changeTable.state, "active"),
            query`ROW(${changeTable.deliveryWaitingSha},${changeTable.deliveryWaitingPolicyId}) IS DISTINCT FROM ROW(${change.commitSHA}::text,${policy?.id ?? null}::uuid)`,
          ),
        );
      await coordination.release(change.id);
    } else if (review && !["pending", "running"].includes(review.state)) {
      await coordination.release(change.id);
    }
  }

  async function runReconcile(initial: DeliveryChange): Promise<void> {
    let change = initial;
    if (await settleInactiveOrDeliveredChange(change)) return;
    if (integration) {
      const claimed = await claimIntegrationSlot(change, integration);
      if (!claimed) return;
      change = claimed;
    }
    const pull = await ensurePullRequest(db, forge, allowedOwner, change);
    if (!pull) return;
    if (await hasPendingOrActiveMerge(change.id)) {
      await reconcileExistingMerge(change, pull.repository);
      return;
    }
    await verificationChecks.ensure(change, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === change.commitSHA && !pull.pullRequest.merged) {
      await ensureReview(change);
    }
    if (integration) {
      await settleIntegratedReviewOutcome(change);
    }
  }

  async function reconcilePass(changeID: string) {
    try {
      const initialChange = await changeRow(changeID);
      if (!initialChange) return;
      if (integration) {
        await withTryAdvisoryLock(
          database,
          `delivery-project:${initialChange.projectID}`,
          async () => {
            // The snapshot used to find the immutable Project is not authority for
            // source or merge work after another process finished reconciliation.
            const refreshed = await changeRow(changeID);
            if (!refreshed) return;
            await runReconcile(refreshed);
          },
          { hash: "64" },
        );
      } else {
        await runReconcile(initialChange);
      }
    } catch (cause) {
      if (integration) await coordination.release(changeID);
      const message = failureMessage(cause, "Delivery failed");
      await db
        .update(changeTable)
        .set({ failure: message, version: query`${changeTable.version}+1` })
        .where(
          and(
            eq(changeTable.id, changeID),
            notInArray(changeTable.state, ["cancelled", "delivered"]),
            query`${changeTable.failure} IS DISTINCT FROM ${message}`,
          ),
        );
    }
  }

  async function reconcileAll() {
    if (closed || reconcilingAll) return;
    reconcilingAll = true;
    try {
      const changes = await listReconcilableChanges(db);
      // Let blocked work release its slot before the next independent candidate
      // competes for it. Overlapping sweeps cannot repeatedly starve that candidate.
      const projects = new Map<string, string[]>();
      for (const change of changes)
        projects.set(change.projectID, [...(projects.get(change.projectID) ?? []), change.id]);
      await Promise.all(
        [...projects.values()].map(async (ids) => {
          for (const id of ids) await reconcile(id);
        }),
      );
    } finally {
      reconcilingAll = false;
    }
  }

  const api = {
    settings: coordination.settings.bind(coordination),
    configure: (
      projectID: string,
      userID: string,
      input: z.input<typeof deliveryDelegationInput>,
    ) => coordination.configure(projectID, userID, input),
    async recover() {
      await recoverDeliveryOperations(db);
    },
    sweep: reconcileAll,
    close() {
      closed = true;
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
    async approve(
      changeID: string,
      userID: string,
      monitoringIncidentID?: string,
      deliveryPolicyID?: string,
    ) {
      await approveDelivery(
        { database, db, forge, coordination, integration, reconcile, access },
        changeID,
        userID,
        monitoringIncidentID,
        deliveryPolicyID,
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
      while ((running.has(changeID) || dirty.has(changeID)) && Date.now() < deadline)
        await Bun.sleep(50);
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
