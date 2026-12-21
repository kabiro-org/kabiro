import { sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import type { ForgeRepository } from "#forge/contracts";
import { isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import {
  type AgentController,
  activeDeliveryStateSql,
  bounded,
  type Database,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  notifyIf,
  preDeliverySql,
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
  state.prNumber = pullRequest.number;
  state.prUrl = pullRequest.url;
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
    SELECT v.id, w.actor_name AS "actorName", w.state AS "actorState", v.runner_id::text AS "runnerID"
    FROM kabiro.verification v LEFT JOIN kabiro.workspace w ON w.id=v.id
    WHERE v.ticket_id=${state.id}`);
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
        WHERE id=${state.id} AND ${activeDeliveryStateSql}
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

export type RetryDeliveryStep =
  | { kind: "bootstrap"; verificationID: string }
  | { kind: "resume-checks" }
  | { kind: "review"; previousReviewID: string; agent: AgentController };

async function readTicketScopeIn(tx: DbExecutor, ticketID: string) {
  const [row] = await tx.execute<{ projectID: string; available: boolean }>(query`
    SELECT project_id AS "projectID",
      (branch_name IS NOT NULL AND trashed_at IS NULL AND state <> 'cancelled'
        AND ${preDeliverySql}) AS available
    FROM kabiro.ticket WHERE id=${ticketID}`);
  if (!row) throw new CommandError("not-found", "Change not found");
  return row;
}

async function retryBootstrapIn(tx: DbExecutor, ticketID: string, verificationID: string) {
  const [reset] = await tx.execute<{ id: string }>(query`
    UPDATE kabiro.verification
    SET state='pending', summary=NULL, completed_at=NULL,
        updated_at=now(), runner_id=NULL, runner_uuid=NULL, runner_token=NULL, diagnosis=NULL
    WHERE id=${verificationID} AND ticket_id=${ticketID} AND state='failed' RETURNING id`);
  if (!reset) throw new CommandError("conflict", "Verification is not in a retryable failed state");
  await tx.execute(query`
    DELETE FROM kabiro.workspace
    WHERE id=${verificationID} AND kind='verification' AND state IN ('stopped', 'failed')`);
  await tx.execute(query`
    UPDATE kabiro.ticket SET delivery_state='verifying', delivery_error=NULL, updated_at=now()
    WHERE id=${ticketID} AND ${preDeliverySql}`);
  await notifyChangeById(tx, ticketID);
  return true;
}

async function retryResumeChecksIn(tx: DbExecutor, ticketID: string, available: boolean) {
  if (!available)
    throw new CommandError("conflict", "Resume checks only for an active implementation");
  const [resumed] = await tx.execute<{ id: string }>(query`
    UPDATE kabiro.ticket
    SET delivery_state='verifying', delivery_error=NULL, updated_at=now()
    WHERE id=${ticketID} AND head_sha IS NOT NULL AND trashed_at IS NULL AND ${preDeliverySql}
    RETURNING id`);
  if (!resumed)
    throw new CommandError("conflict", "Resume checks only after a candidate commit is present");
  await notifyChangeById(tx, ticketID);
  return true;
}

async function retryReviewIn(
  tx: DbExecutor,
  ticketID: string,
  commandID: string,
  previousReviewID: string,
) {
  const [existing] = await tx.execute<{ ticketID: string }>(query`
    SELECT ticket_id AS "ticketID" FROM kabiro.verification WHERE review_id=${commandID}::uuid LIMIT 1`);
  if (existing) {
    if (existing.ticketID !== ticketID)
      throw new CommandError("conflict", "Retry command ID belongs to another change");
    return false;
  }
  if (activeRuns.hasActiveChange(ticketID))
    throw new CommandError("conflict", "Wait for active work to finish before retrying review");
  const [updated] = await tx.execute<{ id: string }>(query`
    UPDATE kabiro.verification
    SET review_id=${commandID}::uuid,
        review_state='pending',
        review_result=NULL,
        review_scenarios='[]'::jsonb,
        updated_at=now()
    WHERE ticket_id=${ticketID}::uuid AND review_id=${previousReviewID}::uuid
    RETURNING id`);
  if (!updated) throw new CommandError("conflict", "A newer candidate review already exists");
  await tx.execute(query`
    UPDATE kabiro.ticket SET delivery_state='reviewing', delivery_error=NULL, updated_at=now()
    WHERE id=${ticketID} AND ${preDeliverySql}`);
  await notifyChangeById(tx, ticketID);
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
    const locked = await readTicketScopeIn(tx, ticketID);
    await (step.kind === "review" ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
      tx,
      userID,
      locked.projectID,
    );
    if (step.kind === "bootstrap") return retryBootstrapIn(tx, ticketID, step.verificationID);
    if (step.kind === "resume-checks") return retryResumeChecksIn(tx, ticketID, locked.available);
    return retryReviewIn(tx, ticketID, commandID, step.previousReviewID);
  });
  if (admitted && step.kind === "review" && step.agent.review)
    await step.agent.review(ticketID, commandID, userID);
  return admitted;
}
