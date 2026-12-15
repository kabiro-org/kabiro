import { and, eq, sql as expression, inArray, isNull, lte, or } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { agentTurnInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { agentTurn, installationSetting } from "#db/schema";
import { createKeyedQueue } from "../../shared/singleflight";
import { createUsageJournal } from "../usage/api";

export {
  assertInstallationAdmittingIn,
  assertUntrashedChangeTicketIn,
  assertUntrashedTicketIn,
} from "../access/authority";

const INSTALLATION_MAINTENANCE_KEY = "maintenance";

const runtimeQueue = createKeyedQueue();

export function withRuntimeSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return runtimeQueue.run(key, fn);
}

export async function withTryRuntimeSingleflight<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const release = runtimeQueue.tryAcquire(key);
  if (!release) return { acquired: false };
  try {
    return { acquired: true, value: await fn() };
  } finally {
    release();
  }
}

type Database = ReturnType<typeof createDatabase>;

export async function quarantineExpiredProjectTurn(
  database: Database,
  id: string,
): Promise<boolean> {
  // The provider has no recoverable operation identity. Lease loss settles
  // the turn as failed so the user can retry explicitly without auto-replay.
  const rows = await database.db
    .update(agentTurn)
    .set({
      state: "failed",
      outcomeSummary:
        "The response was interrupted before completing. Your input is saved; send a new message to try again.",
      ownerToken: null,
      ownerExpiresAt: null,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        isNull(agentTurn.changeId),
        eq(agentTurn.id, id),
        inArray(agentTurn.state, ["dispatching", "running"]),
        or(
          isNull(agentTurn.ownerToken),
          lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        ),
      ),
    )
    .returning();
  if (rows[0]) await notifyInvalidation(database.db, agentTurnInvalidationEvents(rows[0]));
  return rows.length === 1;
}

type MaintenanceCache = {
  isListening: () => boolean;
  epoch: number;
  cachedEpoch: number;
  value: boolean;
  inFlight?: { epoch: number; promise: Promise<boolean> } | undefined;
};

const maintenanceCaches = new WeakMap<Database, MaintenanceCache>();

function invalidateMaintenanceCache(database: Database): void {
  const entry = maintenanceCaches.get(database);
  if (entry) entry.epoch++;
}

export function wireMaintenanceInvalidation(
  database: Database,
  hub: {
    isListening(): boolean;
    onSettingChange(key: string, listener: () => void): () => void;
    onListenReconnect(listener: () => void): () => void;
  },
): () => void {
  const entry: MaintenanceCache = {
    isListening: () => hub.isListening(),
    epoch: 0,
    cachedEpoch: -1,
    value: false,
  };
  maintenanceCaches.set(database, entry);
  const bump = () => {
    entry.epoch++;
  };
  const offSetting = hub.onSettingChange(INSTALLATION_MAINTENANCE_KEY, bump);
  const offReconnect = hub.onListenReconnect(bump);
  return () => {
    offSetting();
    offReconnect();
    if (maintenanceCaches.get(database) === entry) maintenanceCaches.delete(database);
  };
}

async function readMaintenanceState(database: Database): Promise<boolean> {
  const [state] = await database.db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
  if (!state) throw new Error("Installation maintenance state is unavailable");
  return state.state === "enabled";
}

export async function installationInMaintenance(database: Database) {
  const entry = maintenanceCaches.get(database);
  if (!entry || !entry.isListening()) return readMaintenanceState(database);
  if (entry.cachedEpoch === entry.epoch) return entry.value;
  const targetEpoch = entry.epoch;
  if (entry.inFlight && entry.inFlight.epoch === targetEpoch) return entry.inFlight.promise;
  const promise = readMaintenanceState(database)
    .then((value) => {
      if (entry.isListening() && entry.epoch === targetEpoch) {
        entry.value = value;
        entry.cachedEpoch = targetEpoch;
      }
      return value;
    })
    .finally(() => {
      if (entry.inFlight?.promise === promise) entry.inFlight = undefined;
    });
  entry.inFlight = { epoch: targetEpoch, promise };
  return promise;
}

export async function beginInstallationMaintenance(database: Database) {
  const expired = await database.db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        isNull(agentTurn.changeId),
        inArray(agentTurn.state, ["dispatching", "running"]),
        or(
          isNull(agentTurn.ownerToken),
          lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        ),
      ),
    );
  const usage = createUsageJournal(database);
  for (const { id } of expired)
    if (await quarantineExpiredProjectTurn(database, id)) await usage.abandon(`turn:${id}`);
  await database.client.begin(async (sql) => {
    const [state] = await drizzleTransaction(sql)
      .update(installationSetting)
      .set({
        state: "enabled",
        payload: expression`jsonb_build_object('enabled', true, 'requestedAt', now())`,
        updatedAt: expression`now()`,
      })
      .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY))
      .returning({ key: installationSetting.key });
    if (!state) throw new Error("Installation maintenance state is unavailable");
    const [work] = await sql<{ active: boolean }[]>`
      SELECT
        EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE state IN ('pending','dispatching','running'))
        OR EXISTS(
          SELECT 1 FROM kabiro.project p
          WHERE p.knowledge_state->'generation'->>'state' IN ('pending','running')
        )
        OR EXISTS(
          SELECT 1 FROM kabiro.project p
          WHERE p.setup_state->'inspection'->>'state' IN ('inspecting','confirming')
        )
        AS active`;
    if (work?.active)
      throw new Error(
        "Finish or explicitly stop active and unresolved work before upgrading. The running installation was not changed.",
      );
    await notifyInvalidation(drizzleTransaction(sql), { kind: "setting", key: "maintenance" });
  });
  invalidateMaintenanceCache(database);
}

export async function finishInstallationMaintenance(database: Database) {
  await database.db
    .update(installationSetting)
    .set({
      state: "disabled",
      payload: { enabled: false, requestedAt: null },
      updatedAt: expression`now()`,
    })
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
  invalidateMaintenanceCache(database);
  if (typeof database.db.execute === "function") {
    await notifyInvalidation(database.db, { kind: "setting", key: "maintenance" });
  }
}
