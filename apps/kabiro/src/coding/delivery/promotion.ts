import { and, eq, inArray, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { ticket as ticketTable, verification, workspace } from "#db/schema";
import { isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import {
  ACTIVE_DELIVERY_STATES,
  type AgentController,
  bounded,
  type Database,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  notifyIf,
  preDeliveryWhere,
  type RuntimeController,
} from "./state";
import { stopVerificationResources, verificationWorkflowPath } from "./verification";

export async function ensurePullRequest(
  db: DbExecutor,
  forge: ForgeClient,
  allowedOwner: string,
  state: DeliveryState,
) {
  if (!state.branchName) throw new CommandError("conflict", "Ticket has no implementation branch");
  const repository = forgeRepositoryFromURL(state.repositoryURL);
  if (repository.owner !== allowedOwner) throw new Error("Project Forge owner is not allowed");
  if (state.prNumber != null) {
    const pullRequest = await forge.getPullRequest(
      repository,
      state.defaultBranch,
      state.branchName,
    );
    if (!pullRequest) throw new Error("Persisted pull request is missing in Forgejo");
    return { repository, pullRequest };
  }
  if (!(await forge.getFile(repository, verificationWorkflowPath, state.defaultBranch)).trim())
    throw new Error("Kabiro Verification workflow is empty");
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
  await notifyIf(
    db,
    await db
      .update(ticketTable)
      .set({ prNumber: pullRequest.number, prUrl: pullRequest.url, updatedAt: query`now()` })
      .where(eq(ticketTable.id, state.id))
      .returning({ id: ticketTable.id }),
    state.id,
  );
  state.prNumber = pullRequest.number;
  state.prUrl = pullRequest.url;
  return { repository, pullRequest };
}

export async function deliverApprovedTicket(
  deps: {
    database: Database;
    runtime: Pick<RuntimeController, "ensureStaging" | "pause" | "stop">;
    forge: ForgeClient;
    allowedOwner: string;
    retireBranch: (id: string) => Promise<void>;
  },
  state: DeliveryState,
  userID: string,
) {
  const { commitSHA, baseSHA, branchName } = state;
  if (!commitSHA || !baseSHA || !branchName)
    throw new CommandError("conflict", "Current commit is not eligible for delivery");

  await deps.database.db.transaction(async (tx) => {
    const [busy] = await tx
      .select({ id: ticketTable.id })
      .from(ticketTable)
      .where(
        and(
          eq(ticketTable.projectId, state.projectID),
          eq(ticketTable.deliveryState, "delivering"),
          ne(ticketTable.id, state.id),
        ),
      )
      .limit(1);
    if (busy)
      throw new CommandError(
        "conflict",
        "Another Change is currently delivering. Wait for its merge to finish before approving.",
      );
    const transitioned = await notifyIf(
      tx,
      await tx
        .update(ticketTable)
        .set({
          deliveryState: "delivering",
          deliveryError: null,
          version: query`${ticketTable.version} + 1`,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticketTable.id, state.id),
            inArray(ticketTable.deliveryState, [...ACTIVE_DELIVERY_STATES]),
          ),
        )
        .returning({ id: ticketTable.id }),
      state.id,
    );
    if (!transitioned)
      throw new CommandError(
        "conflict",
        "Wait for the current implementation to finish before delivery.",
      );
  });

  const revertDelivering = async (failure: string) =>
    notifyIf(
      deps.database.db,
      await deps.database.db
        .update(ticketTable)
        .set({
          deliveryState: "ready",
          deliveryError: failure,
          version: query`${ticketTable.version} + 1`,
          updatedAt: query`now()`,
        })
        .where(and(eq(ticketTable.id, state.id), eq(ticketTable.deliveryState, "delivering")))
        .returning({ id: ticketTable.id }),
      state.id,
    );

  const { repository, pullRequest } = await ensurePullRequest(
    deps.database.db,
    deps.forge,
    deps.allowedOwner,
    state,
  );
  const base = await deps.forge.getDefaultBranch(repository);
  const alreadyMerged =
    base.headSha === commitSHA || Boolean(pullRequest.merged && pullRequest.headSha === commitSHA);
  if (!alreadyMerged && (pullRequest.headSha !== commitSHA || base.headSha !== baseSHA)) {
    await revertDelivering("Delivery basis changed before merge");
    throw new CommandError("conflict", "Current commit is not eligible for delivery");
  }

  let mergedHeadSha: string;
  try {
    const prSha =
      pullRequest.merged &&
      "mergeCommitSha" in pullRequest &&
      typeof pullRequest.mergeCommitSha === "string"
        ? pullRequest.mergeCommitSha || null
        : null;
    mergedHeadSha = alreadyMerged
      ? base.headSha === commitSHA
        ? base.headSha
        : (prSha ?? commitSHA)
      : (
          await deps.forge.mergeFastForward(
            repository,
            Number(pullRequest.number),
            commitSHA,
            state.defaultBranch,
          )
        ).headSha;
  } catch (cause) {
    const message = failureMessage(cause, "Merge failed");
    await revertDelivering(message);
    if (isTransientForgeError(cause)) throw cause;
    throw new CommandError("conflict", message);
  }

  await deps.database.db.transaction(async (tx) => {
    await tx
      .update(ticketTable)
      .set({
        mergeSha: mergedHeadSha,
        deliveryState: "delivered",
        deliveryError: null,
        deliveredAt: query`now()`,
        state: "done",
        version: query`${ticketTable.version} + 1`,
        updatedAt: query`now()`,
      })
      .where(eq(ticketTable.id, state.id));
    await broadcastWorkerGateIn(tx, {
      projectId: state.projectID,
      ticketId: state.id,
      gate: "delivered",
      gateKey: `delivered:${state.id}`,
    });
    await notifyInvalidation(tx, [
      ...changeInvalidationEvents({
        projectId: state.projectID,
        changeId: state.id,
        ticketId: state.id,
        releases: true,
      }),
      ...ticketInvalidationEvents({
        projectId: state.projectID,
        ticketId: state.id,
        planning: true,
        conversation: true,
      }),
    ]);
  });

  const verRows = await deps.database.db
    .select({
      id: verification.id,
      actorName: workspace.actorName,
      actorState: workspace.state,
      runnerID: query<string | null>`${verification.runnerId}::text`,
    })
    .from(verification)
    .leftJoin(workspace, eq(workspace.id, verification.id))
    .where(eq(verification.ticketId, state.id));
  await Promise.allSettled([
    ...verRows.map((rec) =>
      stopVerificationResources(
        { db: deps.database.db, runtime: deps.runtime, forge: deps.forge },
        repository,
        rec,
        { swallowErrors: true },
      ),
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
            .ensureStaging(state.projectID, userID)
            .catch(reportFailure("Delivery staging refresh")),
        ]
      : []),
  ]);
}

