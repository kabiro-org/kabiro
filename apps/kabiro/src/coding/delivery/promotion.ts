import { and, asc, eq, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import { type DbExecutor, runSerializableTransaction } from "#db/client";
import { notifyTicketInboxSubscribersIn, upsertInboxItemsIn } from "#db/inbox";
import { notifyChangeById, notifyUserInboxInvalidation } from "#db/invalidation";
import { ticket as T, verification as V, workspace } from "#db/schema";
import { verificationRepairInstructions } from "#domain/agent-execution";
import type { DeliveryPolicy } from "#domain/usage";
import type { ForgeRepository } from "#forge/contracts";
import { isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { buildDeliveryRecordIn } from "./provenance";
import {
  type AgentController,
  activeDeliveryWhere,
  bounded,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  loadDeliveryState,
  notifyTicketAndChange,
  patchTicket,
  preDeliveryWhere,
  promptAutomaticRepair,
  type RuntimeController,
} from "./state";
import { stopVerificationResources, verificationWorkflowPath } from "./verification";

export async function ensurePullRequest(db: DbExecutor, forge: ForgeClient, state: DeliveryState) {
  if (!state.branchName) throw new CommandError("conflict", "Ticket has no implementation branch");
  const repository = forgeRepositoryFromURL(state.repositoryURL);
  if (state.pullRequest) return { repository, pullRequest: state.pullRequest };
  await forge.protectBranch({
    repository,
    branch: state.defaultBranch,
    protectedFiles: verificationWorkflowPath,
  });
  const pullRequest = await forge.ensurePullRequest({
    repository,
    baseBranch: state.defaultBranch,
    headBranch: state.branchName,
    expectedHeadSha: state.commitSHA ?? "",
    title: state.title,
    body: bounded(state.description, 10_000),
  });
  await patchTicket(db, eq(T.id, state.id), { prNumber: pullRequest.number }, state.id);
  state.prNumber = pullRequest.number;
  state.prUrl = pullRequest.url;
  return { repository, pullRequest };
}

export type DeliveryDependencies = {
  database: Database;
  runtime: Pick<RuntimeController, "ensureStaging" | "pause" | "stop">;
  forge: ForgeClient;
  agent: Pick<AgentController, "prompt">;
  retireBranch: (id: string) => Promise<void>;
  onDelivered?:
    | ((projectID: string, ticketID: string, userID: string) => Promise<void>)
    | undefined;
};

export async function enqueueApprovedTicket(
  db: Database["db"],
  state: DeliveryState,
  userID: string,
  options?: { autoQueued?: boolean | undefined },
): Promise<boolean> {
  const { commitSHA, baseSHA } = state;
  if (!commitSHA || !baseSHA)
    throw new CommandError("conflict", "Current commit is not eligible for delivery");
  const ok = await runSerializableTransaction(db, async (tx) => {
    const [policy, [authorRow]] = await Promise.all([
      policyIn(tx, state.projectID),
      tx
        .select({
          createdBy: T.createdBy,
          lastExecutionReceipt: T.lastExecutionReceipt,
        })
        .from(T)
        .where(eq(T.id, state.id))
        .limit(1),
    ]);
    if (options?.autoQueued && policy.effective.deliveryPolicy !== "standard") return false;
    if (policy.effective.deliveryPolicy === "four-eyes") {
      const receipt = authorRow?.lastExecutionReceipt;
      if (!receipt || receipt.commitSha !== commitSHA)
        throw new CommandError(
          "forbidden",
          "Four-eyes delivery policy requires recorded candidate authorship for the current commit.",
        );
      if (receipt.userId === userID)
        throw new CommandError(
          "forbidden",
          "Four-eyes delivery policy requires a different team member to approve this Change.",
        );
    }
    const patched = await patchTicket(
      tx,
      and(
        eq(T.id, state.id),
        activeDeliveryWhere(),
        isNull(T.codingAdmission),
        eq(T.headSha, commitSHA),
        eq(T.baseSha, baseSHA),
        // Enforce zero unresolved Artifact Feedback atomically at queue admission.
        query`NOT EXISTS (SELECT 1 FROM kabiro.review_feedback rf WHERE rf.ticket_id=${T.id} AND rf.state<>'resolved')`,
        ...(options?.autoQueued ? [eq(T.humanReviewRequired, false)] : []),
      ),
      {
        deliveryApproval: {
          commitSha: commitSHA,
          baseSha: baseSHA,
          approvedBy: userID,
          approvedAt: new Date().toISOString(),
          ...(options?.autoQueued ? { autoQueued: true } : {}),
        },
        deliveryQueuedAt: query`now()`,
        // Explicit human approval satisfies the post-repair review requirement.
        ...(!options?.autoQueued ? { humanReviewRequired: false } : {}),
        deliveryError: null,
        version: query`${T.version} + 1`,
      },
      state.id,
    );
    if (!patched) return false;
    await notifyTicketAndChange(tx, state.projectID, state.id);
    return true;
  });
  if (!ok && !options?.autoQueued)
    throw new CommandError(
      "conflict",
      "Wait for the current implementation and open review threads before delivery.",
    );
  return ok;
}

export async function dequeueDeliveryTicket(
  db: Database["db"],
  ticketID: string,
  userID: string,
): Promise<string> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: T.id,
        projectID: T.projectId,
        mergeSha: T.mergeSha,
        deliveryApproval: T.deliveryApproval,
      })
      .from(T)
      .where(eq(T.id, ticketID));
    if (!row) throw new CommandError("not-found", "Change not found");
    await projectDevelopmentAuthorityIn(tx, userID, row.projectID);
    if (row.mergeSha) throw new CommandError("conflict", "Change has already been delivered");
    if (!row.deliveryApproval) return row.projectID;
    await patchTicket(
      tx,
      and(eq(T.id, ticketID), isNull(T.mergeSha)),
      {
        deliveryApproval: null,
        deliveryQueuedAt: null,
        version: query`${T.version} + 1`,
      },
      ticketID,
    );
    await notifyTicketAndChange(tx, row.projectID, ticketID);
    return row.projectID;
  });
}

