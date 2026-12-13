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

export function createChangeController(
  database: Database,
  runtime: RuntimeController,
  onReady: ((changeID: string) => Promise<void>) | undefined,
  protectNewBranch: ((changeID: string) => Promise<void>) | undefined,
  forge: ReturnType<typeof createForgejoClient>,
) {
  const { KABIRO_FORGEJO_API_URL, KABIRO_FORGEJO_PUBLIC_URL, KABIRO_FORGEJO_OWNER } = process.env;
  if (!KABIRO_FORGEJO_API_URL || !KABIRO_FORGEJO_OWNER) {
    throw new Error("Forgejo configuration is required");
  }
  const forgeOrigins = new Set([
    new URL(KABIRO_FORGEJO_API_URL).origin,
    ...(KABIRO_FORGEJO_PUBLIC_URL ? [new URL(KABIRO_FORGEJO_PUBLIC_URL).origin] : []),
  ]);
  const running = new Set<string>();
  const cancellation = createChangeCancellation(database, runtime);

  async function ensureProtectedBranch(
    changeID: string,
    repositoryURL: string,
    branchName: string,
    baseSha: string,
  ) {
    const repository = forgeRepositoryFromURL(repositoryURL);
    // Forgejo accepts protection for a branch that does not exist yet.
    // Never create a temporarily writable Change branch.
    try {
      await protectNewBranch?.(changeID);
    } catch {
      throw new ForgeAmbiguousWriteError("Change branch protection is not confirmed");
    }
    const existingBranch = await forge.getBranch(repository, branchName);
    if (!existingBranch) {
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

  async function ensureChangeBranch(changeID: string): Promise<boolean> {
    if (running.has(changeID)) return false;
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
      if (row?.state !== "starting" || row.runtimeAttemptID) return false;
      await ensureProtectedBranch(changeID, row.repositoryURL, row.branchName, row.baseSha);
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
      if (activated) await notifyChange(changeID, activated);
      return Boolean(activated);
    } catch (cause) {
      if (cause instanceof ForgeAmbiguousWriteError) return false;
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
          void ensureChangeBranch(change.id)
            .then((activated) => (activated ? onReady?.(change.id) : undefined))
            .catch(reportFailure("Change branch recovery"));
        }
        if (change.state === "cancelling") {
          if (change.runtimeAttemptID) {
            void runtime
              .stop(change.runtimeAttemptID)
              .catch(reportFailure("Cancelled change runtime stop"));
          }
          cancellation.observeCancellation(change.id);
        }
      }
    },
    async start(ticketID: string, userID: string, implementation: ImplementationAdmission) {
      const changeID = await commissionChangeIn(database, ticketID, userID, implementation, {
        forge,
        forgeOrigins,
        forgeOwner: KABIRO_FORGEJO_OWNER,
      });
      await ensureChangeBranch(changeID);
      const change = await this.get(changeID);
      if (change?.state === "active") await onReady?.(changeID);
      return change;
    },
    async cancel(changeID: string) {
      await cancellation.cancel(changeID);
      return this.get(changeID);
    },
    async get(changeID: string) {
      return getChangeView(database, changeID);
    },
    async list(projectID: string | undefined, userID: string) {
      return listChangeViews(database, projectID, userID);
    },
  };
}
