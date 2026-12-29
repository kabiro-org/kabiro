import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { workspace } from "#db/schema";
import type { BuildBrowserResult } from "#domain/agent-execution";
import { RuntimeParentOperationError, resolveActorEgressRules } from "#domain/runtime";
import { computeTierResources } from "#domain/usage";
import { timingSafeEqualString } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { waitAbortable } from "../../shared/event-stream";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import { createNativeActorLifecycle } from "./actor-lifecycle";
import { postActorOperation, resolveRouterEndpoint } from "./app-headers";
import { appRuntimeSocketContext, type RuntimeHub } from "./hub";
import {
  cachedPersistentControl,
  type SubstrateBrowserInstallation,
  type SubstrateInstallationConfiguration,
  substrateBrowserInstallationSchema,
  trackNativeOperation,
} from "./substrate-config";
import {
  PASSIVE_RPC_TIMEOUT_MS,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
} from "./substrate-control";
import {
  buildAppChannels,
  parseSpecSystemContract,
  renderSubstrateBrowserTemplate,
  substrateActorSelector,
  substrateBootstrapCA,
  substrateBrowserResources,
} from "./substrate-template";

const CONNECT_RETRY_DELAYS_MS = [50, 100, 200, 500] as const;
const [HTTP_HISTORY_SIZE, HTTP_PAGE_SIZE, HTTP_PAGE_MAX_BYTES] = [64, 8, 24 << 10];
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const HTTP_LIMITS_NOTICE =
  "Ephemeral proxied HTTP responses only. Counts and metadata exclude cookie values, credentials, and bodies. Truncated history is unknown.";

type BrowserHttpObservation = {
  sequence: number;
  observedAt: string;
  app: string;
  method: string;
  path: string;
  status: number;
  contentType: string | null;
  setCookieCount: number;
  corsOrigin: string | null;
};

export type SubstrateBrowserConfiguration = {
  routerURL: string;
  caFile: string;
  credentialFile: string;
  atespace: string;
  actorName: string;
  actorUID: string;
  sessionId: string;
  token: string;
};

type SubstrateBrowserOperation = {
  operationId: string;
  action: string;
  runtimeAttemptId: string;
  data: string;
};

type BrowserExecutionScope = {
  id: string;
  turnID: string;
  attemptID: string;
  agentSessionID: string;
  ownerID: string;
};

const wireScope = ({ id, turnID, agentSessionID, ownerID }: BrowserExecutionScope) => ({
  sessionId: id,
  turnId: turnID,
  agentSessionId: agentSessionID,
  ownerId: ownerID,
});