async function loadProjectQueueHead(db: DbExecutor, projectID: string): Promise<string | null> {
  const [head] = await db
    .select({ id: T.id })
    .from(T)
    .where(
      and(
        eq(T.projectId, projectID),
        isNotNull(T.deliveryApproval),
        isNotNull(T.deliveryQueuedAt),
        isNull(T.mergeSha),
        isNull(T.trashedAt),
        ne(T.state, "cancelled"),
      ),
    )
    .orderBy(asc(T.deliveryQueuedAt), asc(T.createdAt), asc(T.id))
    .limit(1);
  return head?.id ?? null;
}

async function notifyQueueEviction(db: Database["db"], state: DeliveryState, reason: string) {
  const recipientIDs = [
    ...new Set([state.deliveryApproval?.approvedBy, state.userID].filter(Boolean)),
  ] as string[];
  if (!recipientIDs.length) return;
  await db.transaction(async (tx) => {
    await upsertInboxItemsIn(tx, {
      userIds: recipientIDs,
      itemKey: `merge-queue-evicted:${state.id}`,
      kind: "review",
      eventId: crypto.randomUUID(),
      projectId: state.projectID,
      ticketId: state.id,
      title: "Removed from Merge Queue — review needed after repair",
      preview: bounded(`${state.title}: ${reason}`, 240),
      target: "review",
      targetId: state.id,
      needsAction: true,
    });
    for (const uid of recipientIDs) await notifyUserInboxInvalidation(tx, uid);
  });
}

async function evictQueuedTicket(
  db: Database["db"],
  state: DeliveryState,
  reason: string,
  options?: { requireHumanReview?: boolean | undefined },
): Promise<void> {
  await db.transaction(async (tx) => {
    await patchTicket(
      tx,
      and(
        eq(T.id, state.id),
        isNull(T.mergeSha),
        eq(
          query<string>`${T.deliveryApproval}->>'commitSha'`,
          state.deliveryApproval?.commitSha ?? "",
        ),
      ),
      {
        deliveryApproval: null,
        deliveryQueuedAt: null,
        deliveryError: bounded(reason, 2_000),
        ...(options?.requireHumanReview ? { humanReviewRequired: true } : {}),
        version: query`${T.version} + 1`,
      },
      state.id,
    );
    await notifyTicketAndChange(tx, state.projectID, state.id);
  });
  await notifyQueueEviction(db, state, reason).catch(reportFailure("Merge Queue eviction notice"));
}

