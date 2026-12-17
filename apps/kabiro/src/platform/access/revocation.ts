import { and, asc, eq, exists, inArray, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  agentTurn,
  authUser,
  change,
  developmentWorkspace,
  projectMembership,
  runtimeAttempt,
} from "#db/schema";
import { runBounded } from "../../shared/run-bounded";

type Database = ReturnType<typeof createDatabase>;

type AccountRevoker = ((userID: string, disabled: boolean) => Promise<void>) & {
  reconcileForge?: (userID: string) => Promise<unknown>;
};

// Direct post-commit revocation (`drainUser`) plus on-demand Forge account sync when Forge connects.
export function createAccessRevocation(database: Database, revoke: AccountRevoker) {
  let closed = false;

  async function drainUser(userID: string): Promise<boolean> {
    if (closed) return false;
    const [row] = await database.db
      .select({
        disabledAt: authUser.disabledAt,
        directoryDisabledAt: authUser.directoryDisabledAt,
      })
      .from(authUser)
      .where(eq(authUser.id, userID))
      .limit(1);
    if (!row) return false;
    await revoke(userID, Boolean(row.disabledAt || row.directoryDisabledAt));
    return true;
  }

  async function reconcileForgeAccounts(): Promise<void> {
    const reconcileForge = revoke.reconcileForge;
    if (closed || !reconcileForge) return;
    const activeForgeUsers = await database.db
      .select({ userId: authUser.id })
      .from(authUser)
      .where(
        and(
          isNull(authUser.disabledAt),
          isNull(authUser.directoryDisabledAt),
          or(
            isNotNull(authUser.administratorSince),
            exists(
              database.db
                .select({ userId: projectMembership.userId })
                .from(projectMembership)
                .where(
                  and(
                    eq(projectMembership.userId, authUser.id),
                    eq(projectMembership.role, "developer"),
                  ),
                ),
            ),
          ),
        ),
      )
      .orderBy(asc(authUser.id));
    await runBounded(activeForgeUsers, 4, async (row) => {
      if (!closed) await reconcileForge(row.userId);
    });
  }

  return {
    drainUser,
    reconcileForgeAccounts,
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
}

async function stopRevokedUserWork(
  db: Database["db"],
  userID: string,
  disabled: boolean,
  stopRuntime: (attemptID: string) => Promise<unknown>,
  stopAgent: (changeID: string) => Promise<unknown>,
) {
  const memberships = disabled
    ? []
    : await db
        .select({ projectId: projectMembership.projectId, role: projectMembership.role })
        .from(projectMembership)
        .where(eq(projectMembership.userId, userID));
  const memberProjects = new Set(memberships.map((m) => m.projectId));
  const devProjects = new Set(
    memberships.filter((m) => m.role === "developer").map((m) => m.projectId),
  );
  const [humanWork, personalWork, changes] = await Promise.all([
    db
      .select({ attemptID: change.runtimeAttemptId, projectId: change.projectId })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(and(eq(runtimeAttempt.createdBy, userID), isNotNull(change.runtimeAttemptId))),
    db
      .select({ attemptID: runtimeAttempt.id, projectId: developmentWorkspace.projectId })
      .from(runtimeAttempt)
      .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(
        and(
          eq(developmentWorkspace.kind, "personal"),
          eq(developmentWorkspace.ownerUserId, userID),
          notInArray(runtimeAttempt.state, ["stopped", "failed"]),
        ),
      ),
    db
      .selectDistinct({ id: change.id, projectId: change.projectId })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.createdBy, userID),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      ),
  ]);
  for (const work of [...humanWork, ...personalWork])
    if (work.attemptID && (disabled || !devProjects.has(work.projectId)))
      await stopRuntime(work.attemptID);
  for (const item of changes)
    if (disabled || !memberProjects.has(item.projectId)) await stopAgent(item.id);
}

export function createAccountRevocation(options: {
  database: Database;
  sweepRuntime: () => Promise<unknown>;
  reconcileEditor: (userID: string) => Promise<unknown>;
  reconcileSources: (userID: string) => Promise<unknown>;
  revokeRealtime?: (userID: string) => void | Promise<void>;
  stopRuntime: (attemptID: string) => Promise<unknown>;
  stopAgent: (changeID: string) => Promise<unknown>;
  reconcileForge: (userID: string) => Promise<unknown>;
}): AccountRevoker {
  const revoke: AccountRevoker = async (userID, disabled) => {
    await options.sweepRuntime();
    await options.reconcileEditor(userID);
    await options.reconcileSources(userID);
    await options.revokeRealtime?.(userID);
    const db = options.database.db;
    const [admin] = disabled
      ? []
      : await db
          .select({ userID: authUser.id })
          .from(authUser)
          .where(and(eq(authUser.id, userID), isNotNull(authUser.administratorSince)));
    if (disabled || !admin)
      await stopRevokedUserWork(db, userID, disabled, options.stopRuntime, options.stopAgent);
    await options.reconcileForge(userID);
  };
  revoke.reconcileForge = options.reconcileForge;
  return revoke;
}
