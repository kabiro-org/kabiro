import { and, asc, eq, inArray, isNotNull, notInArray, or } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  accountAccess,
  agentTurn,
  change,
  developmentWorkspace,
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

  async function drainUser(userID: string): Promise<boolean> {
    if (closed) return false;
    const [row] = await database.db
      .select({
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userID))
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

  function drain(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (running) return running;
    running = (async () => {
      try {
        const rows = await database.db
          .select({
            userId: accountAccess.userId,
            disabledAt: accountAccess.disabledAt,
            directoryDisabledAt: accountAccess.directoryDisabledAt,
          })
          .from(accountAccess)
          .where(
            or(isNotNull(accountAccess.disabledAt), isNotNull(accountAccess.directoryDisabledAt)),
          )
          .orderBy(asc(accountAccess.userId));
        const activeDisabledIDs = new Set(rows.map((row) => row.userId));
        for (const userID of drainedDisabled.keys()) {
          if (!activeDisabledIDs.has(userID)) drainedDisabled.delete(userID);
        }
        const pending = rows.filter(
          (row) =>
            drainedDisabled.get(row.userId) !==
            disabledStamp(row.disabledAt, row.directoryDisabledAt),
        );
        if (pending.length === 0) return false;
        await revoke.sweepRuntime?.();
        let firstFailure: unknown;
        let hasFailure = false;
        let performed = false;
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
        if (hasFailure) throw firstFailure;
        return performed;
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
          .select({ userID: accountAccess.userId })
          .from(accountAccess)
          .where(
            and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)),
          );
    if (disabled || !admin)
      await stopRevokedUserWork(db, userID, disabled, options.stopRuntime, options.stopAgent);
    await options.reconcileForge(userID);
  };
  revoke.sweepRuntime = options.sweepRuntime;
  return revoke;
}