async function completeApprovedDelivery(
  deps: DeliveryDependencies,
  state: DeliveryState,
  verified: {
    repository: ForgeRepository;
    pullRequest: NonNullable<DeliveryState["pullRequest"]>;
    baseHeadSha: string;
  },
  userID: string,
  enforcedPolicy?: DeliveryPolicy,
) {
  const db = deps.database.db;
  const commitSHA = state.commitSHA;
  if (!commitSHA) throw new CommandError("conflict", "Approved candidate is missing");
  const { repository, pullRequest: pr, baseHeadSha } = verified;
  const alreadyMerged = baseHeadSha === commitSHA || Boolean(pr.merged && pr.headSha === commitSHA);
  let mergedHeadSha: string;
  try {
    const prSha =
      pr.merged && "mergeCommitSha" in pr && typeof pr.mergeCommitSha === "string"
        ? pr.mergeCommitSha || null
        : null;
    mergedHeadSha = alreadyMerged
      ? baseHeadSha === commitSHA
        ? baseHeadSha
        : (prSha ?? commitSHA)
      : (
          await deps.forge.mergeFastForward(
            repository,
            Number(pr.number),
            commitSHA,
            state.defaultBranch,
          )
        ).headSha;
  } catch (cause) {
    // A timeout can arrive after Forgejo committed the merge. Never erase its recovery claim.
    if (isTransientForgeError(cause)) throw cause;
    const msg = failureMessage(cause, "Merge failed");
    await patchTicket(
      db,
      and(eq(T.id, state.id), eq(query<string>`${T.deliveryApproval}->>'commitSha'`, commitSHA)),
      {
        deliveryApproval: null,
        deliveryQueuedAt: null,
        deliveryError: msg,
        version: query`${T.version} + 1`,
      },
      state.id,
    );
    throw new CommandError("conflict", msg);
  }

  await finishDeliveredTicket(deps, state, mergedHeadSha, userID, enforcedPolicy);
}

async function finishDeliveredTicket(
  deps: DeliveryDependencies,
  state: DeliveryState,
  mergedHeadSha: string,
  userID: string,
  enforcedPolicy?: DeliveryPolicy,
) {
  const db = deps.database.db;
  const repository = forgeRepositoryFromURL(state.repositoryURL);
  const finalized = await db.transaction(async (tx) => {
    const deliveredAt = new Date();
    const deliveryReceipt = await buildDeliveryRecordIn(tx, {
      ticketId: state.id,
      source: "frozen",
      commitSha: state.commitSHA ?? mergedHeadSha,
      mergeSha: mergedHeadSha,
      deliveredAt,
      policy: enforcedPolicy,
    });
    const patch = {
      mergeSha: mergedHeadSha,
      deliveryQueuedAt: null,
      humanReviewRequired: false,
      deliveryError: null,
      deliveredAt,
      deliveryReceipt,
      state: "done" as const,
      version: query`${T.version} + 1`,
      updatedAt: query`now()`,
    };
    let [updated] = await tx
      .update(T)
      .set(patch)
      .where(
        and(
          eq(T.id, state.id),
          eq(query<string>`${T.deliveryApproval}->>'commitSha'`, state.commitSHA ?? ""),
          eq(query<string>`${T.deliveryApproval}->>'baseSha'`, state.baseSHA ?? ""),
          isNull(T.mergeSha),
          eq(T.headSha, state.commitSHA ?? ""),
        ),
      )
      .returning({ id: T.id });
    if (!updated) {
      // Forgejo already committed the merge on main; reconcile DB truth safely even if approval changed.
      [updated] = await tx
        .update(T)
        .set(patch)
        .where(and(eq(T.id, state.id), isNull(T.mergeSha), eq(T.headSha, state.commitSHA ?? "")))
        .returning({ id: T.id });
    }
    if (!updated) return false;
    await notifyTicketAndChange(tx, state.projectID, state.id, true);
    await notifyTicketInboxSubscribersIn(tx, state.id);
    return true;
  });
  if (!finalized) return;

  const verRows = await db
    .select({
      id: V.id,
      actorName: workspace.actorName,
      actorState: query<string | null>`NULL`,
      runnerID: query<string | null>`${V.runnerId}::text`,
    })
    .from(V)
    .leftJoin(workspace, eq(workspace.id, V.id))
    .where(eq(V.ticketId, state.id));
  await Promise.allSettled([
    ...verRows.map((rec) =>
      stopVerificationResources({ db, runtime: deps.runtime, forge: deps.forge }, repository, rec, {
        swallowErrors: true,
      }),
    ),
    ...(state.workspaceID &&
    state.workspaceState &&
    !["paused", "stopped"].includes(state.workspaceState)
      ? [deps.runtime.pause(state.workspaceID).catch(reportFailure("Delivery workspace pause"))]
      : []),
    deps.retireBranch(state.id).catch(reportFailure("Delivery branch retirement")),
    ...(deps.runtime.ensureStaging
      ? [
          deps.runtime
            .ensureStaging(state.projectID, userID, { revision: mergedHeadSha })
            .catch(reportFailure("Delivery staging refresh")),
        ]
      : []),
    ...(deps.onDelivered
      ? [
          deps
            .onDelivered(state.projectID, state.id, userID)
            .catch(reportFailure("Post-delivery wave progression")),
        ]
      : []),
  ]);
}

