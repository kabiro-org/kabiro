import { sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import type { ForgeRepository } from "#forge/contracts";
import { isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import {
  bounded,
  type Database,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  notifyIf,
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
  const wf = await forge.getFile(repository, verificationWorkflowPath, state.defaultBranch);
  if (!wf.trim()) throw new Error("Kabiro Verification workflow is empty");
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
    await db.execute<{ id: string }>(query`
      UPDATE kabiro.ticket
      SET pr_number=${pullRequest.number}::bigint, pr_url=${pullRequest.url}::text, updated_at=now()
      WHERE id=${state.id} RETURNING id`),
    state.id,
  );
  return { repository, pullRequest };
}

async function cleanupAfterDelivery(
  deps: {
    database: Database;
    runtime: Pick<RuntimeController, "ensureStaging" | "pause" | "stop">;
    forge: Pick<ForgeClient, "deleteRunner">;
    retireBranch: (id: string) => Promise<void>;
  },
  state: DeliveryState,
  repository: ForgeRepository,
  userID: string,
) {
  const verRows = await deps.database.db.execute<{
    id: string;
    actorName: string | null;
    actorState: string | null;
    runnerID: string | null;
  }>(query`
    SELECT id, actor_name AS "actorName", actor_state AS "actorState", runner_id::text AS "runnerID"
    FROM kabiro.verification WHERE ticket_id=${state.id}`);
  const tasks: Promise<unknown>[] = [
    ...verRows.map((rec) =>
      stopVerificationResources(
        { db: deps.database.db, runtime: deps.runtime, forge: deps.forge },
        repository,
        rec,
        {
          swallowErrors: true,
        },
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
  ];
  await Promise.allSettled(tasks);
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
  const commitSHA = state.commitSHA;
  const baseSHA = state.baseSHA;
  if (!commitSHA || !baseSHA || !state.branchName)
    throw new CommandError("conflict", "Current commit is not eligible for delivery");

  await deps.database.db.transaction(async (tx) => {
    const [busy] = await tx.execute<{ id: string }>(query`
      SELECT id FROM kabiro.ticket
      WHERE project_id=${state.projectID} AND delivery_state='delivering' AND id<>${state.id}
      LIMIT 1`);
    if (busy)
      throw new CommandError(
        "conflict",
        "Another Change is currently delivering. Wait for its merge to finish before approving.",
      );
    const transitioned = await notifyIf(
      tx,
      await tx.execute<{ id: string }>(query`
        UPDATE kabiro.ticket
        SET delivery_state='delivering', delivery_error=NULL, version=version+1, updated_at=now()
        WHERE id=${state.id} AND delivery_state IN ('building','verifying','reviewing','ready')
        RETURNING id`),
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
      await deps.database.db.execute<{ id: string }>(query`
        UPDATE kabiro.ticket
        SET delivery_state='ready', delivery_error=${failure}, version=version+1, updated_at=now()
        WHERE id=${state.id} AND delivery_state='delivering'
        RETURNING id`),
      state.id,
    );

  const { repository, pullRequest } = await ensurePullRequest(
    deps.database.db,
    deps.forge,
    deps.allowedOwner,
    state,
  );
  const base = await deps.forge.getDefaultBranch(repository);
  const basisMismatch = pullRequest.headSha !== commitSHA || base.headSha !== baseSHA;
  const alreadyMerged =
    base.headSha === commitSHA || Boolean(pullRequest.merged && pullRequest.headSha === commitSHA);
  if (!alreadyMerged && basisMismatch) {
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
    const merged = alreadyMerged
      ? { headSha: base.headSha === commitSHA ? base.headSha : (prSha ?? commitSHA) }
      : await deps.forge.mergeFastForward(
          repository,
          Number(pullRequest.number),
          commitSHA,
          state.defaultBranch,
        );
    mergedHeadSha = merged.headSha;
  } catch (cause) {
    const message = failureMessage(cause, "Merge failed");
    await revertDelivering(message);
    if (isTransientForgeError(cause)) throw cause;
    throw new CommandError("conflict", message);
  }

  await deps.database.db.transaction(async (tx) => {
    await tx.execute(query`
      UPDATE kabiro.ticket
      SET merge_sha=${mergedHeadSha}, delivery_state='delivered', delivery_error=NULL,
          delivered_at=now(), state='done',
          version=version+1, updated_at=now()
      WHERE id=${state.id}`);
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

  await cleanupAfterDelivery(deps, state, repository, userID);
}
