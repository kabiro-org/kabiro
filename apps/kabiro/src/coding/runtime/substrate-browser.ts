import { createHmac } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { RuntimeAttemptSpec } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { systemContract } from "#domain/system-contract";
import { type ComputeSize, nextOomStepUp } from "#domain/usage";
import {
  connectSubstrateBrowser,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
} from "#runtime-kubernetes/substrate-browser-client";
import {
  asSubstrateControl,
  type NativeActor,
  routerURLSchema,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateCall,
  type SubstrateControl,
} from "#runtime-kubernetes/substrate-control";
import { substrateDigestImageSchema } from "#runtime-kubernetes/substrate-project-template";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn } from "../../platform/usage/compute";
import { runBounded } from "../../shared/run-bounded";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { type IdlePreemptHandler, resumeWithIdlePreemption } from "./idle";
import {
  cachedPersistentControl,
  deleteNativeActorAndTemplate,
  isOomOrMemoryCrash,
  maxComputeSize,
  resolveBrowserComputeSize,
  type SubstrateInstallationConfiguration,
  trackNativeOperation,
} from "./substrate-config";
import {
  buildAppChannels,
  renderSubstrateBrowserTemplate,
  substrateActorSelector,
} from "./substrate-template";

type BrowserDatabase = ReturnType<typeof createDatabase>;
type BrowserAppSpec = {
  name: string;
  kind: "app";
  target: string;
  healthPath?: string | undefined;
};
type BrowserExecutionScope = {
  id: string;
  turnID: string;
  changeID: string | null;
  attemptID: string;
  generation: number;
  agentSessionID: string;
  ownerID: string;
};

const browserInstallation = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: routerURLSchema,
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
type BrowserInstallation = z.infer<typeof browserInstallation>;
type LiveClient = Awaited<ReturnType<typeof connectSubstrateBrowser>>;

const configuredBrowserInput = (
  installation: SubstrateInstallationConfiguration,
  e = process.env,
) => ({
  image: e["KABIRO_BROWSER_TOOLS_IMAGE"] ?? installation.router?.browserImage,
  routerURL:
    e["KABIRO_SUBSTRATE_ROUTER_URL"] ??
    installation.router?.url ??
    SUBSTRATE_CONTROL_DEFAULTS.routerURL,
  caFile:
    e["KABIRO_SUBSTRATE_ROUTER_CA_FILE"] ??
    installation.router?.caFile ??
    installation.connection.caFile,
  credentialFile:
    e["KABIRO_SUBSTRATE_ROUTER_CREDENTIAL_FILE"] ??
    installation.router?.credentialFile ??
    SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile,
});

const wireScope = ({ id, turnID, agentSessionID, ownerID }: BrowserExecutionScope) => ({
  sessionId: id,
  turnId: turnID,
  agentSessionId: agentSessionID,
  ownerId: ownerID,
});

async function loadReadyParent(
  db: DbExecutor,
  hub: RuntimeHub,
  attemptID: string,
  secret: string,
  workerSelector?: Record<string, string>,
) {
  const [a] = await db.execute<{
    id: string;
    workspaceId: string | null;
    generation: number;
    atespace: string;
    projectID: string;
    uid: string | null;
    spec: RuntimeAttemptSpec | null;
  }>(expression`SELECT id, workspace_id AS "workspaceId", generation::int AS generation, atespace, project_id AS "projectID",
      actor_uid AS uid, spec
    FROM kabiro.runtime_attempt WHERE id=${attemptID} AND state='ready'`);
  if (!a?.uid) return { parent: null, channelsReady: false };
  const actorSelector =
    a.spec?.workerSelector ?? workerSelector ?? substrateActorSelector(secret, attemptID);
  const parsed = systemContract.safeParse(a.spec?.systemContract);
  const apps = parsed.success ? buildAppChannels(parsed.data) : undefined;
  return {
    parent: apps ? { ...a, uid: a.uid, actorSelector, apps } : null,
    channelsReady: Boolean(apps?.every((app) => hub.hasAppChannel(attemptID, app.name))),
  };
}

async function maxOomForAttempt(db: DbExecutor, attemptID: string): Promise<ComputeSize | null> {
  const rows = await db.execute<{ cpuMilli: number; memoryMiB: number }>(expression`
    SELECT cpu_milli AS "cpuMilli", memory_mib AS "memoryMiB" FROM kabiro.browser_session
    WHERE runtime_attempt_id=${attemptID} AND oom_crashed = true AND cpu_milli IS NOT NULL AND memory_mib IS NOT NULL`);
  return maxComputeSize(rows);
}

