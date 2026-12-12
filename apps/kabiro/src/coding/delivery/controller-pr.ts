import { and, eq, isNull, sql as query, type SQL } from "drizzle-orm";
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
  id: string;
  state: string;
  number: number | null;
  url: string | null;
};

type MergeMetaRow = {
  id: string;
  state: string;
  commitSha: string;
  baseSha: string;
  pullRequestNumber: number | string;
  approvalId: string;
};

async function updateChangeMetaEntry(
  db: DrizzleDB,
  changeID: string,
  field: "pullRequest" | "merge",
  entryID: string,
  patch: Record<string, unknown>,
  options?: {
    completedAtNow?: boolean;
    extraWhere?: SQL;
  },
) {
  const timestamps = options?.completedAtNow
    ? query`jsonb_build_object('completedAt', now()::text, 'updatedAt', now()::text)`
    : query`jsonb_build_object('updatedAt', now()::text)`;
  const updated = await db
    .update(changeTable)
    .set({
      meta: query`jsonb_set(
        ${changeTable.meta},
        ARRAY[${field}]::text[],
        (${changeTable.meta}->${field}) || ${JSON.stringify(patch)}::jsonb || ${timestamps}
      )`,
    })
    .where(
      and(
        eq(changeTable.id, changeID),
        query`${changeTable.meta}->${field}->>'id' = ${entryID}::text`,
        options?.extraWhere,
      ),
    )
    .returning({ id: changeTable.id });
  if (updated.length > 0) await notifyChangeById(db, changeID);
}

