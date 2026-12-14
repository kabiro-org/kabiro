import { and, eq, isNull, sql as query, type SQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { change as changeModel, project, type StagingPromotionRecord, ticket } from "#db/schema";
import type { ForgeRepository } from "#forge/contracts";
import { type createForgejoClient, ForgeAmbiguousWriteError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeAttemptView } from "../runtime/types";
import { buildPromotionRecord, retryDeliveryStep } from "./retry";
import {
  bounded,
  type Database,
  type DeliveryChangeRow,
  type DrizzleDB,
  type ForgeClient,
  failureMessage,
} from "./state";
import { stopVerificationResources, verificationWorkflowPath } from "./verification";

// Stage 2: callers can migrate directly to retryDeliveryStep.
export const retryPromotion = (
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  commandID: string,
  promotionID: string,
  defaultHead: (repositoryURL: string) => Promise<string>,
) =>
  retryDeliveryStep(database, changeID, userID, commandID, {
    kind: "promotion",
    promotionID,
    defaultHead,
  });

type MergeMetaRow = {
  id: string;
  approvalId: string;
  commitSha: string;
  baseSha: string;
  pullRequestNumber: number | string;
  mergeSha?: string | null;
  state: string;
};

export async function ensurePullRequest(
  db: DrizzleDB,
  forge: ForgeClient,
  allowedOwner: string,
  change: DeliveryChangeRow,
) {
  const repository = forgeRepositoryFromURL(change.repositoryURL);
  if (repository.owner !== allowedOwner) throw new Error("Project Forge owner is not allowed");
  const [existing] = await db.execute<{ state: string | null }>(
    query`SELECT meta->'pullRequest'->>'state' AS state FROM kabiro.change WHERE id=${change.id} LIMIT 1`,
  );
  if (existing?.state === "succeeded") {
    const pullRequest = await forge.getPullRequest(
      repository,
      change.defaultBranch,
      change.branchName,
    );
    if (!pullRequest) throw new Error("Persisted pull request is missing in Forgejo");
    return { repository, pullRequest };
  }
  const protectedWorkflow = await forge.getFile(
    repository,
    verificationWorkflowPath,
    change.defaultBranch,
  );
  if (!protectedWorkflow.trim()) throw new Error("Kabiro Verification workflow is empty");
  await forge.ensureDefaultBranchProtection(repository, change.defaultBranch);
  const pullRequest = await forge.ensurePullRequest({
    repository,
    baseBranch: change.defaultBranch,
    headBranch: change.branchName,
    expectedHeadSha: change.commitSHA ?? "",
    title: change.title,
    body: bounded(change.description, 10_000),
  });
  const updated = await db.execute<{ id: string }>(query`
    UPDATE kabiro.change
    SET meta = meta || jsonb_build_object('pullRequest', ${JSON.stringify({ number: pullRequest.number, url: pullRequest.url, state: "succeeded" })}::jsonb)
    WHERE id=${change.id} RETURNING id`);
  if (updated.length > 0) await notifyChangeById(db, change.id);
  return { repository, pullRequest };
}

async function ensurePromotionIn(
  sql: DatabaseTransaction,
  change: DeliveryChangeRow,
  merge: MergeMetaRow,
) {
  const [proj] = await sql<{ stagingPreview: typeof project.$inferSelect.stagingPreview }[]>`
    SELECT staging_preview AS "stagingPreview" FROM kabiro.project WHERE id=${change.projectID}`;
  if (!proj) return;
  let stagingPreview = proj.stagingPreview;
  if (!stagingPreview) {
    stagingPreview = { state: "pending", revision: merge.commitSha, runtimeAttemptId: null };
    const [setPreview] = await drizzleTransaction(sql)
      .update(project)
      .set({ stagingPreview, updatedAt: query`now()` })
      .where(and(eq(project.id, change.projectID), isNull(project.stagingPreview)))
      .returning({ id: project.id });
    if (setPreview)
      await notifyInvalidation(sql, { projectId: change.projectID, scope: "lifecycle" });
  }
  const record = buildPromotionRecord({
    id: crypto.randomUUID(),
    ordinal: 1,
    commitSha: merge.commitSha,
    previousRuntimeAttemptId: stagingPreview.runtimeAttemptId ?? null,
    createdBy: change.userID,
  });
  const [inserted] = await drizzleTransaction(sql)
    .update(changeModel)
    .set({ stagingPromotion: record })
    .where(
      and(
        eq(changeModel.id, change.id),
        isNull(changeModel.stagingPromotion),
        query`${changeModel.meta}->'merge'->>'id' = ${merge.id}::text`,
        query`${changeModel.meta}->'merge'->>'state' = 'succeeded'`,
      ),
    )
    .returning({ id: changeModel.id });
  if (inserted) await notifyChangeById(sql, change.id, { releases: true });
}

export async function reconcileMerge(
  database: Database,
  _db: DrizzleDB,
  forge: ForgeClient,
  change: DeliveryChangeRow,
  repository: ForgeRepository,
) {
  const [row] = await database.client<{ merge: MergeMetaRow | null; approvalId: string | null }[]>`
    SELECT meta->'merge' AS merge, delivery_approval->>'id' AS "approvalId" FROM kabiro.change WHERE id=${change.id} LIMIT 1`;
  const merge = row?.merge && row.approvalId === row.merge.approvalId ? row.merge : null;
  if (!merge || merge.state === "failed") return;
  if (merge.state === "succeeded") {
    await database.client.begin((sql) => ensurePromotionIn(sql, change, merge));
    return;
  }

  const failPendingMerge = async (failure: string) => {
    const [updated] = await database.client<{ id: string }[]>`
      UPDATE kabiro.change
      SET state='active', failure=${failure}, version=version+1,
          meta = jsonb_set(meta, '{merge}', (meta->'merge') || '{"state":"failed"}'::jsonb)
      WHERE id=${change.id} AND state='delivering' AND meta->'merge'->>'id'=${merge.id}::text AND meta->'merge'->>'state'='pending'
      RETURNING id`;
    if (updated) await notifyChangeById(database.db, change.id);
  };

  let [pullRequest, base] = await Promise.all([
    forge.getPullRequest(repository, change.defaultBranch, change.branchName),
    forge.getDefaultBranch(repository),
  ]);
  if (
    base.headSha !== merge.commitSha &&
    !pullRequest?.merged &&
    (!pullRequest || pullRequest.headSha !== merge.commitSha || base.headSha !== merge.baseSha)
  ) {
    pullRequest = await forge.getPullRequest(repository, change.defaultBranch, change.branchName);
  }
  const alreadyMerged =
    base.headSha === merge.commitSha ||
    Boolean(pullRequest?.merged && pullRequest.headSha === merge.commitSha);
  if (
    !alreadyMerged &&
    (!pullRequest || pullRequest.headSha !== merge.commitSha || base.headSha !== merge.baseSha)
  ) {
    await failPendingMerge("Delivery basis changed before merge");
    return;
  }

  try {
    const mergeCommitSha =
      pullRequest?.merged &&
      "mergeCommitSha" in pullRequest &&
      typeof pullRequest.mergeCommitSha === "string" &&
      pullRequest.mergeCommitSha
        ? pullRequest.mergeCommitSha
        : null;
    const merged = alreadyMerged
      ? {
          headSha:
            base.headSha === merge.commitSha ? base.headSha : (mergeCommitSha ?? merge.commitSha),
        }
      : await forge.mergeFastForward(
          repository,
          Number(merge.pullRequestNumber),
          merge.commitSha,
          change.defaultBranch,
        );
    await database.client.begin(async (sql) => {
      const patch = JSON.stringify({ state: "succeeded", mergeSha: merged.headSha });
      await sql`
        UPDATE kabiro.change
        SET state='delivering', failure=NULL, version=version+1,
            meta = CASE WHEN meta->'merge'->>'id'=${merge.id}::text AND meta->'merge'->>'state'='pending'
              THEN jsonb_set(meta, '{merge}', (meta->'merge') || ${patch}::jsonb) ELSE meta END
        WHERE id=${change.id}`;
      await notifyChangeById(sql, change.id);
      await ensurePromotionIn(sql, change, merge);
    });
  } catch (cause) {
    if (cause instanceof ForgeAmbiguousWriteError) throw cause;
    await failPendingMerge(failureMessage(cause, "Merge failed"));
  }
}

type PromotionChange = {
  id: string;
  projectID: string;
  ticketID: string;
  userID: string;
  runtimeAttemptID: string | null;
};

export function createDeliveryPromotion(
  database: ReturnType<typeof createDatabase>,
  runtime: {
    startStagingReplacement(id: string, userID: string): Promise<RuntimeAttemptView | null>;
    pause(id: string): Promise<RuntimeAttemptView | null>;
    stop(id: string): Promise<RuntimeAttemptView | null>;
  },
  forge: Pick<ReturnType<typeof createForgejoClient>, "deleteRunner">,
  retireBranch: (id: string) => Promise<void>,
) {
  async function patchPromotion(changeID: string, promotionID: string, patch: SQL) {
    await database.db
      .update(changeModel)
      .set({ stagingPromotion: query`${changeModel.stagingPromotion} || ${patch}` })
      .where(
        and(
          eq(changeModel.id, changeID),
          query`${changeModel.stagingPromotion}->>'id' = ${promotionID}`,
        ),
      );
    await notifyChangeById(database.db, changeID, { releases: true });
  }

  async function cleanupDelivery(
    change: PromotionChange,
    repository: ForgeRepository,
    promotion: {
      id: string;
      previousAttemptID: string | null;
      replacementAttemptID: string | null;
    },
  ) {
    const stopPreviousID =
      promotion.previousAttemptID && promotion.previousAttemptID !== promotion.replacementAttemptID
        ? promotion.previousAttemptID
        : null;
    try {
      const runtimeIDs = [stopPreviousID, change.runtimeAttemptID].filter(
        (id): id is string => id !== null,
      );
      const [attemptRows, verificationRows] = await Promise.all([
        runtimeIDs.length
          ? database.client<{ id: string; state: string }[]>`
              SELECT id, state FROM kabiro.runtime_attempt WHERE id IN ${database.client(runtimeIDs)}`
          : Promise.resolve([]),
        database.client<
          {
            id: string;
            runtimeAttemptID: string | null;
            runtimeState: string | null;
            runnerID: string | null;
          }[]
        >`
          SELECT v.id, v.runtime_attempt_id AS "runtimeAttemptID", a.state AS "runtimeState", v.meta->>'runnerId' AS "runnerID"
          FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
          WHERE v.change_id=${change.id}`,
      ]);
      const states = new Map(attemptRows.map((r) => [r.id, r.state]));
      const steps: Promise<unknown>[] = verificationRows.map((rec) =>
        stopVerificationResources({ db: database.db, runtime, forge }, repository, rec),
      );
      if (stopPreviousID && states.get(stopPreviousID) !== "stopped")
        steps.push(runtime.stop(stopPreviousID));
      const wsState = change.runtimeAttemptID ? states.get(change.runtimeAttemptID) : undefined;
      if (change.runtimeAttemptID && (!wsState || !["paused", "stopped"].includes(wsState)))
        steps.push(runtime.pause(change.runtimeAttemptID));

      const settled = await Promise.allSettled(steps);
      settled.push(...(await Promise.allSettled([retireBranch(change.id)])));
      const failed = settled.find((item) => item.status === "rejected");
      if (failed) throw failed.reason;

      await patchPromotion(
        change.id,
        promotion.id,
        query`jsonb_build_object('lastError', NULL::text, 'completedAt', COALESCE(NULLIF(${changeModel.stagingPromotion}->>'completedAt','')::timestamptz, now()), 'updatedAt', now())`,
      );
    } catch (cause) {
      const error = bounded(cause instanceof Error ? cause.message : "Delivery cleanup failed");
      await patchPromotion(
        change.id,
        promotion.id,
        query`jsonb_build_object('lastError', ${error}::text, 'updatedAt', now())`,
      );
    }
  }

  async function reconcilePromotionInner(
    change: PromotionChange,
    repository: ForgeRepository,
    allowStart: boolean,
  ) {
    const [row] = await database.client<
      { promotion: StagingPromotionRecord | null; replacementState: string | null }[]
    >`
      SELECT c.staging_promotion AS promotion, a.state AS "replacementState"
      FROM kabiro.change c LEFT JOIN kabiro.runtime_attempt a ON a.id=(c.staging_promotion->>'replacementRuntimeAttemptId')::uuid
      WHERE c.id=${change.id}`;
    const current = row?.promotion;
    if (!current || current.state === "failed") return;
    const cleanupTarget = {
      id: current.id,
      previousAttemptID: current.previousRuntimeAttemptId,
      replacementAttemptID: current.replacementRuntimeAttemptId,
    };
    if (current.state === "succeeded") {
      if (!current.completedAt || current.lastError !== null)
        await cleanupDelivery(change, repository, cleanupTarget);
      return;
    }
    if (!current.replacementRuntimeAttemptId) {
      if (!allowStart) return;
      const started = await runtime.startStagingReplacement(
        current.id,
        current.createdBy ?? change.userID,
      );
      if (started?.state === "ready") await reconcilePromotionInner(change, repository, false);
      return;
    }
    if (row.replacementState === "failed" || row.replacementState === "stopped") {
      await patchPromotion(
        change.id,
        current.id,
        query`jsonb_build_object('state', 'failed', 'lastError', 'Replacement Staging failed before readiness', 'completedAt', now(), 'updatedAt', now())`,
      );
      await database.client
        .begin((tx) =>
          broadcastWorkerGateIn(tx, {
            projectId: change.projectID,
            ticketId: change.ticketID,
            gate: "blocked",
            gateKey: `blocked-promotion:${change.id}:${current.id}`,
            summary: "Replacement Staging failed before readiness.",
          }),
        )
        .catch(reportFailure("Delivery promotion blocked gate notification failed"));
      return;
    }
    if (row.replacementState !== "ready") return;

    const transitioned = await database.client.begin(async (tx) => {
      await tx`SELECT id FROM kabiro.project WHERE id=${change.projectID} FOR NO KEY UPDATE`;
      const db = drizzleTransaction(tx);
      const [delivered] = await db
        .update(changeModel)
        .set({
          stagingPromotion: query`${changeModel.stagingPromotion} || jsonb_build_object('state', 'succeeded', 'completedAt', NULL::timestamptz, 'updatedAt', now(), 'lastError', NULL::text)`,
          state: "delivered",
          cancelRequestedAt: query`now()`,
          failure: null,
          version: query`${changeModel.version} + 1`,
        })
        .where(
          and(
            eq(changeModel.id, change.id),
            eq(changeModel.state, "delivering"),
            query`${changeModel.stagingPromotion}->>'id' = ${current.id}`,
          ),
        )
        .returning({ id: changeModel.id });
      if (!delivered) return false;
      await db
        .update(project)
        .set({
          stagingPreview: {
            state: "attached",
            revision: current.commitSha,
            runtimeAttemptId: current.replacementRuntimeAttemptId,
          },
          updatedAt: query`now()`,
        })
        .where(eq(project.id, change.projectID));
      await db
        .update(ticket)
        .set({ state: "done", version: query`${ticket.version} + 1`, updatedAt: query`now()` })
        .where(eq(ticket.id, change.ticketID));
      await broadcastWorkerGateIn(tx, {
        projectId: change.projectID,
        ticketId: change.ticketID,
        gate: "delivered",
        gateKey: `delivered:${change.id}`,
      });
      await notifyInvalidation(tx, [
        ...changeInvalidationEvents({
          projectId: change.projectID,
          changeId: change.id,
          ticketId: change.ticketID,
          releases: true,
        }),
        ...ticketInvalidationEvents({
          projectId: change.projectID,
          ticketId: change.ticketID,
          planning: true,
          conversation: true,
        }),
      ]);
      return true;
    });
    if (transitioned) await cleanupDelivery(change, repository, cleanupTarget);
  }

  return (change: PromotionChange, repository: ForgeRepository) =>
    reconcilePromotionInner(change, repository, true);
}
