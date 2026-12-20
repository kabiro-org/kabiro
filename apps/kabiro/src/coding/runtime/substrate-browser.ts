import { createHmac } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { RuntimeAttemptSpec } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { systemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources } from "#domain/usage";
import {
  connectSubstrateBrowser,
  createBrowserHttpObserver,
  type SubstrateBrowserInstallation,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
  substrateBrowserInstallationSchema,
} from "#runtime-kubernetes/substrate-browser-client";
import {
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
} from "#runtime-kubernetes/substrate-control";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { ensureAndResumeActor } from "./substrate";
import {
  cachedPersistentControl,
  deleteNativeActorAndTemplate,
  type SubstrateInstallationConfiguration,
  substrateBrowserResources,
  trackNativeOperation,
} from "./substrate-config";
import {
  buildAppChannels,
  renderSubstrateBrowserTemplate,
  substrateActorSelector,
} from "./substrate-template";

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
type LiveClient = Awaited<ReturnType<typeof connectSubstrateBrowser>>;
type BrowserHttpObserver = ReturnType<typeof createBrowserHttpObserver>;

const wireScope = ({ id, turnID, agentSessionID, ownerID }: BrowserExecutionScope) => ({
  sessionId: id,
  turnId: turnID,
  agentSessionId: agentSessionID,
  ownerId: ownerID,
});

const assertDeclaredApp = (apps: readonly BrowserAppSpec[], app: string) => {
  if (!apps.some((v) => v.name === app)) throw new Error("Native Browser App is not declared");
};