export async function recoverDeliveryOperations(db: DrizzleDB) {
  await db
    .update(changeTable)
    .set({
      meta: query`jsonb_set(
        ${changeTable.meta},
        '{pullRequest}',
        (${changeTable.meta}->'pullRequest') || jsonb_build_object('state', 'ambiguous', 'updatedAt', now()::text)
      )`,
    })
    .where(query`${changeTable.meta}->'pullRequest'->>'state' = 'executing'`);
  await db
    .update(changeTable)
    .set({
      meta: query`jsonb_set(
        ${changeTable.meta},
        '{merge}',
        (${changeTable.meta}->'merge') || jsonb_build_object('state', 'ambiguous', 'updatedAt', now()::text)
      )`,
    })
    .where(query`${changeTable.meta}->'merge'->>'state' = 'executing'`);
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
  const selection = {
    entry: query<PullRequestMetaRow | null>`${changeTable.meta}->'pullRequest'`,
  };
  const readEntry = async () =>
    (await db.select(selection).from(changeTable).where(eq(changeTable.id, change.id)).limit(1))[0]
      ?.entry ?? null;
  let operation = await readEntry();
  if (!operation) {
    const initial = {
      id: crypto.randomUUID(),
      state: "pending",
      repositoryOwner: repository.owner,
      repositoryName: repository.name,
      baseBranch: change.defaultBranch,
      headBranch: change.branchName,
      commitSha: change.commitSHA,
      firstHeadSha: change.commitSHA,
      title: change.title,
      body: bounded(change.description, 10_000),
      number: null,
      url: null,
      error: null,
      createdBy: change.userID,
      completedAt: null,
    };
    const [inserted] = await db
      .update(changeTable)
      .set({
        meta: query`${changeTable.meta} || jsonb_build_object(
          'pullRequest',
          ${JSON.stringify(initial)}::jsonb || jsonb_build_object('createdAt', now()::text, 'updatedAt', now()::text)
        )`,
      })
      .where(
        and(eq(changeTable.id, change.id), query`(${changeTable.meta}->'pullRequest') IS NULL`),
      )
      .returning(selection);
    if (inserted) await notifyChangeById(db, change.id);
    operation = inserted?.entry ?? (await readEntry());
  }
  if (!operation) throw new Error("Pull request intent was not created");
  if (operation.state === "failed") throw new Error("Pull request creation failed");
  if (operation.state !== "succeeded") {
    await updateChangeMetaEntry(
      db,
      change.id,
      "pullRequest",
      operation.id,
      { state: "executing" },
      {
        extraWhere: query`(${changeTable.meta}->'pullRequest'->>'state') IN ('pending', 'ambiguous')`,
      },
    );
    try {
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
      await updateChangeMetaEntry(
        db,
        change.id,
        "pullRequest",
        operation.id,
        {
          state: "succeeded",
          number: pullRequest.number,
          url: pullRequest.url,
          error: null,
        },
        {
          completedAtNow: true,
          extraWhere: query`${changeTable.meta}->'pullRequest'->>'state' = 'executing'`,
        },
      );
      return { repository, pullRequest };
    } catch (cause) {
      const message = failureMessage(cause, "Pull request failed");
      if (cause instanceof ForgeAmbiguousWriteError) {
        await updateChangeMetaEntry(
          db,
          change.id,
          "pullRequest",
          operation.id,
          { state: "ambiguous", error: message },
          {
            extraWhere: query`${changeTable.meta}->'pullRequest'->>'state' = 'executing'`,
          },
        );
        return null;
      }
      await updateChangeMetaEntry(
        db,
        change.id,
        "pullRequest",
        operation.id,
        { state: "failed", error: message },
        {
          completedAtNow: true,
          extraWhere: query`${changeTable.meta}->'pullRequest'->>'state' = 'executing'`,
        },
      );
      throw cause;
    }
  }
  const pullRequest = await forge.getPullRequest(
    repository,
    change.defaultBranch,
    change.branchName,
  );
  if (!pullRequest) throw new Error("Persisted pull request is missing in Forgejo");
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
  const outcomeUnknown = operation.state === "ambiguous" || operation.state === "executing";
  const pullRequest = await forge.getPullRequest(
    repository,
    change.defaultBranch,
    change.branchName,
  );
  const base = await forge.getDefaultBranch(repository);
  if (
    base.headSha !== operation.commitSHA &&
    (!pullRequest ||
      pullRequest.headSha !== operation.commitSHA ||
      base.headSha !== operation.baseSHA)
  ) {
    if (outcomeUnknown) {
      // A later default-branch commit cannot prove whether the earlier
      // merge happened. Keep the Project fenced rather than replaying it.
      await updateChangeMetaEntry(
        db,
        change.id,
        "merge",
        operation.id,
        {
          state: "ambiguous",
          error: "Default branch moved before the earlier merge outcome was confirmed",
          completedAt: null,
        },
        {
          extraWhere: query`(${changeTable.meta}->'merge'->>'state') IN ('executing', 'ambiguous')`,
        },
      );
      return;
    }
    await database.client.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      await tx
        .select({ id: changeTable.id })
        .from(changeTable)
        .where(eq(changeTable.id, change.id))
        .for("update");
      await updateChangeMetaEntry(
        tx,
        change.id,
        "merge",
        operation.id,
        {
          state: "failed",
          error: "Delivery gate moved before merge",
        },
        {
          completedAtNow: true,
          extraWhere: query`(${changeTable.meta}->'merge'->>'state') NOT IN ('succeeded', 'failed')`,
        },
      );
      await tx
        .update(changeTable)
        .set({
          state: "active",
          failure: "Delivery basis changed before merge",
          version: query`${changeTable.version}+1`,
        })
        .where(and(eq(changeTable.id, change.id), eq(changeTable.state, "delivering")));
    });
    return;
  }
  await updateChangeMetaEntry(
    db,
    change.id,
    "merge",
    operation.id,
    { state: "executing" },
    {
      extraWhere: query`(${changeTable.meta}->'merge'->>'state') IN ('pending', 'ambiguous')`,
    },
  );
  try {
    const pullRequestNumber = operation.pullRequestNumber;
    const commitSHA = operation.commitSHA;
    const merged =
      base.headSha === operation.commitSHA
        ? { headSha: base.headSha }
        : await forge.mergeFastForward(
            repository,
            Number(pullRequestNumber),
            commitSHA,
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
      await updateChangeMetaEntry(
        tx,
        change.id,
        "merge",
        operation.id,
        {
          state: "succeeded",
          mergeSha: merged.headSha,
          error: null,
        },
        { completedAtNow: true },
      );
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
    const message = failureMessage(cause, "Merge failed");
    await updateChangeMetaEntry(db, change.id, "merge", operation.id, {
      state: "ambiguous",
      error: message,
      completedAt: null,
    });
  }
}
