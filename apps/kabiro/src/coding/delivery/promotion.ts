import { and, eq, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { ticket as T, verification as V, workspace } from "#db/schema";
import type { ForgeRepository } from "#forge/contracts";
import { isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import {
  type AgentController,
  activeDeliveryWhere,
  bounded,
  type Database,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  notifyTicketAndChange,
  patchTicket,
  preDeliveryWhere,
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

type DeliveryDependencies = {
  database: Database;
  runtime: Pick<RuntimeController, "ensureStaging" | "pause" | "stop">;
  forge: ForgeClient;
  retireBranch: (id: string) => Promise<void>;
};

export async function deliverApprovedTicket(
  deps: DeliveryDependencies,
  state: DeliveryState,
  verified: {
    repository: ForgeRepository;
    pullRequest: NonNullable<Awaited<ReturnType<ForgeClient["getPullRequest"]>>>;
    baseHeadSha: string;
  },
  userID: string,
) {
  const { commitSHA, baseSHA } = state;
  if (!commitSHA || !baseSHA)
    throw new CommandError("conflict", "Current commit is not eligible for delivery");
  const db = deps.database.db;

  await db.transaction(async (tx) => {
    const [busy] = await tx
      .select({ id: T.id })
      .from(T)
      .where(
        and(
          eq(T.projectId, state.projectID),
          isNotNull(T.deliveryApproval),
          isNull(T.mergeSha),
          ne(T.id, state.id),
        ),
      )
      .limit(1);
    if (busy)
      throw new CommandError(
        "conflict",
        "Another Change is currently delivering. Wait for its merge to finish before approving.",
      );
    const ok = await patchTicket(
      tx,
      and(
        eq(T.id, state.id),
        activeDeliveryWhere(),
        isNull(T.codingAdmission),
        eq(T.headSha, commitSHA),
        eq(T.baseSha, baseSHA),
      ),
      {
        deliveryApproval: {
          commitSha: commitSHA,
          baseSha: baseSHA,
          approvedBy: userID,
          approvedAt: new Date().toISOString(),
        },
        deliveryError: null,
        version: query`${T.version} + 1`,
      },
      state.id,
    );
    if (!ok)
      throw new CommandError(
        "conflict",
        "Wait for the current implementation to finish before delivery.",
      );
  });

  await completeApprovedDelivery(deps, state, verified, userID);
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
      { deliveryApproval: null, deliveryError: msg, version: query`${T.version} + 1` },
      state.id,
    );
    throw new CommandError("conflict", msg);
  }

  await finishDeliveredTicket(deps, state, mergedHeadSha, userID);
}

async function finishDeliveredTicket(
  deps: DeliveryDependencies,
  state: DeliveryState,
  mergedHeadSha: string,
  userID: string,
) {
  const db = deps.database.db;
  const repository = forgeRepositoryFromURL(state.repositoryURL);
  await db.transaction(async (tx) => {
    await tx
      .update(T)
      .set({
        mergeSha: mergedHeadSha,
        deliveryError: null,
        deliveredAt: query`now()`,
        state: "done",
        version: query`${T.version} + 1`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(T.id, state.id),
          eq(query<string>`${T.deliveryApproval}->>'commitSha'`, state.commitSHA ?? ""),
          eq(query<string>`${T.deliveryApproval}->>'baseSha'`, state.baseSHA ?? ""),
          isNull(T.mergeSha),
          eq(T.headSha, state.commitSHA ?? ""),
        ),
      );
    await notifyTicketAndChange(tx, state.projectID, state.id, true);
  });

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
  ]);
}

export type RetryDeliveryStep =
  | { kind: "bootstrap"; verificationID: string }
  | { kind: "review"; previousReviewID: string; agent: AgentController };

export async function recoverApprovedDelivery(deps: DeliveryDependencies, state: DeliveryState) {
  const approval = state.deliveryApproval;
  if (
    !state.commitSHA ||
    !approval ||
    approval.commitSha !== state.commitSHA ||
    approval.baseSha !== state.baseSHA
  )
    return false;
  const repository = forgeRepositoryFromURL(state.repositoryURL);
  const pull = state.pullRequest;
  if (
    (pull?.merged && pull.headSha === state.commitSHA) ||
    (await deps.forge.containsCommit(repository, state.defaultBranch, state.commitSHA))
  ) {
    await finishDeliveredTicket(deps, state, state.commitSHA, approval.approvedBy);
    return true;
  }
  if (pull?.headSha !== state.commitSHA) return false;
  await completeApprovedDelivery(
    deps,
    state,
    {
      repository,
      pullRequest: pull,
      baseHeadSha: (await deps.forge.getDefaultBranch(repository)).headSha,
    },
    approval.approvedBy,
  );
  return true;
}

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