export type RetryDeliveryStep =
  | { kind: "bootstrap"; verificationID: string }
  | { kind: "resume-checks" }
  | { kind: "review"; previousReviewID: string; agent: AgentController };

async function retryReviewIn(
  tx: DbExecutor,
  ticketID: string,
  commandID: string,
  previousReviewID: string,
) {
  const [existing] = await tx
    .select({ ticketID: verification.ticketId })
    .from(verification)
    .where(eq(verification.reviewId, commandID))
    .limit(1);
  if (existing) {
    if (existing.ticketID !== ticketID)
      throw new CommandError("conflict", "Retry command ID belongs to another change");
    return false;
  }
  if (activeRuns.hasActiveChange(ticketID))
    throw new CommandError("conflict", "Wait for active work to finish before retrying review");
  const [updated] = await tx
    .update(verification)
    .set({
      reviewId: commandID,
      reviewState: "pending",
      reviewResult: null,
      reviewScenarios: [],
      updatedAt: query`now()`,
    })
    .where(and(eq(verification.ticketId, ticketID), eq(verification.reviewId, previousReviewID)))
    .returning({ id: verification.id });
  if (!updated) throw new CommandError("conflict", "A newer candidate review already exists");
  await tx
    .update(ticketTable)
    .set({ deliveryState: "reviewing", deliveryError: null, updatedAt: query`now()` })
    .where(and(eq(ticketTable.id, ticketID), preDeliveryWhere()));
  return true;
}

export async function retryDeliveryStep(
  database: Database,
  ticketID: string,
  userID: string,
  commandID: string,
  step: RetryDeliveryStep,
): Promise<boolean> {
  if (step.kind === "review" && !step.agent.review)
    throw new CommandError("unavailable", "Independent candidate review is not configured");
  const admitted = await database.db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        projectID: ticketTable.projectId,
        available: query<boolean>`(${and(isNotNull(ticketTable.branchName), isNull(ticketTable.trashedAt), ne(ticketTable.state, "cancelled"), preDeliveryWhere())})`,
      })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID));
    if (!locked) throw new CommandError("not-found", "Change not found");
    await (step.kind === "review" ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
      tx,
      userID,
      locked.projectID,
    );
    if (step.kind === "bootstrap") {
      const [reset] = await tx
        .update(verification)
        .set({
          state: "pending",
          summary: null,
          completedAt: null,
          updatedAt: query`now()`,
          runnerId: null,
          runnerUuid: null,
          runnerToken: null,
          diagnosis: null,
        })
        .where(
          and(
            eq(verification.id, step.verificationID),
            eq(verification.ticketId, ticketID),
            eq(verification.state, "failed"),
          ),
        )
        .returning({ id: verification.id });
      if (!reset)
        throw new CommandError("conflict", "Verification is not in a retryable failed state");
      await tx
        .delete(workspace)
        .where(
          and(
            eq(workspace.id, step.verificationID),
            eq(workspace.kind, "verification"),
            inArray(workspace.state, ["stopped", "failed"]),
          ),
        );
      await tx
        .update(ticketTable)
        .set({ deliveryState: "verifying", deliveryError: null, updatedAt: query`now()` })
        .where(and(eq(ticketTable.id, ticketID), preDeliveryWhere()));
    } else if (step.kind === "resume-checks") {
      if (!locked.available)
        throw new CommandError("conflict", "Resume checks only for an active implementation");
      const [resumed] = await tx
        .update(ticketTable)
        .set({ deliveryState: "verifying", deliveryError: null, updatedAt: query`now()` })
        .where(
          and(
            eq(ticketTable.id, ticketID),
            isNotNull(ticketTable.headSha),
            isNull(ticketTable.trashedAt),
            preDeliveryWhere(),
          ),
        )
        .returning({ id: ticketTable.id });
      if (!resumed)
        throw new CommandError(
          "conflict",
          "Resume checks only after a candidate commit is present",
        );
    } else if (!(await retryReviewIn(tx, ticketID, commandID, step.previousReviewID))) {
      return false;
    }
    await notifyChangeById(tx, ticketID);
    return true;
  });
  if (admitted && step.kind === "review" && step.agent.review)
    await step.agent.review(ticketID, commandID, userID);
  return admitted;
}
