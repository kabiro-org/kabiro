import { and, DrizzleQueryError, eq, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { changeInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { change as changeTable } from "#db/schema";
import {
  type createForgejoClient,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
} from "#forge/forge";

type Database = ReturnType<typeof createDatabase>;

function executingBranchCreate(changeID: string, operationID: string) {
  return and(
    eq(changeTable.id, changeID),
    query`${changeTable.meta}->'branchCreate'->>'id' = ${operationID}::text`,
    query`${changeTable.meta}->'branchCreate'->>'state' = 'executing'`,
  );
}

export function createBranchReconciler(options: {
  database: Database;
  forge: ReturnType<typeof createForgejoClient>;
  onReady?: ((changeID: string) => Promise<void>) | undefined;
  protectNewBranch?: ((changeID: string) => Promise<void>) | undefined;
}) {
  const { database, forge, onReady, protectNewBranch } = options;
  const running = new Set<string>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const repositoryQueues = new Map<string, Promise<void>>();

  async function serializeForRepository<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = repositoryQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => next);
    repositoryQueues.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (repositoryQueues.get(key) === tail) repositoryQueues.delete(key);
    }
  }

  function retry(changeID: string, delay: number) {
    clearTimeout(retries.get(changeID));
    const timer = setTimeout(() => {
      retries.delete(changeID);
      void reconcile(changeID);
    }, delay);
    timer.unref();
    retries.set(changeID, timer);
  }

  async function markAmbiguous(
    operationID: string,
    changeID: string,
    error: string,
    delaySeconds: number,
  ) {
    const reconcileAfter =
      delaySeconds > 0
        ? query`(now() + (${delaySeconds} * interval '1 second'))::text`
        : query`now()::text`;
    const [updated] = await database.db
      .update(changeTable)
      .set({
        meta: query`jsonb_set(
          ${changeTable.meta},
          '{branchCreate}',
          (${changeTable.meta}->'branchCreate') || ${JSON.stringify({
            state: "ambiguous",
            leaseOwner: null,
            leaseExpiresAt: null,
            error,
          })}::jsonb || jsonb_build_object(
            'reconcileAfter', ${reconcileAfter},
            'updatedAt', now()::text
          )
        )`,
      })
      .where(executingBranchCreate(changeID, operationID))
      .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
    if (updated) {
      await notifyInvalidation(
        database.db,
        changeInvalidationEvents({
          projectId: updated.projectId,
          changeId: changeID,
          ticketId: updated.ticketId,
        }),
      );
    }
    retry(changeID, Math.max(delaySeconds, 1) * 1_000);
  }

  type ClaimedBranchOperation = {
    operationID: string;
    owner: string;
    repository: string;
    branch: string;
    startSHA: string;
    attempts: number;
    userID: string;
  };

  async function claimBranchOperation(
    changeID: string,
  ): Promise<ClaimedBranchOperation | undefined> {
    const claimed = await database.db
      .update(changeTable)
      .set({
        meta: query`jsonb_set(
          ${changeTable.meta},
          '{branchCreate}',
          (${changeTable.meta}->'branchCreate') || jsonb_build_object(
            'state', 'executing',
            'attemptCount', COALESCE((${changeTable.meta}->'branchCreate'->>'attemptCount')::integer, 0) + 1,
            'leaseGeneration', COALESCE((${changeTable.meta}->'branchCreate'->>'leaseGeneration')::bigint, 0) + 1,
            'leaseOwner', 'kabiro-server',
            'leaseExpiresAt', (now() + interval '30 seconds')::text,
            'updatedAt', now()::text
          )
        )`,
      })
      .where(
        and(
          eq(changeTable.id, changeID),
          eq(changeTable.state, "branch-pending"),
          query`(${changeTable.meta}->'branchCreate'->>'state') IN ('pending', 'ambiguous')`,
          query`COALESCE((${changeTable.meta}->'branchCreate'->>'reconcileAfter')::timestamptz, ${changeTable.createdAt}) <= now()`,
          query`((${changeTable.meta}->'branchCreate'->>'leaseExpiresAt') IS NULL OR (${changeTable.meta}->'branchCreate'->>'leaseExpiresAt')::timestamptz < now())`,
        ),
      )
      .returning({
        operationID: query<string>`${changeTable.meta}->'branchCreate'->>'id'`,
        owner: query<string>`${changeTable.meta}->'branchCreate'->>'repositoryOwner'`,
        repository: query<string>`${changeTable.meta}->'branchCreate'->>'repositoryName'`,
        branch: query<string>`COALESCE(${changeTable.meta}->'branchCreate'->>'branchName', ${changeTable.branchName})`,
        startSHA: query<string>`COALESCE(${changeTable.meta}->'branchCreate'->>'startSha', ${changeTable.meta}->'branchCreate'->>'baseSha', ${changeTable.baseSha})`,
        attempts: query<number>`(${changeTable.meta}->'branchCreate'->>'attemptCount')::integer`,
        userID: changeTable.createdBy,
      });
    return claimed[0];
  }

  async function ensureProtectedBranch(
    changeID: string,
    repository: { owner: string; name: string },
    operation: ClaimedBranchOperation,
  ) {
    // Forgejo accepts protection for a branch that does not exist yet.
    // Never create a temporarily writable Change branch.
    try {
      await protectNewBranch?.(changeID);
    } catch {
      throw new ForgeAmbiguousWriteError("Change branch protection is not confirmed");
    }
    const existingBranch = await forge.getBranch(repository, operation.branch);
    if (!existingBranch) {
      const currentDefault = await forge.getDefaultBranch(repository);
      if (currentDefault.headSha !== operation.startSHA) {
        throw new ForgeConflictError("Project default branch moved before Change branch creation");
      }
    }
    return forge.ensureBranch(repository, operation.branch, operation.startSHA);
  }

  async function recordBranchFailure(
    operation: ClaimedBranchOperation,
    changeID: string,
    cause: unknown,
  ) {
    if (cause instanceof ForgeAmbiguousWriteError && operation.attempts < 12) {
      await markAmbiguous(
        operation.operationID,
        changeID,
        cause.message,
        Math.min(2 ** operation.attempts, 30),
      );
      return;
    }
    const message = cause instanceof Error ? cause.message : "branch creation failed";
    await database.client.begin(async (tx) => {
      const db = drizzleTransaction(tx);
      const [locked] = await db
        .select({ projectId: changeTable.projectId, ticketId: changeTable.ticketId })
        .from(changeTable)
        .where(eq(changeTable.id, changeID))
        .for("update");
      await db
        .update(changeTable)
        .set({
          meta: query`jsonb_set(
            ${changeTable.meta},
            '{branchCreate}',
            (${changeTable.meta}->'branchCreate') || ${JSON.stringify({
              state: "failed",
              leaseOwner: null,
              leaseExpiresAt: null,
              error: message,
            })}::jsonb || jsonb_build_object(
              'completedAt', now()::text,
              'updatedAt', now()::text
            )
          )`,
        })
        .where(executingBranchCreate(changeID, operation.operationID));
      await db
        .update(changeTable)
        .set({
          state: "failed",
          failure: message,
          version: query`${changeTable.version} + 1`,
        })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "branch-pending")));
      if (locked) {
        await notifyInvalidation(
          tx,
          changeInvalidationEvents({
            projectId: locked.projectId,
            changeId: changeID,
            ticketId: locked.ticketId,
          }),
        );
      }
    });
  }

  async function persistBranchSuccess(
    operation: ClaimedBranchOperation,
    changeID: string,
    headSha: string,
  ): Promise<boolean> {
    try {
      await database.client.begin(async (tx) => {
        const db = drizzleTransaction(tx);
        const [locked] = await db
          .select({ projectId: changeTable.projectId, ticketId: changeTable.ticketId })
          .from(changeTable)
          .where(eq(changeTable.id, changeID))
          .for("update");
        await db
          .update(changeTable)
          .set({
            meta: query`jsonb_set(
              ${changeTable.meta},
              '{branchCreate}',
              (${changeTable.meta}->'branchCreate') || ${JSON.stringify({
                state: "succeeded",
                observedHeadSha: headSha,
                leaseOwner: null,
                leaseExpiresAt: null,
                error: null,
              })}::jsonb || jsonb_build_object(
                'completedAt', now()::text,
                'updatedAt', now()::text
              )
            )`,
          })
          .where(executingBranchCreate(changeID, operation.operationID));
        await db
          .update(changeTable)
          .set({ state: "active", version: query`${changeTable.version} + 1` })
          .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "branch-pending")));
        if (locked) {
          await notifyInvalidation(
            tx,
            changeInvalidationEvents({
              projectId: locked.projectId,
              changeId: changeID,
              ticketId: locked.ticketId,
            }),
          );
        }
      });
      return true;
    } catch (cause) {
      const failure = cause instanceof DrizzleQueryError ? cause.cause : cause;
      await markAmbiguous(
        operation.operationID,
        changeID,
        failure instanceof Error ? failure.message : "branch result persistence failed",
        0,
      );
      return false;
    }
  }

  async function executeClaimedOperation(changeID: string, operation: ClaimedBranchOperation) {
    const repository = { owner: operation.owner, name: operation.repository };
    return serializeForRepository(`${operation.owner}/${operation.repository}`, async () => {
      let branch: Awaited<ReturnType<typeof forge.ensureBranch>>;
      try {
        branch = await ensureProtectedBranch(changeID, repository, operation);
      } catch (cause) {
        await recordBranchFailure(operation, changeID, cause);
        return false;
      }
      return persistBranchSuccess(operation, changeID, branch.headSha);
    });
  }

  async function reconcile(changeID: string) {
    if (running.has(changeID)) return;
    // Explicit recovery supersedes a previously scheduled retry. A successful
    // reconciliation must not leave that callback using an obsolete lifetime.
    clearTimeout(retries.get(changeID));
    retries.delete(changeID);
    running.add(changeID);
    try {
      const operation = await claimBranchOperation(changeID);
      if (!operation) return;
      const ready = await executeClaimedOperation(changeID, operation);
      if (ready) await onReady?.(changeID);
    } finally {
      running.delete(changeID);
    }
  }

  async function recoverPendingBranches() {
    await database.db
      .update(changeTable)
      .set({
        meta: query`jsonb_set(
          ${changeTable.meta},
          '{branchCreate}',
          (${changeTable.meta}->'branchCreate') || ${JSON.stringify({
            state: "ambiguous",
            leaseOwner: null,
            leaseExpiresAt: null,
          })}::jsonb || jsonb_build_object(
            'reconcileAfter', now()::text,
            'updatedAt', now()::text
          )
        )`,
      })
      .where(query`(${changeTable.meta}->'branchCreate'->>'state') IN ('executing', 'ambiguous')`);
  }

  return { reconcile, recoverPendingBranches };
}
