import {
  and,
  asc,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  notExists,
  notInArray,
} from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { accountAccess, agentTurn, change, operation, projectMembership } from "#db/schema";
import { reportFailure } from "../server/failure-log";

const ACCESS_REVOCATION_KIND = "access.revocation";
const accessRevocationKey = (userID: string) => `${ACCESS_REVOCATION_KIND}:${userID}`;

type Database = ReturnType<typeof createDatabase>;
type TransactionDB = ReturnType<typeof drizzleTransaction>;
type Revocation = { userID: string; version: string; disabled: boolean };

function loadPendingRevocations(db: TransactionDB, attempted: string[]) {
  return db
    .select({
      userID: operation.scopeId,
      // Keep the native bigint exact across the external acknowledgement boundary.
      version: expression<string>`${operation.payload}->>'version'`,
      disabled: expression<boolean>`${accountAccess.disabledAt} IS NOT NULL OR ${accountAccess.directoryDisabledAt} IS NOT NULL`,
    })
    .from(operation)
    .innerJoin(
      accountAccess,
      eq(expression<string>`${accountAccess.userId}::text`, operation.scopeId),
    )
    .where(
      and(
        eq(operation.kind, ACCESS_REVOCATION_KIND),
        eq(operation.scopeType, "user"),
        eq(operation.state, "pending"),
        expression`CASE WHEN ${operation.kind} = ${ACCESS_REVOCATION_KIND} THEN (${operation.payload}->>'processedVersion')::bigint < (${operation.payload}->>'version')::bigint ELSE false END`,
        attempted.length ? notInArray(operation.scopeId, attempted) : undefined,
      ),
    )
    .orderBy(asc(operation.updatedAt), asc(operation.scopeId))
    .limit(64);
}

async function processRevocationRow(
  db: TransactionDB,
  row: Revocation,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  await revoke(row.userID, row.disabled);
  // Recheck the version after external work. A newer revocation stays pending.
  const version = expression`${row.version}::bigint`;
  await db
    .update(operation)
    .set({
      state: "processed",
      payload: expression`jsonb_set(${operation.payload}, '{processedVersion}', to_jsonb(${version}))`,
      completedAt: expression`now()`,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        eq(operation.kind, ACCESS_REVOCATION_KIND),
        eq(operation.idempotencyKey, accessRevocationKey(row.userID)),
        expression`(${operation.payload}->>'version')::bigint = ${version}`,
        expression`(${operation.payload}->>'processedVersion')::bigint < ${version}`,
      ),
    );
}

// SQL commits intent and NOTIFY together. Startup/fallback reads repair a lost notification.
export function createAccessRevocation(
  database: Database,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  let running: Promise<void> | undefined;
  let wakeAgain = false;
  let closed = false;
  let listener: Awaited<ReturnType<Database["client"]["listen"]>> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  async function drainBatch(attempted: string[], failures: unknown[]) {
    const db = drizzleTransaction(database.client);
    const rows: Revocation[] = await loadPendingRevocations(db, attempted);
    for (const row of rows) {
      if (closed) return false;
      attempted.push(row.userID);
      try {
        await processRevocationRow(db, row, revoke);
      } catch (cause) {
        failures.push(cause);
      }
    }
    return rows.length === 64;
  }
  async function drain() {
    if (closed) return;
    if (running) {
      wakeAgain = true;
      return running;
    }
    running = (async () => {
      const failures: unknown[] = [];
      const attempted: string[] = [];
      do {
        wakeAgain = false;
        if (await drainBatch(attempted, failures)) wakeAgain = true;
      } while (wakeAgain && !closed);
      if (failures.length) throw failures[0];
    })().finally(() => {
      running = undefined;
    });
    return running;
  }
  function wake() {
    void drain().catch(reportFailure("Access revocation remains pending"));
  }
  return {
    drain,
    async start() {
      listener = await database.client.listen("kabiro_access_revoked", wake);
      timer = setInterval(wake, 30_000);
      timer.unref();
      await drain().catch(reportFailure("Access revocation remains pending"));
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await listener?.unlisten();
      await running?.catch(() => {});
    },
  };
}

export function createAccountRevocation(options: {
  database: ReturnType<typeof createDatabase>;
  sweepRuntime: () => Promise<void>;
  reconcileEditor: (userID: string) => Promise<void>;
  reconcileSources: (userID: string) => Promise<void>;
  revokeRealtime?: (userID: string) => void | Promise<void>;
  stopRuntime: (attemptID: string) => Promise<unknown>;
  stopAgent: (changeID: string) => Promise<unknown>;
  reconcileForge: (userID: string) => Promise<unknown>;
}) {
  return async (userID: string, disabled: boolean) => {
    await options.sweepRuntime();
    // Forge reconciliation may remain pending and be retried. Only lost
    // authority invalidates newly opened editing access on those retries.
    await options.reconcileEditor(userID);
    await options.reconcileSources(userID);
    await options.revokeRealtime?.(userID);
    const db = drizzleTransaction(options.database.client);
    const administratorAccess = db
      .select({ userID: accountAccess.userId })
      .from(accountAccess)
      .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)));
    const humanWork = await db
      .select({ attemptID: change.runtimeAttemptId })
      .from(change)
      .where(
        and(
          eq(change.writerUserId, userID),
          isNotNull(change.runtimeAttemptId),
          disabled
            ? undefined
            : and(
                notExists(administratorAccess),
                notExists(
                  db
                    .select({ userID: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, change.projectId),
                        eq(projectMembership.userId, userID),
                        eq(projectMembership.role, "developer"),
                      ),
                    ),
                ),
              ),
        ),
      );
    for (const work of humanWork) if (work.attemptID) await options.stopRuntime(work.attemptID);
    const changes = await db
      .selectDistinct({ id: change.id })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.createdBy, userID),
          inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
          disabled
            ? undefined
            : and(
                notExists(administratorAccess),
                notExists(
                  db
                    .select({ userID: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, change.projectId),
                        eq(projectMembership.userId, userID),
                      ),
                    ),
                ),
              ),
        ),
      );
    for (const change of changes) await options.stopAgent(change.id);
    await options.reconcileForge(userID);
  };
}
