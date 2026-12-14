import { and, eq, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import { change as changeTable, project, type StagingPromotionRecord } from "#db/schema";
import type { ForgeRepository } from "#forge/contracts";
import { ForgeAmbiguousWriteError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import {
  bounded,
  type Database,
  type DeliveryChangeRow,
  type DrizzleDB,
  type ForgeClient,
  failureMessage,
} from "./controller-projection";
import { promotionActiveKey, promotionIdempotencyKey } from "./promotion";
import { verificationWorkflowPath } from "./verification";

type MergeMetaRow = {
  id: string;
  approvalId: string;
  commitSha: string;
  baseSha: string;
  pullRequestNumber: number | string;
  mergeSha?: string | null;
  state: string;
};

async function updateMergeMeta(
  tx: DatabaseTransaction,
  changeID: string,
  mergeID: string,
  patch: { state: "succeeded" | "failed"; mergeSha?: string | null },
) {
  const updated = await tx<{ id: string }[]>`
    UPDATE kabiro.change SET meta = jsonb_set(meta, '{merge}', (meta->'merge') || ${JSON.stringify(patch)}::jsonb)
    WHERE id=${changeID} AND meta->'merge'->>'id'=${mergeID}::text AND meta->'merge'->>'state'='pending'
    RETURNING id`;
  if (updated.length > 0) await notifyChangeById(tx, changeID);
}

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

  const ensurePromotion = async (sql: DatabaseTransaction) => {
    const [confirmed] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.change WHERE id=${change.id} AND meta->'merge'->>'id'=${merge.id}::text AND meta->'merge'->>'state'='succeeded'`;
    if (!confirmed) return;
    const [projectRow] = await sql<
      { stagingPreview: typeof project.$inferSelect.stagingPreview }[]
    >`
      SELECT staging_preview AS "stagingPreview" FROM kabiro.project WHERE id=${change.projectID} FOR NO KEY UPDATE`;
    if (!projectRow) return;
    let stagingPreview = projectRow.stagingPreview;
    if (!stagingPreview) {
      stagingPreview = { state: "pending", revision: merge.commitSha, runtimeAttemptId: null };
      await drizzleTransaction(sql)
        .update(project)
        .set({ stagingPreview, updatedAt: query`now()` })
        .where(and(eq(project.id, change.projectID), isNull(project.stagingPreview)));
      await notifyInvalidation(sql, { projectId: change.projectID, scope: "lifecycle" });
    }
    const [lockedChange] = await sql<{ stagingPromotion: StagingPromotionRecord | null }[]>`
      SELECT staging_promotion AS "stagingPromotion" FROM kabiro.change WHERE id=${change.id} FOR UPDATE`;
    if (!lockedChange || lockedChange.stagingPromotion !== null) return;
    const activeKey = promotionActiveKey(change.projectID);
    const idempotencyKey = promotionIdempotencyKey(change.id, 1);
    const [conflict] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.change WHERE project_id=${change.projectID}
        AND (staging_promotion->>'activeKey'=${activeKey} OR staging_promotion->>'idempotencyKey'=${idempotencyKey}) LIMIT 1`;
    if (conflict) return;
    const now = new Date().toISOString();
    const record: StagingPromotionRecord = {
      id: crypto.randomUUID(),
      ordinal: 1,
      commitSha: merge.commitSha,
      previousRuntimeAttemptId: stagingPreview.runtimeAttemptId ?? null,
      replacementRuntimeAttemptId: null,
      supersedesId: null,
      retryCommandId: null,
      state: "pending",
      lastError: null,
      activeKey,
      idempotencyKey,
      createdBy: change.userID,
      requestedAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await drizzleTransaction(sql)
      .update(changeTable)
      .set({ stagingPromotion: record })
      .where(and(eq(changeTable.id, change.id), isNull(changeTable.stagingPromotion)));
    await notifyChangeById(sql, change.id, { releases: true });
  };

  if (merge.state === "succeeded") {
    await database.client.begin(ensurePromotion);
    return;
  }
  const failPendingMerge = (failure: string) =>
    database.client.begin(async (sql) => {
      await sql`SELECT id FROM kabiro.change WHERE id=${change.id} FOR UPDATE`;
      await updateMergeMeta(sql, change.id, merge.id, { state: "failed" });
      await sql`UPDATE kabiro.change SET state='active', failure=${failure}, version=version+1 WHERE id=${change.id} AND state='delivering'`;
    });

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
      await sql`SELECT id FROM kabiro.project WHERE id=${change.projectID} FOR NO KEY UPDATE`;
      await sql`SELECT id FROM kabiro.change WHERE id=${change.id} FOR UPDATE`;
      await updateMergeMeta(sql, change.id, merge.id, {
        state: "succeeded",
        mergeSha: merged.headSha,
      });
      await ensurePromotion(sql);
      await sql`UPDATE kabiro.change SET state='delivering', failure=NULL, version=version+1 WHERE id=${change.id}`;
    });
  } catch (cause) {
    if (cause instanceof ForgeAmbiguousWriteError) throw cause;
    await failPendingMerge(failureMessage(cause, "Merge failed"));
  }
}
