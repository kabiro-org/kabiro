import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { workspace } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { RuntimeParentOperationError, resolveActorEgressRules } from "#domain/runtime";
import { type ComputeSize, computeTierResources } from "#domain/usage";
import { timingSafeEqualString } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import { appRuntimeSocketContext, type RuntimeHub } from "./hub";
import {
  connectSubstrateBrowser,
  createBrowserHttpObserver,
  type SubstrateBrowserOperation,
} from "./substrate-browser-relay";
import {
  cachedPersistentControl,
  deleteNativeActorAndTemplate,
  type SubstrateBrowserInstallation,
  type SubstrateInstallationConfiguration,
  substrateBrowserInstallationSchema,
  substrateBrowserResources,
  trackNativeOperation,
} from "./substrate-config";
import { SUBSTRATE_CONTROL_DEFAULTS, type SubstrateControl } from "./substrate-control";
import {
  buildAppChannels,
  parseSpecSystemContract,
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
  generation?: number | undefined;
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
    { atespace: string; actorName: string; attemptID: string }
  >();
  const control = options.call ?? cachedPersistentControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v2:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));

  const requireLive = (scope: BrowserExecutionScope, action: string, app?: string) => {
    const live = connections.get(scope.id);
    if (!live)
      throw new RuntimeParentOperationError(
        action,
        "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
      );
    if (app && !live.apps.some((v) => v.name === app))
      throw new Error("Native Browser App is not declared");
    return live;
  };

  const authorizeLive = (request: Request, sessionId: string, app: string) => {
    const live = connections.get(sessionId);
    const supplied = request.headers.get("x-kabiro-browser-token");
    return live &&
      timingSafeEqualString(supplied, live.token) &&
      live.apps.some((v) => v.name === app)
      ? live
      : null;
  };

  async function closeNativeSession(
    attemptID: string,
    sessionId: string,
    throwOnIncomplete = false,
  ) {
    const provisioned = provisionedActors.get(sessionId);
    if (!provisioned || provisioned.attemptID !== attemptID) return;
    const completed = ![...connections.values()].some((c) => c.actorName === provisioned.actorName)
      ? await deleteNativeActorAndTemplate(control, {
          atespace: provisioned.atespace,
          actorName: provisioned.actorName,
        })
      : false;
    if (completed) {
      provisionedActors.delete(sessionId);
      await notifyRuntimeAttemptById(database.db, attemptID);
    } else if (throwOnIncomplete)
      throw new Error("Native Browser resource deletion did not complete");
  }

  async function prepareSessionBinding(tx: DbExecutor, scope: BrowserExecutionScope) {
    const [a] = await tx
      .select({
        id: workspace.id,
        kind: workspace.kind,
        atespace: workspace.atespace,
        projectID: workspace.projectId,
        uid: workspace.actorUid,
        spec: workspace.spec,
      })
      .from(workspace)
      .where(and(eq(workspace.id, scope.attemptID), eq(workspace.state, "ready")));
    const contract = a?.uid ? parseSpecSystemContract(a.spec?.systemContract) : null;
    const apps = contract ? buildAppChannels(contract) : undefined;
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
          const observer = createBrowserHttpObserver();
          const sessionToken = token(scope.id);
          const connectorParsed = new URL(installation.connectorURL);
          const kabiroCA = substrateBootstrapCA(installation.kabiroCAFile);
          const ref = { atespace, name: actorName };
          await control.ensureActorTemplateExists(
            renderSubstrateBrowserTemplate({
              atespace,
              actorName,
              image,
              workerSelector: actorSelector,
              resources,
              runtimeAttemptId: scope.attemptID,
              ...wireScope(scope),
              token: sessionToken,
              appProxyUrl: `${connectorParsed.origin}/internal/browser-app/${scope.id}`,
              ...(kabiroCA ? { kabiroCA } : {}),
              apps,
            }),
            { signal },
          );
          const created = await control.ensureActor(
            ref,
            { metadata: ref, actorTemplate: ref, workerSelector: { matchLabels: actorSelector } },
            { signal },
          );
          if (!created.metadata.uid) throw new Error("Native Actor UID is missing");
          const actor =
            (await control.resumeActor(ref, { signal })) ??
            (await control.getActor(ref, { signal }));
          if (actor?.status.state !== "ACTOR_STATE_RUNNING")
            throw new Error("Native Actor did not enter running state");
          await control.ensureActorEgressPolicy(
            ref,
            resolveActorEgressRules({
              connectorHost: connectorParsed.hostname,
              connectorPort: Number(connectorParsed.port || 443),
              egressHosts: [],
              isolated: true,
            }),
            { signal },
          );
          const client = await connect(
            {
              ...transport,
              atespace,
              actorName,
              actorUID: actor.metadata.uid,
              runtimeAttemptId: scope.attemptID,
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
    operation: (
      scope: BrowserExecutionScope,
      operation: SubstrateBrowserOperation,
      signal?: AbortSignal,
    ) => requireLive(scope, operation.action).client.operation(operation, signal),
    openRecordingStream: (scope: BrowserExecutionScope, maxBytes: number, signal?: AbortSignal) =>
      requireLive(scope, "browser-recording-download").client.openRecordingStream(maxBytes, signal),
    downloadRecording: (scope: BrowserExecutionScope, maxBytes: number, signal?: AbortSignal) =>
      requireLive(scope, "browser-recording-download").client.downloadRecording(maxBytes, signal),
    httpObservations: (scope: BrowserExecutionScope, app: string, after: number) =>
      requireLive(scope, "browser-http-observations", app).observer.page(app, after),
    async inspect(scope: BrowserExecutionScope, app: string, signal?: AbortSignal) {
      requireLive(scope, "browser-inspection", app);
      signal?.throwIfAborted();
      const res = await hub.parentOperation(scope.attemptID, {
        operationId: crypto.randomUUID(),
        action: "browser-inspection",
        runtimeAttemptId: scope.attemptID,
        data: JSON.stringify({
          ...wireScope(scope),
          expiresAt: new Date(Date.now() + 25_000).toISOString(),
          call: { name: "browser-inspection", arguments: { app } },
        }),
      });
      signal?.throwIfAborted();
      return buildBrowserResultInput.shape.structuredContent
        .unwrap()
        .parse(JSON.parse(res.data ?? ""));
    },
    async proxyApp(request: Request, sessionId: string, app: string, path: string) {
      const live = authorizeLive(request, sessionId, app);
      if (!live) return new Response("Forbidden", { status: 403 });
      const res = await hub.requestBrowserApp(live.attemptID, app, request, path);
      live.observer.observe(app, request, path, res);
      return res;
    },
    socketData(request: Request, sessionId: string, app: string, path: string) {
      const live = authorizeLive(request, sessionId, app);
      if (!live) return null;
      const socketCtx = appRuntimeSocketContext(request, path, false);
      return {
        ...(socketCtx.protocol
          ? { headers: { "sec-websocket-protocol": socketCtx.protocol } }
          : {}),
        data: { attemptID: live.attemptID, channel: app, path, ...socketCtx },
      };
    },
    close(scope: BrowserExecutionScope) {
      connections.get(scope.id)?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeNativeSession(scope.attemptID, scope.id, true));
    },
  };
}
