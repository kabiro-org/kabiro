import { and, eq, sql as expression, inArray, isNotNull, isNull, ne, type SQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { accountAccess, projectMembership } from "#db/schema";
import { type DeveloperIDEState, developerIDEIdentity } from "#domain/workspace";
import {
  createDeveloperIDEClient,
  type DeveloperIDEClient,
  DeveloperIDEIntentConflict,
  type DeveloperIDEObservation,
} from "#runtime-kubernetes/developer-ide";
import type { DeveloperIDEResources } from "#runtime-kubernetes/developer-ide-manifest";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;
type IDEQuery = Database["client"] | DatabaseTransaction;
interface IDERow {
  userID: string;
  resourceID: string;
  epoch: string;
  state: DeveloperIDEState;
  image: string;
  namespaceUID: string | null;
  podUID: string | null;
  failure: string | null;
  autoRecycled: boolean;
}
export interface DeveloperIDEView {
  readonly serviceID: string;
  readonly epoch: number;
  readonly state: DeveloperIDEState;
  readonly failure: string | null;
}

const ideState = expression<string>`${accountAccess.developerIde}->>'state'`;

const ideRowWhere = (userID: string, ...extra: SQL[]) =>
  and(eq(accountAccess.userId, userID), isNotNull(accountAccess.developerIde), ...extra);

const ideEpochEquals = (epoch: string) =>
  expression`(${accountAccess.developerIde}->>'serviceEpoch')::bigint=${epoch}::bigint`;

async function developerAuthority(sql: IDEQuery, userID: string) {
  const db = drizzleTransaction(sql);
  const [access] = await db
    .select({ userID: accountAccess.userId })
    .from(accountAccess)
    .where(
      and(
        eq(accountAccess.userId, userID),
        isNull(accountAccess.disabledAt),
        isNull(accountAccess.directoryDisabledAt),
      ),
    );
  if (!access) throw new CommandError("forbidden", "Account access is disabled");
  const administrators = await db
    .select({ userID: accountAccess.userId })
    .from(accountAccess)
    .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)));
  if (administrators.length) return;
  const memberships = await db
    .select({ userID: projectMembership.userId })
    .from(projectMembership)
    .where(and(eq(projectMembership.userId, userID), eq(projectMembership.role, "developer")));
  if (!memberships.length) throw new CommandError("forbidden", "Developer access required");
}

