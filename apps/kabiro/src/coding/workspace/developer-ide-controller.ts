import { and, eq, sql as expression, inArray, isNotNull, isNull, ne, type SQL } from "drizzle-orm";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withAdvisoryLock,
} from "#db/client";
import { accountAccess, operation, projectMembership } from "#db/schema";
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

const DEVELOPER_IDE_KIND = "workspace.developer_ide";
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

const ideRowWhere = (userID: string, ...extra: SQL[]) =>
  and(
    eq(operation.kind, DEVELOPER_IDE_KIND),
    eq(operation.scopeType, "user"),
    eq(operation.scopeId, userID),
    ...extra,
  );

const ideEpochEquals = (epoch: string) =>
  expression`(${operation.payload}->>'serviceEpoch')::bigint=${epoch}::bigint`;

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
    )
    .for("share");
  if (!access) throw new CommandError("forbidden", "Account access is disabled");
  const administrators = await db
    .select({ userID: accountAccess.userId })
    .from(accountAccess)
    .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)))
    .for("share");
  if (administrators.length) return;
  const memberships = await db
    .select({ userID: projectMembership.userId })
    .from(projectMembership)
    .where(and(eq(projectMembership.userId, userID), eq(projectMembership.role, "developer")))
    .for("share");
  if (!memberships.length) throw new CommandError("forbidden", "Developer access required");
}

