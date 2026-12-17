import { sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import type { project, StagingPromotionRecord } from "#db/schema";
import type { ForgeRepository } from "#forge/contracts";
import { ForgeAmbiguousWriteError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { reportFailure } from "../../platform/server/failure-log";
import { buildPromotionRecord } from "./retry";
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
  db: DbExecutor,
  forge: ForgeClient,
  allowedOwner: string,
  change: DeliveryState,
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
  const wf = await forge.getFile(repository, verificationWorkflowPath, change.defaultBranch);
  if (!wf.trim()) throw new Error("Kabiro Verification workflow is empty");
  await forge.ensureDefaultBranchProtection(repository, change.defaultBranch);
  const pullRequest = await forge.ensurePullRequest({
    repository,
    baseBranch: change.defaultBranch,
    headBranch: change.branchName,
    expectedHeadSha: change.commitSHA ?? "",
    title: change.title,
    body: bounded(change.description, 10_000),
  });
  const prJson = JSON.stringify({
    number: pullRequest.number,
    url: pullRequest.url,
    state: "succeeded",
  });
  await notifyIf(
    db,
    await db.execute<{ id: string }>(
      query`UPDATE kabiro.change SET meta = meta || jsonb_build_object('pullRequest', ${prJson}::text::jsonb) WHERE id=${change.id} RETURNING id`,
    ),
    change.id,
  );
  return { repository, pullRequest };
}

async function ensurePromotionIn(tx: DbExecutor, change: DeliveryState, merge: MergeMetaRow) {
  const [proj] = await tx.execute<{ stagingPreview: typeof project.$inferSelect.stagingPreview }>(
    query`SELECT staging_preview AS "stagingPreview" FROM kabiro.project WHERE id=${change.projectID}`,
  );
  if (!proj) return;
  let preview = proj.stagingPreview;
  if (!preview) {
    preview = { state: "pending", revision: merge.commitSha, runtimeAttemptId: null };
    const [set] = await tx.execute<{ id: string }>(query`
      UPDATE kabiro.project SET staging_preview=${JSON.stringify(preview)}::text::jsonb, updated_at=now()
      WHERE id=${change.projectID} AND staging_preview IS NULL RETURNING id`);
    if (set) await notifyInvalidation(tx, { projectId: change.projectID, scope: "lifecycle" });
  }
  const record = buildPromotionRecord({
    id: crypto.randomUUID(),
    ordinal: 1,
    commitSha: merge.commitSha,
    previousRuntimeAttemptId: preview.runtimeAttemptId ?? null,
    createdBy: change.userID,
  });
  await notifyIf(
    tx,
    await tx.execute<{ id: string }>(query`
      UPDATE kabiro.change SET staging_promotion=${JSON.stringify(record)}::text::jsonb
      WHERE id=${change.id} AND staging_promotion IS NULL AND meta->'merge'->>'id'=${merge.id}::text AND meta->'merge'->>'state'='succeeded'
      RETURNING id`),
    change.id,
    { releases: true },
  );
}

export async function reconcileMerge(
  database: Database,
  forge: ForgeClient,
  change: DeliveryState,
  repository: ForgeRepository,
) {
  const [row] = await database.client<{ merge: MergeMetaRow | null; approvalId: string | null }[]>`
    SELECT meta->'merge' AS merge, delivery_approval->>'id' AS "approvalId" FROM kabiro.change WHERE id=${change.id} LIMIT 1`;
  const merge = row?.merge && row.approvalId === row.merge.approvalId ? row.merge : null;
  if (!merge || merge.state === "failed") return;
  if (merge.state === "succeeded")
    return database.db.transaction((tx) => ensurePromotionIn(tx, change, merge));

  const failPending = async (failure: string) =>
    notifyIf(
      database.db,
      await database.client<{ id: string }[]>`
        UPDATE kabiro.change SET state='active', failure=${failure}, version=version+1,
            meta = jsonb_set(meta, '{merge}', (meta->'merge') || '{"state":"failed"}'::jsonb)
        WHERE id=${change.id} AND state='delivering' AND meta->'merge'->>'id'=${merge.id}::text AND meta->'merge'->>'state'='pending'
        RETURNING id`,
      change.id,
    );

  let [pr, base] = await Promise.all([
    forge.getPullRequest(repository, change.defaultBranch, change.branchName),
    forge.getDefaultBranch(repository),
  ]);
  const basisMismatch = () =>
    !pr || pr.headSha !== merge.commitSha || base.headSha !== merge.baseSha;
  if (base.headSha !== merge.commitSha && !pr?.merged && basisMismatch())
    pr = await forge.getPullRequest(repository, change.defaultBranch, change.branchName);
  const alreadyMerged =
    base.headSha === merge.commitSha || Boolean(pr?.merged && pr.headSha === merge.commitSha);
  if (!alreadyMerged && basisMismatch())
    return void (await failPending("Delivery basis changed before merge"));

  try {
    const prSha =
      pr?.merged && "mergeCommitSha" in pr && typeof pr.mergeCommitSha === "string"
        ? pr.mergeCommitSha || null
        : null;
    const merged = alreadyMerged
      ? { headSha: base.headSha === merge.commitSha ? base.headSha : (prSha ?? merge.commitSha) }
      : await forge.mergeFastForward(
          repository,
          Number(merge.pullRequestNumber),
          merge.commitSha,
          change.defaultBranch,
        );
    await database.db.transaction(async (tx) => {
      const patch = JSON.stringify({ state: "succeeded", mergeSha: merged.headSha });
      await tx.execute(query`
        UPDATE kabiro.change SET state='delivering', failure=NULL, version=version+1,
            meta = CASE WHEN meta->'merge'->>'id'=${merge.id}::text AND meta->'merge'->>'state'='pending'
              THEN jsonb_set(meta, '{merge}', (meta->'merge') || ${patch}::text::jsonb) ELSE meta END
        WHERE id=${change.id}`);
      await notifyChangeById(tx, change.id);
      await ensurePromotionIn(tx, change, merge);
    });
  } catch (cause) {
    if (cause instanceof ForgeAmbiguousWriteError) throw cause;
    await failPending(failureMessage(cause, "Merge failed"));
  }
}

type PromotionChange = Pick<
  DeliveryState,
  "id" | "projectID" | "ticketID" | "userID" | "runtimeAttemptID"
>;

export function createDeliveryPromotion(
  database: Database,
  runtime: Pick<RuntimeController, "startStagingReplacement" | "pause" | "stop">,
  forge: Pick<ForgeClient, "deleteRunner">,
  retireBranch: (id: string) => Promise<void>,
) {
  async function patchPromo(
    changeID: string,
    promoID: string,
    patch: Record<string, unknown>,
    preserveCompletedAt = false,
  ) {
    const patchJson = JSON.stringify(patch);
    await database.client`
      UPDATE kabiro.change
      SET staging_promotion = CASE WHEN ${preserveCompletedAt}
        THEN staging_promotion || ${patchJson}::text::jsonb || jsonb_build_object('completedAt', COALESCE(NULLIF(staging_promotion->>'completedAt','')::timestamptz, now()), 'updatedAt', now())
        ELSE staging_promotion || ${patchJson}::text::jsonb || jsonb_build_object('updatedAt', now()) END
      WHERE id=${changeID} AND staging_promotion->>'id'=${promoID}`;
    await notifyChangeById(database.db, changeID, { releases: true });
  }

  async function cleanupDelivery(
    change: PromotionChange,
    repository: ForgeRepository,
    promo: { id: string; previousAttemptID: string | null; replacementAttemptID: string | null },
  ) {
    const stopPrev =
      promo.previousAttemptID && promo.previousAttemptID !== promo.replacementAttemptID
        ? promo.previousAttemptID
        : null;
    try {
      const runtimeIDs = [stopPrev, change.runtimeAttemptID].filter(
        (id): id is string => id !== null,
      );
      const [attemptRows, verRows] = await Promise.all([
        runtimeIDs.length
          ? database.client<{ id: string; state: string }[]>`
              SELECT id, state FROM kabiro.runtime_attempt WHERE id IN ${database.client(runtimeIDs)}`
          : [],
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
      const steps: Promise<unknown>[] = verRows.map((rec) =>
        stopVerificationResources({ db: database.db, runtime, forge }, repository, rec),
      );
      if (stopPrev && states.get(stopPrev) !== "stopped") steps.push(runtime.stop(stopPrev));
      const wsState = change.runtimeAttemptID ? states.get(change.runtimeAttemptID) : undefined;
      if (change.runtimeAttemptID && (!wsState || !["paused", "stopped"].includes(wsState)))
        steps.push(runtime.pause(change.runtimeAttemptID));
      const settled = [
        ...(await Promise.allSettled(steps)),
        ...(await Promise.allSettled([retireBranch(change.id)])),
      ];
      const failed = settled.find((item) => item.status === "rejected");
      if (failed) throw failed.reason;
      await patchPromo(change.id, promo.id, { lastError: null }, true);
    } catch (cause) {
      await patchPromo(change.id, promo.id, {
        lastError: bounded(cause instanceof Error ? cause.message : "Delivery cleanup failed"),
      });
    }
  }

  async function reconcileInner(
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
    const cur = row?.promotion;
    if (!cur || cur.state === "failed") return;
    const target = {
      id: cur.id,
      previousAttemptID: cur.previousRuntimeAttemptId,
      replacementAttemptID: cur.replacementRuntimeAttemptId,
    };
    if (cur.state === "succeeded") {
      if (!cur.completedAt || cur.lastError !== null)
        await cleanupDelivery(change, repository, target);
      return;
    }
    if (!cur.replacementRuntimeAttemptId) {
      if (!allowStart) return;
      const started = await runtime.startStagingReplacement(cur.id, cur.createdBy ?? change.userID);
      if (started?.state === "ready") await reconcileInner(change, repository, false);
      return;
    }
    if (row.replacementState === "failed" || row.replacementState === "stopped") {
      await patchPromo(
        change.id,
        cur.id,
        { state: "failed", lastError: "Replacement Staging failed before readiness" },
        true,
      );
      await database.db
        .transaction((tx) =>
          broadcastWorkerGateIn(tx, {
            projectId: change.projectID,
            ticketId: change.ticketID,
            gate: "blocked",
            gateKey: `blocked-promotion:${change.id}:${cur.id}`,
            summary: "Replacement Staging failed before readiness.",
          }),
        )
        .catch(reportFailure("Delivery promotion blocked gate notification failed"));
      return;
    }
    if (row.replacementState !== "ready") return;

    const transitioned = await database.db.transaction(async (tx) => {
      const [delivered] = await tx.execute<{ id: string }>(query`
        UPDATE kabiro.change
        SET staging_promotion = staging_promotion || jsonb_build_object('state', 'succeeded', 'completedAt', NULL::timestamptz, 'updatedAt', now(), 'lastError', NULL::text),
            state='delivered', cancel_requested_at=now(), failure=NULL, version=version+1
        WHERE id=${change.id} AND state='delivering' AND staging_promotion->>'id'=${cur.id} RETURNING id`);
      if (!delivered) return false;
      const previewJson = JSON.stringify({
        state: "attached",
        revision: cur.commitSha,
        runtimeAttemptId: cur.replacementRuntimeAttemptId,
      });
      await tx.execute(
        query`UPDATE kabiro.project SET staging_preview=${previewJson}::text::jsonb, updated_at=now() WHERE id=${change.projectID}`,
      );
      await tx.execute(
        query`UPDATE kabiro.ticket SET state='done', version=version+1, updated_at=now() WHERE id=${change.ticketID}`,
      );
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
    if (transitioned) await cleanupDelivery(change, repository, target);
  }

  return (change: PromotionChange, repository: ForgeRepository) =>
    reconcileInner(change, repository, true);
}