export function createDeveloperIDEController(
  database: Database,
  client: DeveloperIDEClient = createDeveloperIDEClient(),
  now: () => number = () => performance.now(),
) {
  const pending = new Map<string, { wakeup: boolean }>();
  type ReconcileSlot = {
    current: Promise<boolean | "unavailable">;
    queued?: Promise<boolean | "unavailable">;
  };
  const reconcileSlots = new Map<string, ReconcileSlot>();
  let closed = false;

  async function row(userID: string, sql: IDEQuery = database.client) {
    const [current] = await drizzleTransaction(sql)
      .select({
        userID: accountAccess.userId,
        resourceID: expression<string>`${accountAccess.developerIde}->>'resourceId'`,
        epoch: expression<string>`COALESCE(${accountAccess.developerIde}->>'serviceEpoch','1')`,
        state: expression<DeveloperIDEState>`${accountAccess.developerIde}->>'state'`,
        image: expression<string>`${accountAccess.developerIde}->>'image'`,
        namespaceUID: expression<string | null>`${accountAccess.developerIde}->>'namespaceUid'`,
        podUID: expression<string | null>`${accountAccess.developerIde}->>'podUid'`,
        failure: expression<
          string | null
        >`COALESCE(${accountAccess.developerIde}->>'error', ${accountAccess.developerIde}->>'failure')`,
        autoRecycled: expression<boolean>`COALESCE((${accountAccess.developerIde}->>'autoRecycled')::boolean, false)`,
      })
      .from(accountAccess)
      .where(ideRowWhere(userID));
    return current ?? null;
  }

  const resources = (current: IDERow): DeveloperIDEResources => ({
    identity: developerIDEIdentity(current.userID, Number(current.epoch), current.resourceID),
    image: current.image,
    namespaceUID: current.namespaceUID,
    podUID: current.podUID,
  });

  const view = (current: IDERow): DeveloperIDEView => {
    const { serviceID, epoch } = resources(current).identity;
    return { serviceID, epoch, state: current.state, failure: current.failure };
  };

  const markStopIntended = (sql: IDEQuery, userID: string, ...extra: SQL[]) =>
    drizzleTransaction(sql)
      .update(accountAccess)
      .set({
        developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
          'state', 'stop-intended',
          'stopIntendedAt', COALESCE(${accountAccess.developerIde}->>'stopIntendedAt', now()::text),
          'updatedAt', now()::text
        )`,
      })
      .where(ideRowWhere(userID, ...extra))
      .returning({ userID: accountAccess.userId });

  const recordFailure = (
    sql: IDEQuery,
    userID: string,
    message: string,
    state: string | SQL,
    ...extra: SQL[]
  ) => {
    const stateExpr = typeof state === "string" ? expression`${state}::text` : state;
    return drizzleTransaction(sql)
      .update(accountAccess)
      .set({
        developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
          'state', ${stateExpr},
          'error', ${message}::text,
          'failure', ${message}::text,
          'updatedAt', now()::text
        )`,
      })
      .where(ideRowWhere(userID, ...extra));
  };

  async function record(current: IDERow, observed: DeveloperIDEObservation, sql: IDEQuery) {
    const failure = observed.failed
      ? "Editor preparation failed. Stop and retry the editor."
      : null;
    const nextState = observed.failed ? "failed" : observed.ready ? "ready" : "preparing";
    const updated = await drizzleTransaction(sql)
      .update(accountAccess)
      .set({
        developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
          'state', ${nextState}::text,
          'error', ${failure}::text,
          'namespaceUid', ${observed.namespaceUID}::text,
          'podUid', ${observed.podUID}::text,
          'failure', ${failure}::text,
          'createObservedAt', COALESCE(${accountAccess.developerIde}->>'createObservedAt', now()::text),
          'updatedAt', now()::text
        ) || CASE WHEN ${observed.ready} THEN '{"autoRecycled":false}'::jsonb ELSE '{}'::jsonb END`,
      })
      .where(
        ideRowWhere(
          current.userID,
          ideEpochEquals(current.epoch),
          inArray(ideState, ["create-intended", "preparing", "ready"]),
        ),
      )
      .returning({ userID: accountAccess.userId });
    if (!updated.length)
      throw new CommandError("conflict", "Editor lifecycle changed during preparation");
  }

  async function handleReconcileError(userID: string, cause: unknown, sql: IDEQuery) {
    const activeStates = inArray(ideState, [
      "create-intended",
      "preparing",
      "ready",
      "stop-intended",
    ]);
    if (cause instanceof DeveloperIDEIntentConflict) {
      await recordFailure(
        sql,
        userID,
        "Editor resources conflict with this recorded intent. Existing resources were not changed. Restart the editor to prepare a separate service.",
        expression`CASE WHEN ${ideState}='stop-intended' THEN ${ideState} ELSE 'failed' END`,
        activeStates,
      );
      return false as const;
    }
    await recordFailure(
      sql,
      userID,
      "Editor resources are unavailable. Kabiro is checking the recorded intent.",
      expression`CASE WHEN ${ideState}='ready' THEN 'preparing' ELSE ${ideState} END`,
      activeStates,
    );
    return "unavailable" as const;
  }

  const observeOrPrepare = (input: DeveloperIDEResources) =>
    (input.podUID ? client.observe(input) : client.prepare(input)).catch(async (cause: unknown) => {
      if (cause instanceof DeveloperIDEIntentConflict) throw cause;
      const recovered = await client.observe(input);
      if (!recovered && !input.podUID) throw new Error("Editor create outcome remains unconfirmed");
      return recovered;
    });

  async function recycleFailedStartupPod(
    current: IDERow,
    observed: DeveloperIDEObservation,
    input: DeveloperIDEResources,
    sql: IDEQuery,
  ) {
    await client.stop({
      ...input,
      namespaceUID: observed.namespaceUID,
      podUID: observed.podUID,
    });
    const recycled = await drizzleTransaction(sql)
      .update(accountAccess)
      .set({
        developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
          'state', 'create-intended',
          'error', NULL::text,
          'completedAt', NULL::text,
          'serviceEpoch', (${accountAccess.developerIde}->>'serviceEpoch')::bigint + 1,
          'namespaceUid', ${observed.namespaceUID}::text,
          'podUid', NULL::text,
          'failure', NULL::text,
          'autoRecycled', true,
          'createIntendedAt', now()::text,
          'createObservedAt', NULL::text,
          'stopIntendedAt', NULL::text,
          'stoppedAt', NULL::text,
          'lastActiveAt', now()::text,
          'updatedAt', now()::text
        )`,
      })
      .where(
        ideRowWhere(
          current.userID,
          ideEpochEquals(current.epoch),
          inArray(ideState, ["create-intended", "preparing"]),
        ),
      )
      .returning({ userID: accountAccess.userId });
    return recycled.length > 0;
  }

  async function completeStop(current: IDERow, input: DeveloperIDEResources, sql: IDEQuery) {
    await client.stop(input);
    await drizzleTransaction(sql)
      .update(accountAccess)
      .set({
        developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
          'state', 'stopped',
          'error', NULL::text,
          'failure', NULL::text,
          'completedAt', now()::text,
          'stoppedAt', now()::text,
          'updatedAt', now()::text
        )`,
      })
      .where(
        ideRowWhere(current.userID, ideEpochEquals(current.epoch), eq(ideState, "stop-intended")),
      );
    return false;
  }

  async function reconcileActiveRow(current: IDERow, sql: IDEQuery) {
    const input = resources(current);
    if (current.state === "stop-intended") return completeStop(current, input, sql);
    const observed = await observeOrPrepare(input);
    if (!observed) {
      await recordFailure(
        sql,
        current.userID,
        "The recorded editor service is no longer available. Restart the editor to prepare a new service.",
        "failed",
        ideEpochEquals(current.epoch),
        inArray(ideState, ["create-intended", "preparing", "ready"]),
      );
      return false;
    }
    if (
      observed.failed &&
      !current.autoRecycled &&
      (current.state === "create-intended" || current.state === "preparing")
    ) {
      return recycleFailedStartupPod(current, observed, input, sql);
    }
    await record(current, observed, sql);
    return !observed.ready && !observed.failed;
  }

  async function reconcileOnce(userID: string) {
    const sql = database.client;
    try {
      const initial = await row(userID, sql);
      if (!initial || initial.state === "stopped" || initial.state === "failed") return false;
      let current: IDERow | null = initial;
      try {
        await database.client.begin((transaction) => developerAuthority(transaction, userID));
      } catch (cause) {
        if (!(cause instanceof CommandError)) throw cause;
        await markStopIntended(sql, userID, ne(ideState, "stopped"));
        current = await row(userID, sql);
      }
      return current ? await reconcileActiveRow(current, sql) : false;
    } catch (cause) {
      return handleReconcileError(userID, cause, sql);
    }
  }

  function runReconcileSlot(userID: string, slot: ReconcileSlot): Promise<boolean | "unavailable"> {
    const next = reconcileOnce(userID);
    slot.current = next;
    delete slot.queued;
    const cleanup = () => {
      if (reconcileSlots.get(userID) === slot && !slot.queued && slot.current === next) {
        reconcileSlots.delete(userID);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  function reconcileNow(userID: string): Promise<boolean | "unavailable"> {
    const slot = reconcileSlots.get(userID);
    if (slot) {
      slot.queued ??= slot.current
        .catch(() => false as const)
        .then(() => runReconcileSlot(userID, slot));
      return slot.queued;
    }
    const created: ReconcileSlot = { current: Promise.resolve(false) };
    reconcileSlots.set(userID, created);
    return runReconcileSlot(userID, created);
  }

  async function runReconcileLoop(userID: string, worker: { wakeup: boolean }) {
    let deadline = now() + 150_000;
    const readyDeadline = now() + 900_000;
    let attempts = 0;
    do {
      worker.wakeup = false;
      let retry: boolean | "unavailable";
      let currentState: DeveloperIDEState | undefined;
      try {
        retry = await reconcileNow(userID);
        if (!retry && !worker.wakeup) return;
        const current = await row(userID);
        if (!current || !["create-intended", "preparing", "stop-intended"].includes(current.state))
          return;
        currentState = current.state;
      } catch {
        retry = "unavailable";
      }
      if (retry === true) deadline = Math.min(readyDeadline, now() + 150_000);
      if (worker.wakeup) {
        attempts = 0;
        continue;
      }
      attempts++;
      await Bun.sleep(Math.min(5_000, (currentState === "stop-intended" ? 1_500 : 500) * attempts));
    } while (!closed && now() < deadline);
    if (!closed)
      await recordFailure(
        database.client,
        userID,
        "Editor resources could not be confirmed. Retry the connection to observe the retained editor.",
        "failed",
        inArray(ideState, ["create-intended", "preparing"]),
      );
  }

  function schedule(userID: string) {
    if (closed) return;
    const running = pending.get(userID);
    if (running) {
      running.wakeup = true;
      return;
    }
    const worker = { wakeup: false };
    pending.set(userID, worker);
    void runReconcileLoop(userID, worker)
      .finally(() => {
        pending.delete(userID);
        if (worker.wakeup) schedule(userID);
      })
      .catch(reportFailure("Developer IDE reconciliation failed"));
  }

  async function stopOutdatedIDE(userID: string, outdated: IDERow): Promise<string | undefined> {
    const stopping = await markStopIntended(
      database.client,
      userID,
      ideEpochEquals(outdated.epoch),
      inArray(ideState, ["ready", "preparing"]),
    );
    const stopDeadline = now() + 60_000;
    for (;;) {
      await reconcileNow(userID);
      if (closed || now() >= stopDeadline || (await row(userID))?.state !== "stop-intended") {
        break;
      }
      await Bun.sleep(300);
    }
    return stopping.length ? outdated.epoch : undefined;
  }

  return {
    async ensure(projectID: string, userID: string) {
      const image = process.env["KABIRO_DEVELOPER_IDE_IMAGE"];
      if (!image || !/^[a-zA-Z0-9.:/-]+@sha256:[a-f0-9]{64}$/.test(image))
        throw new CommandError("unavailable", "Independent editor artifact is not configured");
      await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
      const outdated = await row(userID);
      let restartEpoch = outdated?.state === "stopped" ? outdated.epoch : undefined;
      let missingEpoch: string | undefined;
      if (
        outdated &&
        outdated.image !== image &&
        (outdated.state === "ready" || outdated.state === "preparing")
      ) {
        restartEpoch = (await stopOutdatedIDE(userID, outdated)) ?? restartEpoch;
      } else if (
        outdated?.podUID &&
        outdated.image === image &&
        (outdated.state === "ready" || outdated.state === "failed")
      ) {
        // Explicit IDE open after a Pod eviction/kill confirms absence and boots a fresh epoch.
        const observed = await client
          .observe(resources(outdated))
          .catch(() => "unavailable" as const);
        if (observed === null) missingEpoch = outdated.epoch;
      }
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await projectDevelopmentAuthorityIn(sql, userID, projectID);
        await db
          .select({ userID: accountAccess.userId })
          .from(accountAccess)
          .where(eq(accountAccess.userId, userID))
          .for("no key update");
        const current = await row(userID, sql);
        if (!current) {
          const resourceId = crypto.randomUUID();
          const nowIso = new Date().toISOString();
          await db
            .update(accountAccess)
            .set({
              developerIde: {
                id: crypto.randomUUID(),
                userId: userID,
                resourceId,
                serviceEpoch: 1,
                state: "create-intended",
                image,
                namespaceUid: null,
                podUid: null,
                error: null,
                failure: null,
                autoRecycled: false,
                createIntendedAt: nowIso,
                createObservedAt: null,
                stopIntendedAt: null,
                stoppedAt: null,
                lastActiveAt: nowIso,
                updatedAt: nowIso,
                completedAt: null,
              },
            })
            .where(eq(accountAccess.userId, userID));
        } else if (
          (current.state === "stopped" && current.epoch === restartEpoch) ||
          ((current.state === "ready" || current.state === "failed") &&
            current.epoch === missingEpoch)
        )
          await db
            .update(accountAccess)
            .set({
              developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
                'state', 'create-intended',
                'error', NULL::text,
                'completedAt', NULL::text,
                'serviceEpoch', (${accountAccess.developerIde}->>'serviceEpoch')::bigint + 1,
                'image', ${image}::text,
                'podUid', NULL::text,
                'failure', NULL::text,
                'autoRecycled', false,
                'createIntendedAt', now()::text,
                'createObservedAt', NULL::text,
                'stopIntendedAt', NULL::text,
                'stoppedAt', NULL::text,
                'lastActiveAt', now()::text,
                'updatedAt', now()::text
              )`,
            })
            .where(ideRowWhere(userID));
        else if (current.state === "failed")
          await db
            .update(accountAccess)
            .set({
              developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
                'state', 'preparing',
                'error', NULL::text,
                'failure', NULL::text,
                'lastActiveAt', now()::text,
                'updatedAt', now()::text
              )`,
            })
            .where(ideRowWhere(userID, eq(ideState, "failed")));
        else
          await db
            .update(accountAccess)
            .set({
              developerIde: expression`${accountAccess.developerIde} || jsonb_build_object(
                'lastActiveAt', now()::text
              )`,
            })
            .where(ideRowWhere(userID));
      });
      const current = await row(userID);
      if (!current) throw new CommandError("unavailable", "Editor intent was not recorded");
      schedule(userID);
      return view(current);
    },
    async get(userID: string) {
      await developerAuthority(database.client, userID);
      const current = await row(userID, database.client);
      if (!current) throw new CommandError("not-found", "Editor not prepared");
      return view(current);
    },
    async connection(userID: string, epoch: number) {
      await developerAuthority(database.client, userID);
      const current = await row(userID, database.client);
      if (!current || Number(current.epoch) !== epoch || current.state !== "ready")
        throw new CommandError("unavailable", "Editor is preparing or its connection has expired");
      const input = resources(current);
      return client.endpoint(input).catch((cause: unknown) => {
        if (cause instanceof DeveloperIDEIntentConflict) throw cause;
        throw new CommandError("unavailable", "Editor connection is temporarily unavailable");
      });
    },
    async stop(userID: string) {
      await markStopIntended(database.client, userID, ne(ideState, "stopped"));
      schedule(userID);
    },
    async revokeMember(_projectID: string, userID: string) {
      schedule(userID);
    },
    async recover() {
      const rows = await database.db
        .select({ userID: accountAccess.userId })
        .from(accountAccess)
        .where(
          and(
            isNotNull(accountAccess.developerIde),
            inArray(ideState, ["create-intended", "preparing", "ready", "stop-intended"]),
          ),
        );
      for (const current of rows) schedule(current.userID);
    },
    async close() {
      closed = true;
      client.close();
      const deadline = performance.now() + 5_000;
      while ((pending.size || reconcileSlots.size) && performance.now() < deadline)
        await Bun.sleep(10);
    },
  };
}