export type QueueStepResult = "empty" | "merged" | "evicted" | "watch";

async function promptRepairAfterQueueEviction(
  deps: DeliveryDependencies,
  state: DeliveryState,
  ver: Omit<NonNullable<DeliveryState["verification"]>, "reviewScenarios">,
) {
  if (ver.failure?.kind !== "check-failed") return;
  try {
    await promptAutomaticRepair(deps.database.db, deps.agent, {
      ticketID: state.id,
      verificationID: ver.id,
      userID: state.userID,
      commandID: ver.id,
      promptText: verificationRepairInstructions({
        verificationId: ver.id,
        commit: ver.commitSHA,
        runURL: ver.run?.url ?? "",
        diagnosis: ver.failure,
      }),
      column: "repairPromptedAt",
      limitError:
        "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
    });
  } catch (cause) {
    // Bounded repair limit exhaustion or prompt error must never stall subsequent queue entries.
    reportFailure("Post-eviction check repair skipped", { changeId: state.id })(cause);
  }
}

type QueueHelpers = {
  integration?: DeliveryIntegration | undefined;
  ensureChecks: (
    state: DeliveryState,
    repo: ForgeRepository,
    pr: NonNullable<DeliveryState["pullRequest"]>,
    options?: { promptRepair?: boolean | undefined },
  ) => Promise<{
    row: Omit<NonNullable<DeliveryState["verification"]>, "reviewScenarios">;
    promptedRepair: boolean;
  } | null>;
  cancelStaleChecks: (
    ticketID: string,
    repo: ForgeRepository,
    keepCommitSHA: string | null,
  ) => Promise<void>;
};

async function integrateStaleQueueHead(
  deps: DeliveryDependencies,
  state: DeliveryState,
  repository: ForgeRepository,
  baseHeadSha: string,
  helpers: QueueHelpers,
): Promise<QueueStepResult> {
  const db = deps.database.db;
  if (!helpers.integration) {
    await evictQueuedTicket(
      db,
      state,
      "Default branch moved ahead and automatic integration is unavailable.",
    );
    return "evicted";
  }
  const res = await helpers.integration.reconcile(state.id, baseHeadSha, { allowQueued: true });
  if (res.outcome === "conflict") {
    await notifyQueueEviction(
      db,
      state,
      "Merge conflict while advancing in Merge Queue. Automatic repair started.",
    ).catch(reportFailure("Merge Queue conflict notice"));
    return "evicted";
  }
  if (res.outcome === "failed") {
    await evictQueuedTicket(db, state, res.message);
    return "evicted";
  }
  if (res.outcome === "busy") return "watch";
  const updated = await loadDeliveryState(db, state.id, deps.forge);
  if (!updated?.commitSHA) return "watch";
  await helpers.cancelStaleChecks(updated.id, repository, updated.commitSHA);
  const pull = await ensurePullRequest(db, deps.forge, updated);
  await helpers.ensureChecks(updated, pull.repository, pull.pullRequest, { promptRepair: false });
  return "watch";
}