function createRelay(
  hub: RuntimeHub,
  scope: BrowserExecutionScope,
  parentActorUID: string,
  apps: BrowserAppSpec[],
  allowInspect: boolean,
) {
  const assertApp = (app: string) => {
    const found = apps.find((v) => v.name === app);
    if (!found)
      throw new Error(`${allowInspect ? "Native Browser" : "Preview Desktop"} App is not declared`);
    return found;
  };
  return {
    async openAppSocket(app: string, req: Request, path: string) {
      const { target } = assertApp(app);
      req.signal.throwIfAborted();
      return hub.openBrowserAppSocket(scope.attemptID, app, req, path, {
        actorUID: parentActorUID,
        generation: scope.generation,
        target,
      });
    },
    async requestApp(app: string, req: Request, path: string) {
      assertApp(app);
      req.signal.throwIfAborted();
      return hub.requestBrowserApp(scope.attemptID, app, req, path);
    },
    async inspect(app: string, signal: AbortSignal) {
      if (!allowInspect) return {};
      assertApp(app);
      signal.throwIfAborted();
      const res = await hub.parentOperation(scope.attemptID, {
        operationId: crypto.randomUUID(),
        action: "browser-inspection",
        runtimeAttemptId: scope.attemptID,
        generation: scope.generation,
        data: JSON.stringify({
          ...wireScope(scope),
          expiresAt: new Date(Date.now() + 25_000).toISOString(),
          call: { name: "browser-inspection", arguments: { app } },
        }),
      });
      signal.throwIfAborted();
      const ctx = buildBrowserResultInput.shape.structuredContent
        .unwrap()
        .parse(JSON.parse(res.data ?? ""));
      if (ctx.sessionId !== scope.id || ctx.app !== app)
        throw new Error("Native Browser Source observation changed execution scope");
      return ctx;
    },
  };
}