export function createDeveloperIDEController(
  database: Database,
  client: DeveloperIDEClient = createDeveloperIDEClient(),
  now: () => number = () => performance.now(),
) {
  const pending = new Map<string, { wakeup: boolean }>();
  let closed = false;

  async function row(userID: string, sql: IDEQuery = database.client) {
    const [current] = await drizzleTransaction(sql)
      .select({
        userID: operation.scopeId,
        resourceID: expression<string>`${operation.payload}->>'resourceId'`,
        epoch: expression<string>`COALESCE(${operation.payload}->>'serviceEpoch','1')`,
        state: expression<DeveloperIDEState>`${operation.state}`,
        image: expression<string>`${operation.payload}->>'image'`,
        namespaceUID: expression<string | null>`${operation.payload}->>'namespaceUid'`,
        podUID: expression<string | null>`${operation.payload}->>'podUid'`,
        failure: operation.error,
        autoRecycled: expression<boolean>`COALESCE((${operation.payload}->>'autoRecycled')::boolean, false)`,
      })
      .from(operation)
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
      .update(operation)
      .set({
        state: "stop-intended",
        payload: expression`${operation.payload} || jsonb_build_object('stopIntendedAt',COALESCE(${operation.payload}->>'stopIntendedAt',now()::text))`,
        updatedAt: expression`now()`,
      })
      .where(ideRowWhere(userID, ...extra))
      .returning({ userID: operation.scopeId });

  const recordFailure = (
    sql: IDEQuery,
    userID: string,
    message: string,
    state: string | SQL,
    ...extra: SQL[]
  ) =>
    drizzleTransaction(sql)
      .update(operation)
      .set({
        state,
        error: message,
        payload: expression`${operation.payload} || jsonb_build_object('failure',${message}::text)`,
        updatedAt: expression`now()`,
      })
      .where(ideRowWhere(userID, ...extra));

  async function record(current: IDERow, observed: DeveloperIDEObservation, sql: IDEQuery) {
    const failure = observed.failed
      ? "Editor preparation failed. Stop and retry the editor."
      : null;
    const updated = await drizzleTransaction(sql)
      .update(operation)
      .set({
        state: observed.failed ? "failed" : observed.ready ? "ready" : "preparing",
        error: failure,
        payload: expression`${operation.payload} || jsonb_build_object(
          'namespaceUid',${observed.namespaceUID}::text,
          'podUid',${observed.podUID}::text,
          'failure',${failure}::text,
          'createObservedAt',COALESCE(${operation.payload}->>'createObservedAt',now()::text)
        ) || CASE WHEN ${observed.ready} THEN '{"autoRecycled":false}'::jsonb ELSE '{}'::jsonb END`,
        updatedAt: expression`now()`,
      })
      .where(
        ideRowWhere(
          current.userID,
          ideEpochEquals(current.epoch),
          inArray(operation.state, ["create-intended", "preparing", "ready"]),
        ),
      )
      .returning({ userID: operation.scopeId });
    if (!updated.length)
      throw new CommandError("conflict", "Editor lifecycle changed during preparation");
  }

  async function handleReconcileError(userID: string, cause: unknown, sql: IDEQuery) {
    const activeStates = inArray(operation.state, [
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
        expression`CASE WHEN ${operation.state}='stop-intended' THEN ${operation.state} ELSE 'failed' END`,
        activeStates,
      );
      return false as const;
    }
    await recordFailure(
      sql,
      userID,
      "Editor resources are unavailable. Kabiro is checking the recorded intent.",
      expression`CASE WHEN ${operation.state}='ready' THEN 'preparing' ELSE ${operation.state} END`,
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
      .update(operation)
      .set({
        state: "create-intended",
        error: null,
        completedAt: null,
        payload: expression`${operation.payload} || jsonb_build_object(
          'serviceEpoch',(${operation.payload}->>'serviceEpoch')::bigint+1,
          'namespaceUid',${observed.namespaceUID}::text,
          'podUid',NULL,
          'failure',NULL,
          'autoRecycled',true,
          'createIntendedAt',now()::text,
          'createObservedAt',NULL,
          'stopIntendedAt',NULL,
          'stoppedAt',NULL,
          'lastActiveAt',now()::text
        )`,
        updatedAt: expression`now()`,
      })
      .where(
        ideRowWhere(
          current.userID,
          ideEpochEquals(current.epoch),
          inArray(operation.state, ["create-intended", "preparing"]),
        ),
      )
      .returning({ userID: operation.scopeId });
    return recycled.length > 0;
  }

  async function completeStop(current: IDERow, input: DeveloperIDEResources, sql: IDEQuery) {
    await client.stop(input);
    await drizzleTransaction(sql)
      .update(operation)
      .set({
        state: "stopped",
        error: null,
        completedAt: expression`now()`,
        payload: expression`${operation.payload} || jsonb_build_object('failure',NULL,'stoppedAt',now()::text)`,
        updatedAt: expression`now()`,
      })
      .where(
        ideRowWhere(
          current.userID,
          ideEpochEquals(current.epoch),
          eq(operation.state, "stop-intended"),
        ),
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
        inArray(operation.state, ["create-intended", "preparing", "ready"]),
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

  async function reconcile(userID: string) {
    return withAdvisoryLock(database, `developer-ide:${userID}`, async (sql) => {
      try {
        const initial = await row(userID, sql);
        if (!initial || initial.state === "stopped" || initial.state === "failed") return false;
        let current: IDERow | null = initial;
        try {
          await database.client.begin((transaction) => developerAuthority(transaction, userID));
        } catch (cause) {
          if (!(cause instanceof CommandError)) throw cause;
          await markStopIntended(sql, userID, ne(operation.state, "stopped"));
          current = await row(userID, sql);
        }
        return current ? await reconcileActiveRow(current, sql) : false;
      } catch (cause) {
        return handleReconcileError(userID, cause, sql);
      }
    });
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
        retry = await reconcile(userID);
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
        inArray(operation.state, ["create-intended", "preparing"]),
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
        const stopping = await markStopIntended(
          database.client,
          userID,
          ideEpochEquals(outdated.epoch),
          inArray(operation.state, ["ready", "preparing"]),
        );
        if (stopping.length) restartEpoch = outdated.epoch;
        schedule(userID);
        const deadline = now() + 60_000;
        while (now() < deadline && (await row(userID))?.state === "stop-intended")
          await Bun.sleep(300);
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
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`developer-ide-intent:${userID}`}, 0))`;
        const current = await row(userID, sql);
        if (!current) {
          const resourceId = crypto.randomUUID();
          const nowIso = new Date().toISOString();
          await db.insert(operation).values({
            id: crypto.randomUUID(),
            kind: DEVELOPER_IDE_KIND,
            scopeType: "user",
            scopeId: userID,
            idempotencyKey: `workspace.developer_ide:${userID}`,
            activeKey: `workspace.developer_ide.resource:${resourceId}`,
            state: "create-intended",
            error: null,
            createdBy: userID,
            completedAt: null,
            payload: {
              userId: userID,
              serviceEpoch: 1,
              image,
              namespaceUid: null,
              podUid: null,
              failure: null,
              createIntendedAt: nowIso,
              createObservedAt: null,
              stopIntendedAt: null,
              stoppedAt: null,
              lastActiveAt: nowIso,
              resourceId,
            },
          });
        } else if (
          (current.state === "stopped" && current.epoch === restartEpoch) ||
          ((current.state === "ready" || current.state === "failed") &&
            current.epoch === missingEpoch)
        )
          await db
            .update(operation)
            .set({
              state: "create-intended",
              error: null,
              completedAt: null,
              payload: expression`${operation.payload} || jsonb_build_object(
                'serviceEpoch',(${operation.payload}->>'serviceEpoch')::bigint+1,
                'image',${image}::text,
                'podUid',NULL,
                'failure',NULL,
                'autoRecycled',false,
                'createIntendedAt',now()::text,
                'createObservedAt',NULL,
                'stopIntendedAt',NULL,
                'stoppedAt',NULL,
                'lastActiveAt',now()::text
              )`,
              updatedAt: expression`now()`,
            })
            .where(ideRowWhere(userID));
        else if (current.state === "failed")
          await db
            .update(operation)
            .set({
              state: "preparing",
              error: null,
              payload: expression`${operation.payload} || jsonb_build_object('failure',NULL,'lastActiveAt',now()::text)`,
              updatedAt: expression`now()`,
            })
            .where(ideRowWhere(userID, eq(operation.state, "failed")));
        else
          await db
            .update(operation)
            .set({
              payload: expression`${operation.payload} || jsonb_build_object('lastActiveAt',now()::text)`,
            })
            .where(ideRowWhere(userID));
      });
      const current = await row(userID);
      if (!current) throw new CommandError("unavailable", "Editor intent was not recorded");
      schedule(userID);
      return view(current);
    },
    async get(userID: string) {
      return database.client.begin(async (sql) => {
        await developerAuthority(sql, userID);
        const current = await row(userID, sql);
        if (!current) throw new CommandError("not-found", "Editor not prepared");
        return view(current);
      });
    },
    async connection(userID: string, epoch: number) {
      const input = await database.client.begin(async (sql) => {
        await developerAuthority(sql, userID);
        const current = await row(userID, sql);
        if (!current || Number(current.epoch) !== epoch || current.state !== "ready")
          throw new CommandError(
            "unavailable",
            "Editor is preparing or its connection has expired",
          );
        return resources(current);
      });
      return client.endpoint(input).catch((cause: unknown) => {
        if (cause instanceof DeveloperIDEIntentConflict) throw cause;
        throw new CommandError("unavailable", "Editor connection is temporarily unavailable");
      });
    },
    async stop(userID: string) {
      await markStopIntended(database.client, userID, ne(operation.state, "stopped"));
      schedule(userID);
    },
    async revokeMember(_projectID: string, userID: string) {
      schedule(userID);
    },
    async recover() {
      const rows = await database.db
        .select({ userID: operation.scopeId })
        .from(operation)
        .where(
          and(
            eq(operation.kind, DEVELOPER_IDE_KIND),
            eq(operation.scopeType, "user"),
            inArray(operation.state, ["create-intended", "preparing", "ready", "stop-intended"]),
          ),
        );
      for (const current of rows) schedule(current.userID);
    },
    async close() {
      closed = true;
      client.close();
      const deadline = performance.now() + 5_000;
      while (pending.size && performance.now() < deadline) await Bun.sleep(10);
    },
  };
}
