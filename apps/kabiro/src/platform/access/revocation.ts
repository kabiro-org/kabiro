import { and, asc, eq, exists, inArray, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  agentTurn,
  authUser,
  change,
  developmentWorkspace,
  installationSetting,
  projectMembership,
  runtimeAttempt,
} from "#db/schema";
import { runBounded } from "../../shared/run-bounded";
import { reportFailure } from "../server/failure-log";

type Database = ReturnType<typeof createDatabase>;

type AccountRevokeContext = {
  periodic?: boolean;
  skipRuntimeSweep?: boolean;
};

type AccountRevoker = ((
  userID: string,
  disabled: boolean,
  context?: AccountRevokeContext,
) => Promise<void>) & {
  sweepRuntime?: () => Promise<unknown>;
  reconcileForge?: (userID: string) => Promise<unknown>;
};

const timestampKey = (value: Date | string | null | undefined) =>
  value instanceof Date ? String(value.getTime()) : String(value ?? "");

const disabledStamp = (
  disabledAt: Date | string | null | undefined,
  directoryDisabledAt: Date | string | null | undefined,
) => `${timestampKey(disabledAt)}:${timestampKey(directoryDisabledAt)}`;

// Direct post-commit revocation (`drainUser`) plus idempotent periodic disabled-account reconciliation (`drain`).
export function createAccessRevocation(database: Database, revoke: AccountRevoker) {
  let running: Promise<boolean> | undefined;
  let closed = false;
  const drainedDisabled = new Map<string, string>();
  let reconciledForgeStamp: string | undefined;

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
    const disabled = Boolean(row.disabledAt || row.directoryDisabledAt);
    await revoke(userID, disabled);
    if (disabled) {
      drainedDisabled.set(userID, disabledStamp(row.disabledAt, row.directoryDisabledAt));
    } else {
      drainedDisabled.delete(userID);
    }
    return true;
  }

  async function readForgeReadyStamp(): Promise<string | undefined> {
    if (!revoke.reconcileForge) return undefined;
    const [forgeReady] = await database.db
      .select({ updatedAt: installationSetting.updatedAt })
      .from(installationSetting)
      .where(
        and(
          eq(installationSetting.key, "forge_connection"),
          eq(installationSetting.state, "ready"),
        ),
      );
    return forgeReady ? timestampKey(forgeReady.updatedAt) : undefined;
  }

  async function reconcileActiveForgeAccounts(forgeStamp: string): Promise<{
    performed: boolean;
    firstFailure?: unknown;
    hasFailure: boolean;
  }> {
    const reconcileForge = revoke.reconcileForge;
    if (!reconcileForge) return { performed: false, hasFailure: false };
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
    let performed = false;
    let firstFailure: unknown;
    let hasFailure = false;
    await runBounded(activeForgeUsers, 4, async (row) => {
      if (closed) return;
      performed = true;
      try {
        await reconcileForge(row.userId);
      } catch (cause) {
        if (!hasFailure) {
          firstFailure = cause;
          hasFailure = true;
        }
      }
    });
    if (!hasFailure && !closed) reconciledForgeStamp = forgeStamp;
    return { performed, firstFailure, hasFailure };
  }

  async function reconcileDisabledAccounts(
    pending: readonly {
      userId: string;
      disabledAt: Date | null;
      directoryDisabledAt: Date | null;
    }[],
  ): Promise<{ performed: boolean; firstFailure?: unknown; hasFailure: boolean }> {
    if (pending.length === 0) return { performed: false, hasFailure: false };
    await revoke.sweepRuntime?.();
    let performed = false;
    let firstFailure: unknown;
    let hasFailure = false;
    await runBounded(pending, 4, async (row) => {
      if (closed) return;
      performed = true;
      try {
        await revoke(row.userId, true, { periodic: true, skipRuntimeSweep: true });
        drainedDisabled.set(row.userId, disabledStamp(row.disabledAt, row.directoryDisabledAt));
      } catch (cause) {
        if (!hasFailure) {
          firstFailure = cause;
          hasFailure = true;
        }
      }
    });
    return { performed, firstFailure, hasFailure };
  }

  function drain(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (running) return running;
    running = (async () => {
      try {
        const rows = await database.db
          .select({
            userId: authUser.id,
            disabledAt: authUser.disabledAt,
            directoryDisabledAt: authUser.directoryDisabledAt,
          })
          .from(authUser)
          .where(or(isNotNull(authUser.disabledAt), isNotNull(authUser.directoryDisabledAt)))
          .orderBy(asc(authUser.id));
        const activeDisabledIDs = new Set(rows.map((row) => row.userId));
        for (const userID of drainedDisabled.keys()) {
          if (!activeDisabledIDs.has(userID)) drainedDisabled.delete(userID);
        }
        const pending = rows.filter(
          (row) =>
            drainedDisabled.get(row.userId) !==
            disabledStamp(row.disabledAt, row.directoryDisabledAt),
        );
        const forgeStamp = await readForgeReadyStamp();
        const needForgeReconcile = Boolean(forgeStamp) && forgeStamp !== reconciledForgeStamp;
        if (pending.length === 0 && !needForgeReconcile) return false;

        const disabledResult = await reconcileDisabledAccounts(pending);
        const forgeResult =
          needForgeReconcile && forgeStamp
            ? await reconcileActiveForgeAccounts(forgeStamp)
            : { performed: false, hasFailure: false };
        if (disabledResult.hasFailure) throw disabledResult.firstFailure;
        if (forgeResult.hasFailure) throw forgeResult.firstFailure;
        return disabledResult.performed || forgeResult.performed;
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  const reportPending = reportFailure("Access revocation remains pending");
  return {
    drain,
    drainUser,
    wake: () => void drain().catch(reportPending),
    async start() {
      await drain().catch(reportPending);
    },
    async close() {
      closed = true;
      await running?.catch(() => {});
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
  const revoke: AccountRevoker = async (userID, disabled, context) => {
    if (!context?.skipRuntimeSweep) await options.sweepRuntime();
    await options.reconcileEditor(userID);
    await options.reconcileSources(userID);
    if (disabled || !context?.periodic) await options.revokeRealtime?.(userID);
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
  revoke.sweepRuntime = options.sweepRuntime;
  revoke.reconcileForge = options.reconcileForge;
  return revoke;
}