export function createBrowserHttpObserver() {
  let sequence = 0;
  const ring: BrowserHttpObservation[] = [];
  return {
    observe(app: string, request: Request, rawPath: string, response: Response) {
      const path = rawPath.split(/[?#]/, 1)[0] || "/";
      const ct = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || null;
      const acao = response.headers.get("access-control-allow-origin")?.trim() || null;
      const corsOrigin = !acao
        ? null
        : acao === "*" || acao === "null" || /^https?:\/\/[^,\s]+$/.test(acao)
          ? acao.slice(0, 128)
          : "redacted-or-invalid";
      if (ring.length >= HTTP_HISTORY_SIZE) ring.shift();
      ring.push({
        sequence: ++sequence,
        observedAt: new Date().toISOString(),
        app,
        method: ALLOWED_HTTP_METHODS.has(request.method) ? request.method : "OTHER",
        path:
          path.length > 512 || !path.startsWith("/") || /[\r\n\0]/.test(path)
            ? "[omitted invalid or oversized path]"
            : path,
        status: response.status,
        contentType: ct ? ct.slice(0, 128) : null,
        setCookieCount: response.headers.getSetCookie().length,
        corsOrigin,
      });
    },
    page(app: string, after: number) {
      const oldest = ring[0]?.sequence ?? sequence + 1;
      const matching = ring.filter((o) => o.app === app && o.sequence > after);
      const observations: BrowserHttpObservation[] = [];
      let bytes = 0;
      for (const item of matching) {
        if (observations.length >= HTTP_PAGE_SIZE) break;
        const size = Buffer.byteLength(JSON.stringify(item));
        if (observations.length > 0 && bytes + size > HTTP_PAGE_MAX_BYTES) break;
        observations.push(item);
        bytes += size;
      }
      return {
        observations,
        nextAfter: observations.at(-1)?.sequence ?? after,
        historyTruncated: after > 0 && after + 1 < oldest,
        more: matching.length > observations.length,
        limits: HTTP_LIMITS_NOTICE,
      };
    },
  };
}

export async function connectSubstrateBrowser(
  config: SubstrateBrowserConfiguration,
  signal?: AbortSignal,
) {
  const { baseURL, tls, targetActor } = await resolveRouterEndpoint(config, config);
  const authHeaders = {
    "ate-target-actor": targetActor,
    Authorization: `Bearer ${config.token}`,
  };
  const sessionAbort = new AbortController();
  let closed = false;
  const callSignalFor = (timeoutMS: number, callSignal?: AbortSignal) =>
    AbortSignal.any([
      sessionAbort.signal,
      AbortSignal.timeout(timeoutMS),
      ...(callSignal ? [callSignal] : []),
    ]);
  const callActor = (
    path: string,
    timeoutMS: number,
    init: RequestInit = {},
    callSignal?: AbortSignal,
  ) => {
    if (closed)
      throw new Error("Native Browser connection ended; do not replay unknown operations");
    return fetch(`${baseURL}${path}`, {
      ...init,
      headers: { ...authHeaders, ...(init.headers as Record<string, string> | undefined) },
      tls,
      signal: callSignalFor(timeoutMS, callSignal),
    });
  };

  for (let attempt = 1; ; attempt++) {
    try {
      const readyRes = await fetch(`${baseURL}/readyz`, {
        headers: { "ate-target-actor": targetActor },
        tls,
        signal: callSignalFor(10_000, signal),
      });
      await readyRes.body?.cancel().catch(() => {});
      if (readyRes.ok) break;
      if (attempt >= 5) throw new Error(`Native Browser readiness failed (${readyRes.status})`);
    } catch (cause) {
      if (signal?.aborted || attempt >= 5) throw cause;
    }
    const delay = CONNECT_RETRY_DELAYS_MS[Math.min(attempt - 1, 3)] ?? 500;
    await (signal ? waitAbortable(signal, delay) : Bun.sleep(delay));
    signal?.throwIfAborted();
  }

  return {
    async operation(operation: SubstrateBrowserOperation, callSignal?: AbortSignal) {
      if (closed)
        throw new Error("Native Browser connection ended; do not replay unknown operations");
      const res = await postActorOperation(
        { baseURL, headers: authHeaders, tls },
        operation,
        callSignalFor(operation.action === "browser-call" ? 60_000 : 45_000, callSignal),
        "Native Browser operation was not confirmed; do not replay it",
      );
      return res.data === undefined ? {} : { data: res.data };
    },
    async openRecordingStream(maxBytes: number, callSignal?: AbortSignal) {
      const response = await callActor("/recording", 45_000, {}, callSignal);
      if (!response.ok || !response.body)
        throw new Error("Native Browser recording download is unavailable");
      const rawLen = response.headers.get("content-length");
      const contentLength =
        rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : undefined;
      if (contentLength !== undefined && contentLength > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error("Native Browser recording exceeds its bound");
      }
      return { body: response.body, contentLength };
    },
    close() {
      if (closed) return;
      closed = true;
      sessionAbort.abort(new Error("Native Browser session closed"));
    },
  };
}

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
      apps: ReturnType<typeof buildAppChannels>;
      observer: ReturnType<typeof createBrowserHttpObserver>;
      client: Awaited<ReturnType<typeof connectSubstrateBrowser>>;
    }
  >();
  const provisionedActors = new Map<
    string,
    { atespace: string; actorName: string; attemptID: string }
  >();
  const control = options.call ?? cachedPersistentControl(installation.connection);
  const actors = createNativeActorLifecycle(control, control, installation);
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
    return live &&
      timingSafeEqualString(request.headers.get("x-kabiro-browser-token"), live.token) &&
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
    if (provisioned && provisioned.attemptID !== attemptID) return;
    const [row] = provisioned
      ? []
      : await database.db
          .select({ atespace: workspace.atespace })
          .from(workspace)
          .where(eq(workspace.id, attemptID));
    const atespace = provisioned?.atespace ?? row?.atespace;
    if (!atespace) return;
    const target = {
      atespace,
      name: provisioned?.actorName ?? `browser-${sessionId.replaceAll("-", "")}`,
    };
    const inUse = [...connections.values()].some((c) => c.actorName === target.name);
    const completed = !inUse && (await actors.destroy(target, true));
    if (completed) {
      provisionedActors.delete(sessionId);
      await notifyRuntimeAttemptById(database.db, attemptID);
    } else if (throwOnIncomplete)
      throw new Error("Native Browser resource deletion did not complete");
  }

  async function recover(attemptID?: string) {
    const rows = await database.db
      .selectDistinct({ atespace: workspace.atespace })
      .from(workspace)
      .where(attemptID ? eq(workspace.id, attemptID) : undefined);
    const signal = AbortSignal.timeout(PASSIVE_RPC_TIMEOUT_MS);
    const targets: Array<{ atespace: string; name: string }> = [];
    await runBounded(rows, 4, async ({ atespace }) => {
      const listed = await control.listActors(atespace, {
        signal,
        timeoutMs: PASSIVE_RPC_TIMEOUT_MS,
      });
      targets.push(
        ...listed
          .filter((actor) => /^browser-[a-f0-9]{32}$/.test(actor.metadata.name))
          .map((actor) => ({ atespace, name: actor.metadata.name })),
      );
    });
    await runBounded(targets, 4, async ({ atespace, name }) => {
      const sessionId = name
        .slice("browser-".length)
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
      await locked(sessionId, async () => {
        if ([...connections.values()].some((connection) => connection.actorName === name)) return;
        await actors.destroy({ atespace, name }, true);
        provisionedActors.delete(sessionId);
      });
    });
  }

  async function prepareSessionBinding(tx: DbExecutor, scope: BrowserExecutionScope) {
    const [a] = await tx
      .select({
        kind: workspace.kind,
        atespace: workspace.atespace,
        projectID: workspace.projectId,
        uid: workspace.actorUid,
        spec: workspace.spec,
      })
      .from(workspace)
      .where(eq(workspace.id, scope.attemptID));
    const contract = a?.uid ? parseSpecSystemContract(a.spec?.systemContract) : null;
    const apps = contract ? buildAppChannels(contract) : undefined;
    if (!a?.uid || !apps || a.kind === "staging")
      throw new Error("Native Browser requires its confirmed Workspace Actor");
    if (!apps.every((app) => hub.hasAppChannel(scope.attemptID, app.name)))
      throw new Error("Native Browser requires the current declared App channels");
    const { effective } = await policyIn(tx, a.projectID);
    await admitComputeIn(tx, a.projectID);
    const actorName = `browser-${scope.id.replaceAll("-", "")}`;
    await notifyRuntimeAttemptById(tx, scope.attemptID);
    return {
      atespace: a.atespace,
      actorName,
      apps,
      resources:
        effective.computeTier !== "small"
          ? computeTierResources(effective.computeTier, "browser")
          : (installation.browserResources ?? substrateBrowserResources),
      actorSelector: installation.workerSelector ?? substrateActorSelector(secret, scope.attemptID),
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
    recover,
    prepare: (scope: BrowserExecutionScope, signal?: AbortSignal) =>
      locked(scope.id, async () => {
        if (connections.has(scope.id)) return;
        signal?.throwIfAborted();
        const { image, ...transport } = resolveTransport();
        const { atespace, actorName, resources, apps, actorSelector } =
          await database.db.transaction((tx) => prepareSessionBinding(tx, scope));
        provisionedActors.set(scope.id, {
          atespace,
          actorName,
          attemptID: scope.attemptID,
        });
        try {
          const observer = createBrowserHttpObserver();
          const sessionToken = token(scope.id);
          const connectorParsed = new URL(installation.connectorURL);
          const kabiroCA = substrateBootstrapCA(installation.kabiroCAFile);
          const ref = { atespace, name: actorName };
          const template = renderSubstrateBrowserTemplate({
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
          });
          const created = await actors.create(ref, template, actorSelector);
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
          const actor = await actors.activate(ref, created);
          const client = await connect(
            {
              ...transport,
              atespace,
              actorName,
              actorUID: actor.metadata.uid,
              sessionId: scope.id,
              token: sessionToken,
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
      return JSON.parse(res.data ?? "") as NonNullable<BuildBrowserResult["structuredContent"]>;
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