export async function advanceQueueHead(
  deps: DeliveryDependencies,
  projectID: string,
  helpers: QueueHelpers,
): Promise<{ result: QueueStepResult; headTicketID: string | null }> {
  const db = deps.database.db;
  const headID = await loadProjectQueueHead(db, projectID);
  if (!headID) return { result: "empty", headTicketID: null };
  const state = await loadDeliveryState(db, headID, deps.forge);
  const approval = state?.deliveryApproval;
  if (!state || !approval || !state.commitSHA || !state.baseSHA)
    return { result: "empty", headTicketID: headID };

  const repository = forgeRepositoryFromURL(state.repositoryURL);
  const base = await deps.forge.getDefaultBranch(repository);

  // Case 1: Already merged on default branch.
  if (
    (state.pullRequest?.merged && state.pullRequest.headSha === state.commitSHA) ||
    base.headSha === state.commitSHA ||
    (await deps.forge.containsCommit(repository, state.defaultBranch, state.commitSHA))
  ) {
    await finishDeliveredTicket(deps, state, state.commitSHA, approval.approvedBy);
    return { result: "merged", headTicketID: headID };
  }

  // Guard: never merge a Change with unresolved Artifact Feedback.
  if (state.openReviewThreads > 0) {
    await evictQueuedTicket(db, state, "Resolve the open review Threads before Delivery.");
    return { result: "evicted", headTicketID: headID };
  }

  // Guard: re-validate queued approval against current Delivery Policy before integrating or merging.
  const [currentPolicy, [receiptRow]] = await Promise.all([
    policyIn(db, state.projectID),
    db
      .select({ lastExecutionReceipt: T.lastExecutionReceipt })
      .from(T)
      .where(eq(T.id, state.id))
      .limit(1),
  ]);
  const enforcedPolicy = currentPolicy.effective.deliveryPolicy;
  if (approval.autoQueued && enforcedPolicy !== "standard") {
    await evictQueuedTicket(
      db,
      state,
      "Delivery policy was tightened and now requires explicit human approval.",
      { requireHumanReview: true },
    );
    return { result: "evicted", headTicketID: headID };
  }
  if (enforcedPolicy === "four-eyes") {
    const receipt = receiptRow?.lastExecutionReceipt;
    if (
      !receipt ||
      receipt.commitSha !== state.commitSHA ||
      receipt.userId === approval.approvedBy
    ) {
      await evictQueuedTicket(
        db,
        state,
        "Four-eyes delivery policy requires approval from a different team member.",
        { requireHumanReview: true },
      );
      return { result: "evicted", headTicketID: headID };
    }
  }

  // Case 2: Main moved ahead — automatically integrate onto current main (conflict-free preserves approval).
  if (base.headSha !== state.baseSHA) {
    const result = await integrateStaleQueueHead(deps, state, repository, base.headSha, helpers);
    return { result, headTicketID: headID };
  }

  // Case 3: Head is on current main — ensure PR matches head commit.
  const pull = await ensurePullRequest(db, deps.forge, state);
  if (pull.pullRequest.headSha !== state.commitSHA)
    return { result: "watch", headTicketID: headID };

  // When already verified on this exact base at approval time (not re-integrated in queue), merge directly
  // so BFF crash recovery never stalls if Forgejo Actions API is temporarily unavailable.
  if (!approval.needsReverify) {
    await completeApprovedDelivery(
      deps,
      state,
      { repository, pullRequest: pull.pullRequest, baseHeadSha: base.headSha },
      approval.approvedBy,
      enforcedPolicy,
    );
    return { result: "merged", headTicketID: headID };
  }

  // Case 4: Re-integrated head in Merge Queue — require fresh CI-only Verification before merging.
  const currentVer =
    state.verification?.commitSHA === state.commitSHA && state.verification.state === "succeeded"
      ? state.verification
      : (
          await helpers.ensureChecks(state, pull.repository, pull.pullRequest, {
            promptRepair: false,
          })
        )?.row;

  if (currentVer?.state === "succeeded" && currentVer.commitSHA === state.commitSHA) {
    await completeApprovedDelivery(
      deps,
      state,
      { repository, pullRequest: pull.pullRequest, baseHeadSha: base.headSha },
      approval.approvedBy,
      enforcedPolicy,
    );
    return { result: "merged", headTicketID: headID };
  }

  // Case 5: Post-integration Verification failed -> evict atomically FIRST so #2 advances, then bounded 1x repair.
  if (currentVer?.state === "failed" || currentVer?.executionError) {
    await evictQueuedTicket(
      db,
      state,
      currentVer.executionError ??
        currentVer.summary ??
        "Verification failed after integrating current main in Merge Queue.",
      { requireHumanReview: true },
    );
    await promptRepairAfterQueueEviction(deps, state, currentVer);
    return { result: "evicted", headTicketID: headID };
  }

  return { result: "watch", headTicketID: headID };
}

