import { createHmac } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { WorkspaceSpec } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { resolveActorEgressRules } from "#domain/runtime";
import { systemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources } from "#domain/usage";
import { timingSafeEqualString } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import { appRuntimeSocketContext, type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { ensureAndResumeActor } from "./substrate";
import {
  connectSubstrateBrowser,
  createBrowserHttpObserver,
  type SubstrateBrowserInstallation,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
  substrateBrowserInstallationSchema,
} from "./substrate-browser-relay";
import {
  cachedPersistentControl,
  deleteNativeActorAndTemplate,
  type SubstrateInstallationConfiguration,
  substrateBrowserResources,
  trackNativeOperation,
} from "./substrate-config";
import { SUBSTRATE_CONTROL_DEFAULTS, type SubstrateControl } from "./substrate-control";
import {
  buildAppChannels,
  renderSubstrateBrowserTemplate,
  substrateActorSelector,
  substrateBootstrapCA,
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
      attemptID: string;
      token: string;
      actorName: string;
      apps: BrowserAppSpec[];
      observer: ReturnType<typeof createBrowserHttpObserver>;
      client: LiveClient;
    }
  >();
  const provisionedActors = new Map<
    string,
    { atespace: string; actorName: string; attemptID: string; connected: boolean }
  >();
  const closedSessionIDs = new Set<string>();
  const markSessionClosed = (id: string) => {
    closedSessionIDs.add(id);
    if (closedSessionIDs.size > 512) {
      const oldest = closedSessionIDs.values().next().value;
      if (oldest !== undefined) closedSessionIDs.delete(oldest);
    }
  };
  const control = options.call ?? cachedPersistentControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v2:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));

  async function closeNativeSession(
    attemptID: string,
    sessionId: string,
    throwOnIncomplete = false,
  ) {
    markSessionClosed(sessionId);
    const provisioned = provisionedActors.get(sessionId);
    if (!provisioned || provisioned.attemptID !== attemptID) return;
    const completed = [...connections.values()].some((c) => c.actorName === provisioned.actorName)
      ? false
      : await deleteNativeActorAndTemplate(control, {
          atespace: provisioned.atespace,
          actorName: provisioned.actorName,
        });
    if (completed) {
      provisionedActors.delete(sessionId);
      await notifyRuntimeAttemptById(database.db, attemptID);
    } else if (throwOnIncomplete)
      throw new Error("Native Browser resource deletion did not complete");
  }

  async function prepareSessionBinding(tx: DbExecutor, scope: BrowserExecutionScope) {
    if (closedSessionIDs.has(scope.id) || provisionedActors.get(scope.id)?.connected)
      throw new Error("Native Browser session cannot be reconnected after disconnect");
    const [a] = await tx.execute<{
      id: string;
      kind: string;
      atespace: string;
      projectID: string;
      uid: string | null;
      spec: WorkspaceSpec | null;
    }>(expression`
      SELECT id, kind, atespace, project_id AS "projectID", actor_uid AS uid, spec
      FROM kabiro.workspace WHERE id = ${scope.attemptID} AND state = 'ready'`);
    const parsed = a?.uid ? systemContract.safeParse(a.spec?.systemContract) : undefined;
    const apps = parsed?.success ? buildAppChannels(parsed.data) : undefined;
    if (!a?.uid || !apps || a.kind === "staging")
      throw new Error("Native Browser requires its confirmed Workspace Actor");
    if (!apps.every((app) => hub.hasAppChannel(scope.attemptID, app.name)))
      throw new Error("Native Browser requires the current declared App channels");
    const { effective } = await policyIn(tx, a.projectID);
    const resources: ComputeSize =
      effective.computeTier !== "small"
        ? computeTierResources(effective.computeTier, "browser")
        : (installation.browserResources ?? substrateBrowserResources);
    await admitComputeIn(tx, a.projectID);
    const actorName = `browser-${scope.id.replaceAll("-", "")}`;
    provisionedActors.set(scope.id, {
      atespace: a.atespace,
      actorName,
      attemptID: scope.attemptID,
      connected: false,
    });
    await notifyRuntimeAttemptById(tx, scope.attemptID);
    return {
      atespace: a.atespace,
      actorName,
      resources,
      apps,
      actorSelector:
        a.spec?.workerSelector ??
        installation.workerSelector ??
        substrateActorSelector(secret, scope.attemptID),
    };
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

  const resolveTransport = () => {
    const e = process.env;
    return substrateBrowserInstallationSchema.parse(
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
  };

  return {
    prepare: (scope: BrowserExecutionScope, signal?: AbortSignal) =>
      locked(scope.id, async () => {
        if (connections.has(scope.id)) return;
        signal?.throwIfAborted();
        const { image, ...transport } = resolveTransport();
        const { atespace, actorName, resources, apps, actorSelector } =
          await database.db.transaction((tx) => prepareSessionBinding(tx, scope));
        try {
          const observer = createBrowserHttpObserver(apps);
          const sessionToken = token(scope.id);
          const connectorParsed = new URL(installation.connectorURL);
          const appProxyOrigin = `${connectorParsed.protocol === "ws:" ? "http:" : "https:"}//${connectorParsed.host}`;
          const appProxyUrl = `${appProxyOrigin}/internal/browser-app/${scope.id}`;
          const kabiroCA = substrateBootstrapCA(installation.kabiroCAFile);
          const actor = await ensureAndResumeActor({
            control,
            ref: { atespace, name: actorName },
            workerSelector: actorSelector,
            signal,
            template: renderSubstrateBrowserTemplate({
              atespace,
              actorName,
              image,
              workerSelector: actorSelector,
              resources,
              runtimeAttemptId: scope.attemptID,
              generation: scope.generation,
              ...wireScope(scope),
              token: sessionToken,
              appProxyUrl,
              ...(kabiroCA ? { kabiroCA } : {}),
              apps,
            }),
          });
          await control.ensureActorEgressPolicy(
            { atespace, name: actorName },
            resolveActorEgressRules({
              connectorHost: connectorParsed.hostname,
              connectorPort: Number(
                connectorParsed.port || (connectorParsed.protocol === "ws:" ? 80 : 443),
              ),
              egressHosts: [],
              isolated: true,
            }),
            { signal },
          );
          const tracked = provisionedActors.get(scope.id);
          if (tracked) tracked.connected = true;
          const client = await connect(
            {
              ...transport,
              atespace,
              actorName,
              actorUID: actor.metadata.uid,
              runtimeAttemptId: scope.attemptID,
              generation: scope.generation,
              scope: wireScope(scope),
              token: sessionToken,
              apps: apps.map((app) => app.name),
            },
            signal,
          );
          connections.set(scope.id, {
            attemptID: scope.attemptID,
            token: sessionToken,
            actorName,
            apps,
            observer,
            client,
          });
        } catch (cause) {
          if (provisionedActors.has(scope.id))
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
    async proxyApp(request: Request, sessionId: string, app: string, path: string) {
      const live = connections.get(sessionId);
      const supplied = request.headers.get("x-kabiro-browser-token");
      if (!live || !timingSafeEqualString(supplied, live.token))
        return new Response("Forbidden", { status: 403 });
      if (!live.apps.some((v) => v.name === app)) return new Response("Forbidden", { status: 403 });
      const res = await hub.requestBrowserApp(live.attemptID, app, request, path);
      live.observer.observe(app, request, path, res);
      return res;
    },
    socketData(request: Request, sessionId: string, app: string, path: string) {
      const live = connections.get(sessionId);
      const supplied = request.headers.get("x-kabiro-browser-token");
      if (!live || !timingSafeEqualString(supplied, live.token)) return null;
      if (!live.apps.some((v) => v.name === app)) return null;
      const socketCtx = appRuntimeSocketContext(request, path, false);
      return {
        ...(socketCtx.protocol
          ? { headers: { "sec-websocket-protocol": socketCtx.protocol } }
          : {}),
        data: {
          kind: "browser" as const,
          attemptID: live.attemptID,
          channel: app,
          path,
          ...socketCtx,
        },
      };
    },
    close(scope: BrowserExecutionScope) {
      connections.get(scope.id)?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeNativeSession(scope.attemptID, scope.id, true));
    },
  };
}
