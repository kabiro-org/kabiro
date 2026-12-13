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
import { appendStagingPromotion } from "./promotion";
import { verificationWorkflowPath } from "./verification";

const DELIVERY_PROMOTION_KIND = "delivery.promotion";

type PullRequestMetaRow = {
  number?: number | null;
  url?: string | null;
  state?: string;
};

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
  db: DrizzleDB,
  changeID: string,
  mergeID: string,
  patch: { state: "succeeded" | "failed"; mergeSha?: string | null },
) {
  const updated = await db
    .update(changeTable)
    .set({
      meta: query`jsonb_set(
        ${changeTable.meta},
        '{merge}',
        (${changeTable.meta}->'merge') || ${JSON.stringify(patch)}::jsonb
      )`,
    })
    .where(
      and(
        eq(changeTable.id, changeID),
        query`${changeTable.meta}->'merge'->>'id' = ${mergeID}::text`,
        query`${changeTable.meta}->'merge'->>'state' = 'pending'`,
      ),
    )
    .returning({ id: changeTable.id });
  if (updated.length > 0) await notifyChangeById(db, changeID);
}

export async function ensurePullRequest(
  db: DrizzleDB,
  forge: ForgeClient,
  allowedOwner: string,
  change: DeliveryChangeRow,
) {
  const repository = forgeRepositoryFromURL(change.repositoryURL);
  if (repository.owner !== allowedOwner) {
    throw new Error("Project Forge owner is not allowed");
  }
  const [existing] = await db
    .select({
      entry: query<PullRequestMetaRow | null>`${changeTable.meta}->'pullRequest'`,
    })
    .from(changeTable)
    .where(eq(changeTable.id, change.id))
    .limit(1);
  if (existing?.entry?.state === "succeeded") {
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
  const updated = await db
    .update(changeTable)
    .set({
      meta: query`${changeTable.meta} || jsonb_build_object(
        'pullRequest',
        ${JSON.stringify({
          number: pullRequest.number,
          url: pullRequest.url,
          state: "succeeded",
        })}::jsonb
      )`,
    })
    .where(eq(changeTable.id, change.id))
    .returning({ id: changeTable.id });
  if (updated.length > 0) await notifyChangeById(db, change.id);
  return { repository, pullRequest };
}

export async function reconcileMerge(
  database: Database,
  db: DrizzleDB,
  forge: ForgeClient,
  change: DeliveryChangeRow,
  repository: ForgeRepository,
) {
  const [row] = await db
    .select({
      merge: query<MergeMetaRow | null>`${changeTable.meta}->'merge'`,
      deliveryApprovals: changeTable.deliveryApprovals,
    })
    .from(changeTable)
    .where(eq(changeTable.id, change.id))
    .limit(1);
  const merge = row?.merge ?? null;
  const matchedApproval = merge
    ? row?.deliveryApprovals.find((a) => a.id === merge.approvalId)
    : undefined;
  const operation =
    merge && matchedApproval
      ? {
          id: merge.id,
          state: merge.state,
          commitSHA: merge.commitSha,
          baseSHA: merge.baseSha,
          pullRequestNumber: String(merge.pullRequestNumber),
        }
      : undefined;
  if (!operation || operation.state === "failed") return;
  const ensurePromotion = async (transaction: DatabaseTransaction) => {
    // Imported Projects need not have opened Main Preview before their first
    // Delivery. Initialize only its empty selection, never replace an
    // existing Preview, and persist the Promotion before starting compute.
    const tx = drizzleTransaction(transaction);
    const [confirmed] = await tx
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.id, change.id),
          query`${changeTable.meta}->'merge'->>'id' = ${operation.id}::text`,
          query`${changeTable.meta}->'merge'->>'state' = 'succeeded'`,
        ),
      );
    if (!confirmed) return;
    const [projectRow] = await tx
      .select({ stagingPreview: project.stagingPreview })
      .from(project)
      .where(eq(project.id, change.projectID))
      .for("no key update");
    if (!projectRow) return;
    let stagingPreview = projectRow.stagingPreview;
    if (!stagingPreview) {
      stagingPreview = {
        state: "pending",
        revision: operation.commitSHA,
        runtimeAttemptId: null,
      };
      await tx
        .update(project)
        .set({ stagingPreview, updatedAt: query`now()` })
        .where(and(eq(project.id, change.projectID), isNull(project.stagingPreview)));
      await notifyInvalidation(transaction, { projectId: change.projectID, scope: "lifecycle" });
    }
    const activeKey = `${DELIVERY_PROMOTION_KIND}:${change.projectID}`;
    const idempotencyKey = `${DELIVERY_PROMOTION_KIND}:${change.id}:1`;
    const [conflict] = await tx
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.projectId, change.projectID),
          query`EXISTS (
            SELECT 1 FROM jsonb_array_elements(${changeTable.stagingPromotions}) AS el
            WHERE el->>'activeKey' = ${activeKey}
               OR (${changeTable.id} = ${change.id} AND ((el->>'ordinal')::integer = 1 OR el->>'idempotencyKey' = ${idempotencyKey}))
          )`,
        ),
      )
      .limit(1);
    if (conflict) return;
    const now = new Date().toISOString();
    const record: StagingPromotionRecord = {
      id: crypto.randomUUID(),
      ordinal: 1,
      commitSha: operation.commitSHA,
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
    const [lockedChange] = await tx
      .select({ stagingPromotions: changeTable.stagingPromotions })
      .from(changeTable)
      .where(eq(changeTable.id, change.id))
      .for("update");
    if (!lockedChange) return;
    await tx
      .update(changeTable)
      .set({
        stagingPromotions: appendStagingPromotion(lockedChange.stagingPromotions, record),
      })
      .where(eq(changeTable.id, change.id));
    await notifyChangeById(transaction, change.id, { releases: true });
  };
  if (operation.state === "succeeded") {
    // Continue the confirmed outcome without repeating its external merge.
    // The same insert also closes an interrupted first-Delivery admission.
    await database.client.begin(ensurePromotion);
    return;
  }
  const failPendingMerge = async (failure: string) => {
    await database.client.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      await tx
        .select({ id: changeTable.id })
        .from(changeTable)
        .where(eq(changeTable.id, change.id))
        .for("update");
      await updateMergeMeta(tx, change.id, operation.id, { state: "failed" });
      await tx
        .update(changeTable)
        .set({
          state: "active",
          failure,
          version: query`${changeTable.version}+1`,
        })
        .where(and(eq(changeTable.id, change.id), eq(changeTable.state, "delivering")));
    });
  };
  let pullRequest = await forge.getPullRequest(repository, change.defaultBranch, change.branchName);
  const base = await forge.getDefaultBranch(repository);
  if (
    base.headSha !== operation.commitSHA &&
    !pullRequest?.merged &&
    (!pullRequest ||
      pullRequest.headSha !== operation.commitSHA ||
      base.headSha !== operation.baseSHA)
  ) {
    pullRequest = await forge.getPullRequest(repository, change.defaultBranch, change.branchName);
  }
  const alreadyMerged =
    base.headSha === operation.commitSHA ||
    Boolean(pullRequest?.merged && pullRequest.headSha === operation.commitSHA);
  if (
    !alreadyMerged &&
    (!pullRequest ||
      pullRequest.headSha !== operation.commitSHA ||
      base.headSha !== operation.baseSHA)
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
            base.headSha === operation.commitSHA
              ? base.headSha
              : (mergeCommitSha ?? operation.commitSHA),
        }
      : await forge.mergeFastForward(
          repository,
          Number(operation.pullRequestNumber),
          operation.commitSHA,
          change.defaultBranch,
        );
    await database.client.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      // Lock project before change to match promotion.ts lock order.
      await tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, change.projectID))
        .for("no key update");
      await tx
        .select({ id: changeTable.id })
        .from(changeTable)
        .where(eq(changeTable.id, change.id))
        .for("update");
      await updateMergeMeta(tx, change.id, operation.id, {
        state: "succeeded",
        mergeSha: merged.headSha,
      });
      await ensurePromotion(transaction);
      await tx
        .update(changeTable)
        .set({
          state: "delivering",
          failure: null,
          version: query`${changeTable.version}+1`,
        })
        .where(eq(changeTable.id, change.id));
    });
  } catch (cause) {
    if (cause instanceof ForgeAmbiguousWriteError) throw cause;
    await failPendingMerge(failureMessage(cause, "Merge failed"));
  }
}