export type RetryDeliveryStep =
  | { kind: "bootstrap"; verificationID: string }
  | { kind: "review"; previousReviewID: string; agent: AgentController };

export async function retryDeliveryStep(
  database: Database,
  ticketID: string,
  userID: string,
  step: RetryDeliveryStep,
): Promise<void> {
  if (step.kind === "review" && !step.agent.review)
    throw new CommandError("unavailable", "Independent candidate review is not configured");
  const reviewID = step.kind === "review" ? crypto.randomUUID() : "";
  await database.db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        projectID: T.projectId,
        available: query<boolean>`(${and(isNotNull(T.branchName), isNull(T.trashedAt), ne(T.state, "cancelled"), preDeliveryWhere())})`,
      })
      .from(T)
      .where(eq(T.id, ticketID));
    if (!locked) throw new CommandError("not-found", "Change not found");
    if (!locked.available)
      throw new CommandError("conflict", "Change is no longer available for retry");
    await (step.kind === "review" ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
      tx,
      userID,
      locked.projectID,
    );
    if (step.kind === "bootstrap") {
      const [reset] = await tx
        .update(V)
        .set({
          cancelledAt: null,
          executionError: null,
          completedAt: null,
          hadRetry: true,
          updatedAt: query`now()`,
          runnerId: null,
          runnerUuid: null,
          runnerToken: null,
        })
        .where(
          and(
            eq(V.id, step.verificationID),
            eq(V.ticketId, ticketID),
            isNotNull(V.completedAt),
            isNull(V.runnerId),
            isNull(V.reviewId),
            isNull(V.cancelledAt),
            query`NOT EXISTS (SELECT 1 FROM kabiro.workspace w WHERE w.id=${V.id} AND w.actor_uid IS NOT NULL)`,
          ),
        )
        .returning({ id: V.id });
      if (!reset)
        throw new CommandError("conflict", "Verification is not in a retryable failed state");
      await tx
        .delete(workspace)
        .where(and(eq(workspace.id, step.verificationID), eq(workspace.kind, "verification")));
    } else {
      if (activeRuns.hasActiveChange(ticketID))
        throw new CommandError("conflict", "Wait for active work to finish before retrying review");
      const [updated] = await tx
        .update(V)
        .set({
          reviewId: reviewID,
          reviewState: "pending",
          reviewResult: null,
          reviewScenarios: [],
          hadRetry: true,
          updatedAt: query`now()`,
        })
        .where(and(eq(V.ticketId, ticketID), eq(V.reviewId, step.previousReviewID)))
        .returning({ id: V.id });
      if (!updated) throw new CommandError("conflict", "A newer candidate review already exists");
    }
    await tx
      .update(T)
      .set({
        deliveryError: null,
        updatedAt: query`now()`,
      })
      .where(and(eq(T.id, ticketID), preDeliveryWhere()));
    await notifyChangeById(tx, ticketID);
  });
  if (step.kind === "review" && step.agent.review)
    await step.agent.review(ticketID, reviewID, userID);
}