export function createSubstrateBrowsers(
  database: BrowserDatabase,
  hub: RuntimeHub,
  secret: string,
  installation: SubstrateInstallationConfiguration,
  options: {
    browser?: BrowserInstallation;
    call?: SubstrateCall | SubstrateControl;
    connect?: typeof connectSubstrateBrowser;
    preemptIdle?: IdlePreemptHandler;
  } = {},
) {
  const connections = new Map<
    string,
    { scope: BrowserExecutionScope; actorName: string; client: LiveClient }
  >();
  const previewSessions = new Map<string, string>();
  const control = options.call
    ? asSubstrateControl(options.call)
    : cachedPersistentControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));
  const dropConnection = (sessionId: string) => {
    connections.get(sessionId)?.client.close();
    connections.delete(sessionId);
  };
  const isLiveActorName = (actorName: string) =>
    [...connections.values()].some((c) => c.actorName === actorName);

  const markOom = (sessionId: string, attemptID: string) =>
    database.db
      .execute(
        expression`UPDATE kabiro.browser_session SET oom_crashed=true, updated_at=clock_timestamp() WHERE id=${sessionId}`,
      )
      .catch(reportFailure("Native Browser OOM flag update failed", { attemptId: attemptID }));

  async function closeNativeSession(
    attemptID: string,
    sessionId: string,
    opts?: { oomCrashed?: boolean; throwOnIncomplete?: boolean },
  ) {
    const [row] = await database.db.execute<{
      atespace: string | null;
      actorName: string | null;
      cleaned: boolean;
    }>(expression`
      SELECT atespace, actor_name AS "actorName", cleaned_at IS NOT NULL AS cleaned
      FROM kabiro.browser_session WHERE id=${sessionId} AND runtime_attempt_id=${attemptID} LIMIT 1`);
    if (!row || row.cleaned) return;
    if (opts?.oomCrashed) await markOom(sessionId, attemptID);
    const completed =
      !row.atespace || !row.actorName
        ? true
        : isLiveActorName(row.actorName)
          ? false
          : await deleteNativeActorAndTemplate(control, {
              atespace: row.atespace,
              actorName: row.actorName,
            });
    if (completed) {
      await database.db.execute(expression`
        UPDATE kabiro.browser_session
        SET state='closed', cleaned_at=clock_timestamp(), updated_at=clock_timestamp()
        WHERE id=${sessionId} AND runtime_attempt_id=${attemptID}`);
      await notifyRuntimeAttemptById(database.db, attemptID);
    } else if (opts?.throwOnIncomplete) {
      throw new Error("Native Browser resource deletion did not complete");
    }
  }

  async function launchActorAndConnect(session: {
    scope: BrowserExecutionScope;
    atespace: string;
    actorName: string;
    parentActorUID: string;
    workerSelector: Record<string, string>;
    installation: BrowserInstallation;
    resources: ComputeSize;
    apps: BrowserAppSpec[];
    signal?: AbortSignal | undefined;
    verifyRunning?: boolean;
    allowInspect?: boolean;
  }) {
    const ref = { atespace: session.atespace, name: session.actorName };
    const { image, ...transport } = session.installation;
    const { scope, atespace, actorName, workerSelector, resources, apps, signal } = session;
    await control.ensureActorTemplate(
      ref,
      renderSubstrateBrowserTemplate({
        atespace,
        actorName,
        image,
        workerSelector,
        resources,
        runtimeAttemptId: scope.attemptID,
        generation: scope.generation,
        ...wireScope(scope),
        token: token(scope.id),
        apps,
      }),
      { signal },
    );
    const actor = await control.ensureActor(
      ref,
      { metadata: ref, actorTemplate: ref, workerSelector: { matchLabels: workerSelector } },
      { signal },
    );
    const actorUid = actor.metadata.uid;
    if (!actorUid) throw new Error("Native Browser Actor UID is missing");

    let resumed: NativeActor | null;
    try {
      resumed = await resumeWithIdlePreemption(
        () => control.resumeActor(ref, { signal }),
        scope.attemptID,
        true,
        options.preemptIdle,
      );
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await markOom(scope.id, scope.attemptID);
      throw cause;
    }
    if (session.verifyRunning) {
      const state =
        resumed?.status.state ?? (await control.getActor(ref, { signal }))?.status.state;
      if (state !== "ACTOR_STATE_RUNNING") {
        if (isOomOrMemoryCrash(null, state)) await markOom(scope.id, scope.attemptID);
        throw new Error("Native Browser Actor did not enter running state");
      }
    }
    await database.db.execute(expression`
      UPDATE kabiro.browser_session SET connected=true, updated_at=clock_timestamp()
      WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID}`);
    try {
      return await connect(
        {
          ...transport,
          atespace,
          actorName,
          actorUID: actorUid,
          runtimeAttemptId: scope.attemptID,
          generation: scope.generation,
          scope: wireScope(scope),
          token: token(scope.id),
          apps: apps.map((app) => app.name),
        },
        createRelay(hub, scope, session.parentActorUID, apps, Boolean(session.allowInspect)),
        signal,
      );
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await markOom(scope.id, scope.attemptID);
      throw cause;
    }
  }

  async function createPreviewDesktop(attemptID: string, userID: string) {
    const selected = browserInstallation.safeParse(
      options.browser ?? configuredBrowserInput(installation),
    );
    if (!selected.success) return undefined;
    const { parent, channelsReady } = await loadReadyParent(
      database.db,
      hub,
      attemptID,
      secret,
      installation.workerSelector,
    );
    if (!parent?.apps.length || !channelsReady) return undefined;
    let allocated = await resolveBrowserComputeSize(
      database.db,
      parent.projectID,
      "preview",
      installation,
      await maxOomForAttempt(database.db, attemptID),
    );

    const launchOnce = async (size: ComputeSize) => {
      const sessionId = crypto.randomUUID();
      const actorName = `preview-browser-${sessionId.replaceAll("-", "")}`;
      const scope: BrowserExecutionScope = {
        id: sessionId,
        turnID: crypto.randomUUID(),
        changeID: null,
        attemptID,
        generation: parent.generation,
        agentSessionID: `ses_preview_${sessionId.slice(0, 8)}`,
        ownerID: createHmac("sha256", secret)
          .update(`preview-desktop:${attemptID}:${userID}:${sessionId}`)
          .digest("hex"),
      };
      const staleIds: string[] = [];
      await database.db.transaction(async (tx) => {
        const open = await tx.execute<{ id: string }>(expression`
          UPDATE kabiro.browser_session SET state='closed', updated_at=clock_timestamp()
          WHERE runtime_attempt_id=${attemptID} AND kind='preview' AND state='active'
          RETURNING id`);
        for (const r of open) staleIds.push(r.id);
        const reserved = await admitComputeIn(tx, parent.projectID, size, { burstable: true });
        await tx.execute(expression`
          INSERT INTO kabiro.browser_session(
            id, runtime_attempt_id, project_id, kind, generation, agent_session_id, owner_id, ordinal, state,
            atespace, actor_name, cpu_milli, memory_mib, reserved_cpu_milli, reserved_memory_mib)
          VALUES(
            ${sessionId}, ${attemptID}, ${parent.projectID}, 'preview', ${parent.generation},
            ${scope.agentSessionID}, ${scope.ownerID}, 1, 'active',
            ${parent.atespace}, ${actorName}, ${size.cpuMilli}, ${size.memoryMiB},
            ${reserved.cpuMilli}, ${reserved.memoryMiB})`);
        await notifyRuntimeAttemptById(tx, attemptID);
      });
      for (const staleId of staleIds) {
        dropConnection(staleId);
        void trackNativeOperation(
          closeNativeSession(attemptID, staleId).catch(
            reportFailure("Preview cleanup failed", { attemptId: attemptID }),
          ),
        );
      }

      try {
        const client = await launchActorAndConnect({
          scope,
          atespace: parent.atespace,
          actorName,
          parentActorUID: parent.uid,
          workerSelector: parent.actorSelector,
          installation: selected.data,
          resources: size,
          apps: parent.apps,
          signal: AbortSignal.timeout(30_000),
        });
        connections.set(sessionId, { scope, actorName, client });
        previewSessions.set(attemptID, sessionId);
        return { ok: true as const, sessionId };
      } catch (cause) {
        const oomFailure = isOomOrMemoryCrash(cause);
        await closeNativeSession(attemptID, sessionId, { oomCrashed: oomFailure }).catch(
          reportFailure("Preview Desktop cleanup failed", { attemptId: attemptID }),
        );
        return { ok: false as const, cause, oomFailure };
      }
    };

    for (let step = 0; ; step++) {
      const outcome = await launchOnce(allocated);
      if (outcome.ok) return outcome.sessionId;
      const nextSize = step < 2 && outcome.oomFailure ? nextOomStepUp(allocated) : null;
      if (!nextSize) throw outcome.cause;
      allocated = nextSize;
    }
  }

  return {
    prepare: (scope: BrowserExecutionScope, signal?: AbortSignal) =>
      locked(scope.id, async () => {
        if (connections.has(scope.id)) return;
        signal?.throwIfAborted();
        const selected = browserInstallation.parse(
          options.browser ?? configuredBrowserInput(installation),
        );
        const prepared = await database.db.transaction(async (tx) => {
          const [session] = await tx.execute<{
            state: string;
            connected: boolean;
            cleaned: boolean;
            atespace: string | null;
            actorName: string | null;
            cpuMilli: number | null;
            memoryMiB: number | null;
          }>(expression`
            SELECT state, connected, cleaned_at IS NOT NULL AS cleaned, atespace,
              actor_name AS "actorName", cpu_milli AS "cpuMilli", memory_mib AS "memoryMiB"
            FROM kabiro.browser_session WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID}`);
          if (session?.state !== "active")
            throw new Error("Native Browser requires its current confirmed Parent binding");
          if (session.connected || session.cleaned)
            throw new Error("Native Browser session cannot be reconnected after disconnect");
          const { parent: a, channelsReady } = await loadReadyParent(
            tx,
            hub,
            scope.attemptID,
            secret,
            installation.workerSelector,
          );
          if (!a || a.generation !== scope.generation || !a.workspaceId)
            throw new Error("Native Browser requires its confirmed Workspace Actor");
          if (!channelsReady)
            throw new Error("Native Browser requires the current declared App channels");
          if (session.atespace && session.actorName && session.cpuMilli && session.memoryMiB)
            return {
              atespace: session.atespace,
              actorName: session.actorName,
              resources: { cpuMilli: session.cpuMilli, memoryMiB: session.memoryMiB },
              parent: a,
            };
          const allocated = await resolveBrowserComputeSize(
            tx,
            a.projectID,
            "browser",
            installation,
            await maxOomForAttempt(tx, scope.attemptID),
          );
          const reserved = await admitComputeIn(tx, a.projectID, allocated, { burstable: true });
          const actorName = `browser-${scope.id.replaceAll("-", "")}`;
          await tx.execute(expression`
            UPDATE kabiro.browser_session
            SET atespace=${a.atespace}, actor_name=${actorName},
                cpu_milli=${allocated.cpuMilli}, memory_mib=${allocated.memoryMiB},
                reserved_cpu_milli=${reserved.cpuMilli}, reserved_memory_mib=${reserved.memoryMiB},
                updated_at=clock_timestamp()
            WHERE id=${scope.id}`);
          await notifyRuntimeAttemptById(tx, scope.attemptID);
          return { atespace: a.atespace, actorName, resources: allocated, parent: a };
        });

        try {
          const client = await launchActorAndConnect({
            scope,
            atespace: prepared.atespace,
            actorName: prepared.actorName,
            parentActorUID: prepared.parent.uid,
            workerSelector: prepared.parent.actorSelector,
            installation: selected,
            resources: prepared.resources,
            apps: prepared.parent.apps,
            signal,
            verifyRunning: true,
            allowInspect: true,
          });
          connections.set(scope.id, {
            scope: { ...scope },
            actorName: prepared.actorName,
            client,
          });
        } catch (cause) {
          const [check] = await database.db.execute<{ connected: boolean }>(
            expression`SELECT connected FROM kabiro.browser_session WHERE id=${scope.id}`,
          );
          if (check?.connected)
            await closeNativeSession(scope.attemptID, scope.id).catch(
              reportFailure("Native Browser cleanup after failed connect failed", {
                attemptId: scope.attemptID,
                sessionId: scope.id,
              }),
            );
          throw cause;
        }
      }),
    async operation(scope: BrowserExecutionScope, operation: SubstrateBrowserOperation) {
      const live = connections.get(scope.id);
      if (!live)
        throw new RuntimeParentOperationError(
          operation.action,
          "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
        );
      try {
        return await live.client.operation(operation);
      } catch (cause) {
        if (cause instanceof SubstrateBrowserOperationError)
          throw new RuntimeParentOperationError(cause.action, cause.message);
        throw cause;
      }
    },
    openVnc(
      sessionId: string,
      opts: { onData: (chunk: Uint8Array) => void; onClose: (reason?: string) => void },
    ) {
      const live = connections.get(sessionId);
      if (!live) throw new Error("Virtual desktop session is not currently active");
      return live.client.openVncStream(opts);
    },
    findLiveSessionForAttempt(attemptId: string) {
      const sessionId = previewSessions.get(attemptId);
      if (sessionId && connections.has(sessionId)) return sessionId;
      for (const [id, c] of connections) if (c.scope.attemptID === attemptId) return id;
      return undefined;
    },
    async ensurePreviewDesktop(attemptID: string, userID: string) {
      const existing = this.findLiveSessionForAttempt(attemptID);
      if (existing) return existing;
      const [row] = await database.db.execute<{ workspaceId: string | null }>(
        expression`SELECT workspace_id AS "workspaceId" FROM kabiro.runtime_attempt WHERE id=${attemptID}`,
      );
      return trackNativeOperation(
        withRuntimeSingleflight(`preview-desktop:${row?.workspaceId ?? attemptID}`, () => {
          const live = this.findLiveSessionForAttempt(attemptID);
          return live ? Promise.resolve(live) : createPreviewDesktop(attemptID, userID);
        }),
      );
    },
    async closePreviewDesktop(attemptID: string) {
      const sessionId = previewSessions.get(attemptID);
      if (!sessionId) return;
      previewSessions.delete(attemptID);
      dropConnection(sessionId);
      await closeNativeSession(attemptID, sessionId);
    },
    async reconcilePreviewDesktops() {
      const rows = await database.db.execute<{ id: string; attemptID: string }>(expression`
        SELECT id, runtime_attempt_id AS "attemptID" FROM kabiro.browser_session
        WHERE kind='preview' AND actor_name IS NOT NULL AND cleaned_at IS NULL`);
      await runBounded(rows, 8, async (row) => {
        if (connections.has(row.id)) return;
        await closeNativeSession(row.attemptID, row.id).catch(
          reportFailure("Preview Desktop reconciliation skipped an attempt", {
            attemptId: row.attemptID,
          }),
        );
      });
    },
    close(scope: BrowserExecutionScope) {
      dropConnection(scope.id);
      return locked(scope.id, () =>
        closeNativeSession(scope.attemptID, scope.id, { throwOnIncomplete: true }),
      );
    },
  };
}
