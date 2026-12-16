import { and, eq, inArray, isNull, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { changeInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { change as changeTable, project } from "#db/schema";
import {
  type createForgejoClient,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
} from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeAttemptView } from "../runtime/types";
import { createChangeCancellation } from "./cancellation";
import { commissionChangeIn } from "./commission";
import type { ImplementationAdmission } from "./requirement-approval";
import { getChangeView, listChangeViews } from "./views";

type Database = ReturnType<typeof createDatabase>;
type RuntimeController = {
  stop(attemptID: string): Promise<RuntimeAttemptView | null>;
};

const DEFAULT_BRANCH_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export function createChangeController(
  database: Database,
  runtime: RuntimeController,
  onReady: ((changeID: string) => Promise<void>) | undefined,
  protectNewBranch: ((changeID: string) => Promise<void>) | undefined,
  forge: ReturnType<typeof createForgejoClient>,
  options?: {
    retryDelaysMS?: readonly number[];
  },
) {
  const { KABIRO_FORGEJO_API_URL, KABIRO_FORGEJO_PUBLIC_URL, KABIRO_FORGEJO_OWNER } = process.env;
  if (!KABIRO_FORGEJO_API_URL || !KABIRO_FORGEJO_OWNER) {
    throw new Error("Forgejo configuration is required");
  }
  const forgeOrigins = new Set([
    new URL(KABIRO_FORGEJO_API_URL).origin,
    ...(KABIRO_FORGEJO_PUBLIC_URL ? [new URL(KABIRO_FORGEJO_PUBLIC_URL).origin] : []),
  ]);
  const retryDelaysMS = options?.retryDelaysMS ?? DEFAULT_BRANCH_RETRY_DELAYS_MS;
  const running = new Set<string>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryAttempts = new Map<string, number>();
  let closed = false;
  const cancellation = createChangeCancellation(database, runtime);

  function clearBranchRetry(changeID: string, resetAttempts = true) {
    const existing = retryTimers.get(changeID);
    if (existing !== undefined) {
      clearTimeout(existing);
      retryTimers.delete(changeID);
    }
    if (resetAttempts) retryAttempts.delete(changeID);
  }

  function scheduleBranchRetry(changeID: string) {
    if (closed || retryTimers.has(changeID)) return;
    const attempt = retryAttempts.get(changeID) ?? 0;
    const delayMS = retryDelaysMS[attempt];
    if (delayMS === undefined) {
      retryAttempts.delete(changeID);
      return;
    }
    retryAttempts.set(changeID, attempt + 1);
    const timer = setTimeout(() => {
      retryTimers.delete(changeID);
      if (closed) return;
      void ensureChangeBranch(changeID)
        .then((activated) => (activated && !closed ? onReady?.(changeID) : undefined))
        .catch(reportFailure("Change branch retry"));
    }, delayMS);
    timer.unref?.();
    retryTimers.set(changeID, timer);
  }

  async function observeExistingBranch(
    repository: ReturnType<typeof forgeRepositoryFromURL>,
    branchName: string,
    baseSha: string,
  ): Promise<boolean> {
    let existing: Awaited<ReturnType<typeof forge.getBranch>>;
    try {
      existing = await forge.getBranch(repository, branchName);
    } catch (cause) {
      if (cause instanceof ForgeConflictError) throw cause;
      throw new ForgeAmbiguousWriteError("Change branch observation is not confirmed");
    }
    if (!existing) return false;
    if (existing.headSha !== baseSha) {
      throw new ForgeConflictError(
        `Branch ${branchName} exists at ${existing.headSha}, expected ${baseSha}`,
      );
    }
    return true;
  }

  async function ensureProtectedBranch(
    changeID: string,
    repositoryURL: string,
    branchName: string,
    baseSha: string,
    defaultBranch?: { name: string; headSha: string },
  ) {
    const repository = forgeRepositoryFromURL(repositoryURL);
    if (!defaultBranch && (await observeExistingBranch(repository, branchName, baseSha))) return;
    // Forgejo accepts protection for a branch that does not exist yet.
    // Never create a temporarily writable Change branch.
    try {
      await protectNewBranch?.(changeID);
    } catch {
      throw new ForgeAmbiguousWriteError("Change branch protection is not confirmed");
    }
    if (defaultBranch) {
      if (defaultBranch.headSha !== baseSha && !(await forge.getBranch(repository, branchName))) {
        throw new ForgeConflictError("Project default branch moved before Change branch creation");
      }
    } else {
      const currentDefault = await forge.getDefaultBranch(repository);
      if (currentDefault.headSha !== baseSha) {
        throw new ForgeConflictError("Project default branch moved before Change branch creation");
      }
    }
    await forge.ensureBranch(repository, branchName, baseSha);
  }

  async function notifyChange(changeID: string, row: { projectId: string; ticketId: string }) {
    await notifyInvalidation(
      database.db,
      changeInvalidationEvents({
        projectId: row.projectId,
        changeId: changeID,
        ticketId: row.ticketId,
      }),
    );
  }

  async function ensureChangeBranch(
    changeID: string,
    defaultBranch?: { name: string; headSha: string },
  ): Promise<boolean> {
    if (closed || running.has(changeID)) return false;
    clearBranchRetry(changeID, false);
    running.add(changeID);
    try {
      const [row] = await database.db
        .select({
          state: changeTable.state,
          branchName: changeTable.branchName,
          baseSha: changeTable.baseSha,
          runtimeAttemptID: changeTable.runtimeAttemptId,
          repositoryURL: project.repositoryUrl,
        })
        .from(changeTable)
        .innerJoin(project, eq(project.id, changeTable.projectId))
        .where(eq(changeTable.id, changeID));
      if (row?.state !== "starting" || row.runtimeAttemptID) {
        clearBranchRetry(changeID, true);
        return false;
      }
      await ensureProtectedBranch(
        changeID,
        row.repositoryURL,
        row.branchName,
        row.baseSha,
        defaultBranch,
      );
      const [activated] = await database.db
        .update(changeTable)
        .set({ state: "active", version: query`${changeTable.version} + 1` })
        .where(
          and(
            eq(changeTable.id, changeID),
            eq(changeTable.state, "starting"),
            isNull(changeTable.runtimeAttemptId),
          ),
        )
        .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
      clearBranchRetry(changeID, true);
      if (activated) await notifyChange(changeID, activated);
      return Boolean(activated);
    } catch (cause) {
      if (cause instanceof ForgeAmbiguousWriteError) {
        scheduleBranchRetry(changeID);
        return false;
      }
      clearBranchRetry(changeID, true);
      const message = cause instanceof Error ? cause.message : "branch creation failed";
      const [failed] = await database.db
        .update(changeTable)
        .set({
          state: "failed",
          failure: message,
          version: query`${changeTable.version} + 1`,
        })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "starting")))
        .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
      if (failed) await notifyChange(changeID, failed);
      return false;
    } finally {
      running.delete(changeID);
    }
  }

  return {
    async recover() {
      const changes = await database.db
        .select({
          id: changeTable.id,
          state: changeTable.state,
          runtimeAttemptID: changeTable.runtimeAttemptId,
        })
        .from(changeTable)
        .where(inArray(changeTable.state, ["starting", "cancelling"]));
      for (const change of changes) {
        // Runtime recovery observes the recorded attempt itself. Reopening a
        // Change cannot commission a replacement generation after Stop/failure.
        if (change.state === "starting" && !change.runtimeAttemptID) {
          clearBranchRetry(change.id, true);
          void ensureChangeBranch(change.id)
            .then((activated) => (activated && !closed ? onReady?.(change.id) : undefined))
            .catch(reportFailure("Change branch recovery"));
        }
        if (change.state === "cancelling") {
          clearBranchRetry(change.id, true);
          cancellation.recoverCancellation(change.id, change.runtimeAttemptID);
        }
      }
    },
    async start(ticketID: string, userID: string, implementation: ImplementationAdmission) {
      const { changeID, defaultBranch } = await commissionChangeIn(
        database,
        ticketID,
        userID,
        implementation,
        {
          forge,
          forgeOrigins,
          forgeOwner: KABIRO_FORGEJO_OWNER,
        },
      );
      await ensureChangeBranch(changeID, defaultBranch);
      const change = await this.get(changeID);
      if (change?.state === "active") await onReady?.(changeID);
      return change;
    },
    async cancel(changeID: string) {
      clearBranchRetry(changeID, true);
      await cancellation.cancel(changeID);
      return this.get(changeID);
    },
    async get(changeID: string) {
      return getChangeView(database, changeID);
    },
    async list(projectID: string | undefined, userID: string) {
      return listChangeViews(database, projectID, userID);
    },
    close() {
      closed = true;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryAttempts.clear();
    },
  };
}