export function createSubstrateBrowsers(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  installation: SubstrateInstallationConfiguration,
  options: {
    browser?: SubstrateBrowserInstallation;
    call?: SubstrateControl;
    connect?: typeof connectSubstrateBrowser;
  } = {},
) {
  const connections = new Map<
    string,
    {
      scope: BrowserExecutionScope;
      actorName: string;
      apps: BrowserAppSpec[];
      observer: BrowserHttpObserver;
      client: LiveClient;
    }
  >();
  const control = options.call ?? cachedPersistentControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));

  async function closeNativeSession(
    attemptID: string,
    sessionId: string,
    opts?: { throwOnIncomplete?: boolean },
  ) {
    const [row] = await database.db.execute<{
      atespace: string | null;
      actorName: string | null;
      cleaned: boolean;
    }>(expression`
      SELECT atespace, actor_name AS "actorName", cleaned_at IS NOT NULL AS cleaned
      FROM kabiro.browser_session WHERE id=${sessionId} AND runtime_attempt_id=${attemptID} LIMIT 1`);
    if (!row || row.cleaned) return;
    const completed =
      !row.atespace || !row.actorName
        ? true
        : [...connections.values()].some((c) => c.actorName === row.actorName)
          ? false
          : await deleteNativeActorAndTemplate(control, {
              atespace: row.atespace,
              actorName: row.actorName,
            });
    if (completed) {
      await database.db.execute(expression`
        UPDATE kabiro.browser_session SET state='closed', cleaned_at=clock_timestamp(), updated_at=clock_timestamp()
        WHERE id=${sessionId} AND runtime_attempt_id=${attemptID}`);
      await notifyRuntimeAttemptById(database.db, attemptID);
    } else if (opts?.throwOnIncomplete)
      throw new Error("Native Browser resource deletion did not complete");
  }

  async function prepareSessionBinding(tx: DbExecutor, scope: BrowserExecutionScope) {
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
    const [a] = await tx.execute<{
      id: string;
      workspaceId: string | null;
      generation: number;
      atespace: string;
      projectID: string;
      uid: string | null;
      spec: RuntimeAttemptSpec | null;
    }>(expression`SELECT id, workspace_id AS "workspaceId", generation::int AS generation, atespace,
        project_id AS "projectID", actor_uid AS uid, spec
      FROM kabiro.runtime_attempt WHERE id=${scope.attemptID} AND state='ready'`);
    const parsed = a?.uid ? systemContract.safeParse(a.spec?.systemContract) : undefined;
    const apps = parsed?.success ? buildAppChannels(parsed.data) : undefined;
    if (!a?.uid || !apps || a.generation !== scope.generation || !a.workspaceId)
      throw new Error("Native Browser requires its confirmed Workspace Actor");
    if (!apps.every((app) => hub.hasAppChannel(scope.attemptID, app.name)))
      throw new Error("Native Browser requires the current declared App channels");
    const parent = {
      ...a,
      actorSelector:
        a.spec?.workerSelector ??
        installation.workerSelector ??
        substrateActorSelector(secret, scope.attemptID),
      apps,
    };
    if (session.atespace && session.actorName && session.cpuMilli && session.memoryMiB)
      return {
        atespace: session.atespace,
        actorName: session.actorName,
        resources: { cpuMilli: session.cpuMilli, memoryMiB: session.memoryMiB },
        parent,
      };
    const { effective } = await policyIn(tx, a.projectID);
    const allocated: ComputeSize =
      effective.computeTier !== "small"
        ? computeTierResources(effective.computeTier, "browser")
        : (installation.browserResources ?? substrateBrowserResources);
    await admitComputeIn(tx, a.projectID);
    const actorName = `browser-${scope.id.replaceAll("-", "")}`;
    await tx.execute(expression`
      UPDATE kabiro.browser_session
      SET atespace=${a.atespace}, actor_name=${actorName}, cpu_milli=${allocated.cpuMilli},
          memory_mib=${allocated.memoryMiB}, updated_at=clock_timestamp()
      WHERE id=${scope.id}`);
    await notifyRuntimeAttemptById(tx, scope.attemptID);
    return { atespace: a.atespace, actorName, resources: allocated, parent };
  }

  const requireLive = (scope: BrowserExecutionScope, action: string) => {
    const live = connections.get(scope.id);
    if (!live)
      throw new RuntimeParentOperationError(
        action,
        "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
      );
    return live;
  };

  return {
    prepare: (scope: BrowserExecutionScope, signal?: AbortSignal) =>
      locked(scope.id, async () => {
        if (connections.has(scope.id)) return;
        signal?.throwIfAborted();
        const e = process.env;
        const selected = substrateBrowserInstallationSchema.parse(
          options.browser ?? {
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
          },
        );
        const prepared = await database.db.transaction((tx) => prepareSessionBinding(tx, scope));
        try {
          const { image, ...transport } = selected;
          const { atespace, actorName, resources, parent } = prepared;
          const observer = createBrowserHttpObserver(parent.apps);
          const actor = await ensureAndResumeActor({
            control,
            ref: { atespace, name: actorName },
            template: renderSubstrateBrowserTemplate({
              atespace,
              actorName,
              image,
              workerSelector: parent.actorSelector,
              resources,
              runtimeAttemptId: scope.attemptID,
              generation: scope.generation,
              ...wireScope(scope),
              token: token(scope.id),
              apps: parent.apps,
            }),
            workerSelector: parent.actorSelector,
            signal,
          });
          await database.db.execute(expression`
            UPDATE kabiro.browser_session SET connected=true, updated_at=clock_timestamp()
            WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID}`);
          const client = await connect(
            {
              ...transport,
              atespace,
              actorName,
              actorUID: actor.metadata.uid,
              runtimeAttemptId: scope.attemptID,
              generation: scope.generation,
              scope: wireScope(scope),
              token: token(scope.id),
              apps: parent.apps.map((app) => app.name),
            },
            {
              async openAppSocket(app, req, path) {
                assertDeclaredApp(parent.apps, app);
                req.signal.throwIfAborted();
                return hub.openBrowserAppSocket(scope.attemptID, app, req, path);
              },
              async requestApp(app, req, path) {
                assertDeclaredApp(parent.apps, app);
                req.signal.throwIfAborted();
                const res = await hub.requestBrowserApp(scope.attemptID, app, req, path);
                observer.observe(app, req, path, res);
                return res;
              },
            },
            signal,
          );
          connections.set(scope.id, {
            scope: { ...scope },
            actorName,
            apps: parent.apps,
            observer,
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
    async operation(
      scope: BrowserExecutionScope,
      operation: SubstrateBrowserOperation,
      signal?: AbortSignal,
    ) {
      const live = requireLive(scope, operation.action);
      try {
        return await live.client.operation(operation, signal);
      } catch (cause) {
        if (cause instanceof SubstrateBrowserOperationError)
          throw new RuntimeParentOperationError(cause.action, cause.message);
        throw cause;
      }
    },
    openRecordingStream: (scope: BrowserExecutionScope, maxBytes: number, signal?: AbortSignal) =>
      requireLive(scope, "browser-recording-download").client.openRecordingStream(maxBytes, signal),
    downloadRecording: (scope: BrowserExecutionScope, maxBytes: number, signal?: AbortSignal) =>
      requireLive(scope, "browser-recording-download").client.downloadRecording(maxBytes, signal),
    httpObservations(scope: BrowserExecutionScope, app: string, after: number) {
      const live = requireLive(scope, "browser-http-observations");
      assertDeclaredApp(live.apps, app);
      return live.observer.page(app, after);
    },
    async inspect(scope: BrowserExecutionScope, app: string, signal?: AbortSignal) {
      const live = requireLive(scope, "browser-inspection");
      assertDeclaredApp(live.apps, app);
      signal?.throwIfAborted();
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
      signal?.throwIfAborted();
      const ctx = buildBrowserResultInput.shape.structuredContent
        .unwrap()
        .parse(JSON.parse(res.data ?? ""));
      if (ctx.sessionId !== scope.id || ctx.app !== app)
        throw new Error("Native Browser Source observation changed execution scope");
      return ctx;
    },
    close(scope: BrowserExecutionScope) {
      connections.get(scope.id)?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () =>
        closeNativeSession(scope.attemptID, scope.id, { throwOnIncomplete: true }),
      );
    },
  };
}
