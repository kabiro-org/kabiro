import type { Server, ServerWebSocket } from "bun";
import { hashConnectorToken } from "#domain/runtime";
import type { AgentVoiceLiveSocketData } from "../../agents/studio/agent-voice-live";
import type { DesktopVncSocketData } from "../../coding/runtime/api";
import {
  appRuntimeSocketContext,
  RuntimeHub,
  type RuntimeSocketData,
} from "../../coding/runtime/hub";
import type { DeveloperEditorSocketData } from "../../coding/workspace/developer-ide-edge";
import {
  normalizeVoiceLanguage,
  normalizeVoicePrompt,
  type VoiceStreamSocketData,
} from "../../integrations/voice/stream";
import { CommandError } from "../../shared/command-error";
import { runtimeAppOriginRoute } from "../../shared/runtime-origins";
import { installationInMaintenance } from "../installation/maintenance";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";
import {
  json,
  kabiroRequestURL,
  maintenanceUnavailableResponse,
  maximumHTTPRequestBytes,
  requireKabiroOrigin,
  runtimeAppRequest,
} from "./http";
import { createKabiroProtocols, type KabiroProtocolServices } from "./protocols";

const IPV6_UNAVAILABLE_CODES = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"]);

function isIPv6UnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code) return IPV6_UNAVAILABLE_CODES.has(code);
  const msg =
    error instanceof Error
      ? error.message
      : "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  return (
    !msg.includes("in use") &&
    !msg.includes("EADDRINUSE") &&
    /EADDRNOTAVAIL|EAFNOSUPPORT|EPROTONOSUPPORT|Failed to start server/.test(msg)
  );
}

export function serveKabiro<T>(
  hostname: string,
  options: Parameters<typeof Bun.serve<T>>[0] & { unix?: never },
) {
  const primaryHost = hostname === "localhost" ? "127.0.0.1" : hostname;
  const primary = Bun.serve<T>({ ...options, hostname: primaryHost });
  const port = primary.port;
  if (port === undefined) {
    primary.stop(true);
    throw new Error("Kabiro requires a TCP listener");
  }
  const companionHost =
    primaryHost === "127.0.0.1" || primaryHost === "0.0.0.0"
      ? "::1"
      : primaryHost === "::1"
        ? "127.0.0.1"
        : undefined;
  try {
    return companionHost
      ? [primary, Bun.serve<T>({ ...options, hostname: companionHost, port })]
      : [primary];
  } catch (error) {
    if (primaryHost === "0.0.0.0" && companionHost === "::1" && isIPv6UnavailableError(error)) {
      console.warn(
        `Kabiro could not bind IPv6 loopback companion listener on [::1]:${port}; continuing with IPv4 listener on ${primaryHost}:${port}`,
        error,
      );
      return [primary];
    }
    primary.stop(true);
    throw error;
  }
}

export async function stopKabiroServers(
  servers: readonly Pick<Server<unknown>, "stop">[],
  drainTimeoutMs = 15_000,
): Promise<void> {
  if (servers.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const drain = Promise.all(servers.map((server) => server.stop(false)));
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, drainTimeoutMs);
    timer.unref();
  });
  try {
    await Promise.race([drain, timeout]);
  } catch (cause) {
    await Promise.allSettled(servers.map((server) => server.stop(true)));
    throw cause;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (timedOut) {
    await Promise.all(servers.map((server) => server.stop(true)));
    await drain.catch(() => {});
  }
}

type KabiroSocketData =
  | RuntimeSocketData
  | DeveloperEditorSocketData
  | VoiceStreamSocketData
  | AgentVoiceLiveSocketData
  | DesktopVncSocketData;

type KabiroTransportServices = KabiroProtocolServices &
  Pick<
    KabiroApplication,
    "kabiroHost" | "runtimeController" | "startFetch" | "staticAssets" | "serverFunctionEndpoint"
  > & {
    kabiroPort?: KabiroApplication["kabiroPort"];
    helmRelease?: KabiroApplication["helmRelease"];
    voiceStreamHandler?: KabiroApplication["voiceStreamHandler"];
    agentVoiceLiveHandler?: KabiroApplication["agentVoiceLiveHandler"];
    desktopVncHandler?: KabiroApplication["desktopVncHandler"];
    workspaceSSHGateway?: KabiroApplication["workspaceSSHGateway"];
  };

type WebSocketUpgradeResult = { handled: false } | { handled: true; response?: Response };

type WebSocketUpgradeRequest = {
  request: Request;
  connectionRequest: Request;
  url: URL;
  server: Server<KabiroSocketData>;
  originApp: ReturnType<typeof runtimeAppOriginRoute>;
};

const AGENT_VOICE_LIVE_PATTERN =
  /^\/api\/project-agents\/([0-9a-f-]{36})\/agents\/([0-9a-f-]{36})\/voice\/live$/;
const BUILD_BROWSER_PATTERN = /^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const PROTOCOL_ROUTE_PATTERN = /^\/(?:api|internal|runtime|editor|health|hooks)(?:\/|$)/;
const MCP_RESOURCE_METADATA_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/mcp",
]);
const MCP_DISCOVERY_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/api/auth",
  "/api/auth/.well-known/oauth-authorization-server",
]);
const PREVIEW_VNC_PATTERN = /^\/runtime\/([0-9a-f-]+)\/desktop\/vnc$/;
const APP_SOCKET_PATTERN =
  /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/;

const handled = (response?: Response): WebSocketUpgradeResult =>
  response ? { handled: true, response } : { handled: true };

const isWebSocketUpgrade = (request: Request): boolean =>
  request.headers.get("upgrade")?.toLowerCase() === "websocket";

function finishUpgrade(
  server: Server<KabiroSocketData>,
  connectionRequest: Request,
  options: { data: KabiroSocketData; headers?: Record<string, string> },
  failure: Response,
): WebSocketUpgradeResult {
  return server.upgrade(connectionRequest, options) ? handled() : handled(failure);
}

function createWebSocketAuthorizer(
  application: KabiroTransportServices,
  hasHelmRelease: () => boolean,
) {
  const { database, kabiroOrigin, requireSession } = application;
  return async function authorizeAuthenticatedWebSocket(options: {
    request: Request;
    originError: string;
    authFailureMessage?: string;
    checkMaintenance?: boolean;
    authorize?: (userID: string) => Promise<void>;
  }): Promise<{ userID: string; sessionID: string } | Response> {
    const invalidOrigin = requireKabiroOrigin(options.request, kabiroOrigin, options.originError);
    if (invalidOrigin) return invalidOrigin;
    if (
      options.checkMaintenance &&
      hasHelmRelease() &&
      (await installationInMaintenance(database))
    ) {
      return maintenanceUnavailableResponse();
    }
    const session = await requireSession(options.request);
    if (!session) return json({ error: "Authentication required" }, 401);
    if (options.authorize) {
      try {
        await options.authorize(session.user.id);
      } catch (cause) {
        if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
        return json({ error: options.authFailureMessage ?? "WebSocket authorization failed" }, 503);
      }
    }
    return { userID: session.user.id, sessionID: session.session.id };
  };
}

function createWebSocketUpgradeDispatcher(
  application: KabiroTransportServices,
  hasHelmRelease: () => boolean,
) {
  const {
    accessController,
    desktopVncHandler,
    developerIDEEdge,
    runtimeAccess,
    runtimeController,
    runtimeHub,
    runtimeReady,
    voiceStreamHandler,
    agentVoiceLiveHandler,
    workspaceSSHGateway,
  } = application;
  const authorizeAuthenticatedWebSocket = createWebSocketAuthorizer(application, hasHelmRelease);

  function upgradeSSHGatewayStream({
    request,
    connectionRequest,
    server,
  }: WebSocketUpgradeRequest): WebSocketUpgradeResult {
    if (!workspaceSSHGateway) {
      return handled(json({ error: "Workspace SSH gateway is unavailable" }, 404));
    }
    const authorized = workspaceSSHGateway.authorizeStream(request);
    if (authorized instanceof Response) return handled(authorized);
    if (!server.upgrade(connectionRequest, { data: authorized })) {
      if (authorized.kind === "browser" && authorized.accessToken) {
        runtimeAccess.revoke(authorized.accessToken);
      }
      return handled(json({ error: "Workspace SSH upgrade failed" }, 500));
    }
    return handled();
  }

  async function upgradeVoiceStream({
    request,
    connectionRequest,
    url,
    server,
  }: WebSocketUpgradeRequest): Promise<WebSocketUpgradeResult> {
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Kabiro command origin is invalid",
      checkMaintenance: true,
    });
    if (auth instanceof Response) return handled(auth);
    if (!voiceStreamHandler?.enabled) {
      return handled(
        json(
          {
            code: "voice.not_configured",
            error:
              "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
          },
          503,
        ),
      );
    }
    const language = normalizeVoiceLanguage(url.searchParams.get("language"));
    const prompt = normalizeVoicePrompt(url.searchParams.get("prompt"));
    return finishUpgrade(
      server,
      connectionRequest,
      {
        data: {
          kind: "voice-stream",
          userID: auth.userID,
          sessionID: auth.sessionID,
          ...(language ? { language } : {}),
          ...(prompt ? { prompt } : {}),
        },
      },
      json({ error: "Voice stream upgrade failed" }, 500),
    );
  }

  async function upgradeAgentVoiceLive(
    { request, connectionRequest, server }: WebSocketUpgradeRequest,
    projectID: string | undefined,
    agentID: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Kabiro command origin is invalid",
      checkMaintenance: true,
    });
    if (auth instanceof Response) return handled(auth);
    if (!agentVoiceLiveHandler || !projectID || !agentID) {
      return handled(json({ error: "Agent live voice is unavailable." }, 503));
    }
    const allowed = await agentVoiceLiveHandler.authorizeUpgrade(auth.userID, projectID, agentID);
    if (!allowed.ok) return handled(json({ error: allowed.error }, allowed.status));
    return finishUpgrade(
      server,
      connectionRequest,
      {
        data: {
          kind: "agent-voice-live",
          userID: auth.userID,
          sessionID: auth.sessionID,
          projectID,
          agentID,
        },
      },
      json({ error: "Live voice upgrade failed" }, 500),
    );
  }

  async function upgradePreviewVnc(
    { request, connectionRequest, server }: WebSocketUpgradeRequest,
    attemptID: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    if (!attemptID || !desktopVncHandler) {
      return handled(json({ error: "Remote desktop preview is unavailable" }, 404));
    }
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Cross-origin WebSocket rejected",
      authFailureMessage: "Remote desktop authorization failed",
      authorize: (userID) => accessController.requireRuntime(userID, attemptID, "app"),
    });
    if (auth instanceof Response) return handled(auth);
    if (!(await runtimeReady(attemptID))) {
      return handled(json({ error: "Runtime is not ready" }, 409));
    }
    const vncProto = request.headers
      .get("sec-websocket-protocol")
      ?.split(",")
      .map((v) => v.trim())
      .find((v) => v === "binary");
    return finishUpgrade(
      server,
      connectionRequest,
      {
        ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
        data: {
          kind: "desktop-vnc",
          userID: auth.userID,
          sessionID: auth.sessionID,
          attemptID,
        },
      },
      json({ error: "Remote desktop preview upgrade failed" }, 500),
    );
  }

  async function upgradeDeveloperIDE({
    request,
    connectionRequest,
    url,
    server,
  }: WebSocketUpgradeRequest): Promise<WebSocketUpgradeResult> {
    try {
      const data = url.pathname.includes("/__kabiro/")
        ? await developerIDEEdge.executionSocketData(request)
        : await developerIDEEdge.socketData(request);
      if (data instanceof Response) return handled(data);
      return finishUpgrade(
        server,
        connectionRequest,
        { data },
        json({ error: "Editor connection failed" }, 500),
      );
    } catch (cause) {
      if (cause instanceof CommandError)
        return handled(json({ error: cause.message }, cause.status));
      return handled(json({ error: "Editor connection unavailable" }, 503));
    }
  }

  async function upgradeRuntimeConnector({
    request,
    connectionRequest,
    server,
  }: WebSocketUpgradeRequest): Promise<WebSocketUpgradeResult> {
    const data = runtimeHub.authorize(request, hashConnectorToken);
    if (!data || !(await runtimeController.authorizeConnector(request))) {
      return handled(new Response("Unauthorized", { status: 401 }));
    }
    return finishUpgrade(
      server,
      connectionRequest,
      { data, headers: { "sec-websocket-protocol": RuntimeHub.protocol() } },
      new Response("Upgrade failed", { status: 500 }),
    );
  }

  async function upgradeRuntimeApp(
    context: WebSocketUpgradeRequest,
    match: RegExpMatchArray,
  ): Promise<WebSocketUpgradeResult> {
    const { request, connectionRequest, url, server, originApp } = context;
    const [, attemptID, directChannel, previewChannel, suffix] = match;
    const appChannel = previewChannel ?? directChannel;
    const accessToken =
      attemptID && appChannel
        ? await runtimeAccess.authorize(request, attemptID, "app", appChannel)
        : undefined;
    if (!attemptID || !appChannel || !accessToken) {
      return handled(new Response("Runtime access required", { status: 401 }));
    }
    if (!(await runtimeReady(attemptID))) {
      return handled(new Response("Runtime is not ready", { status: 409 }));
    }
    if (previewChannel && !runtimeHub.hasAppChannel(attemptID, appChannel)) {
      return handled(new Response("Declared App is not available", { status: 404 }));
    }
    const path = `${suffix || "/"}${url.search}`;
    const socketContext = appRuntimeSocketContext(
      request,
      path,
      originApp?.attemptID === attemptID && originApp.channel === appChannel,
    );
    return finishUpgrade(
      server,
      connectionRequest,
      {
        ...(socketContext.protocol
          ? { headers: { "sec-websocket-protocol": socketContext.protocol } }
          : {}),
        data: {
          kind: "browser",
          attemptID,
          channel: appChannel,
          path,
          ...socketContext,
          accessToken,
        },
      },
      new Response("Upgrade failed", { status: 500 }),
    );
  }

  function matchSpecializedUpgrade(
    context: WebSocketUpgradeRequest,
  ): Promise<WebSocketUpgradeResult> | null {
    const { url } = context;
    if (url.pathname === "/internal/ssh-gateway/stream")
      return Promise.resolve(upgradeSSHGatewayStream(context));
    if (url.pathname === "/api/voice/stream") return upgradeVoiceStream(context);
    const agentVoiceMatch = url.pathname.match(AGENT_VOICE_LIVE_PATTERN);
    if (agentVoiceMatch)
      return upgradeAgentVoiceLive(context, agentVoiceMatch[1], agentVoiceMatch[2]);
    const previewVncMatch = url.pathname.match(PREVIEW_VNC_PATTERN);
    if (previewVncMatch) return upgradePreviewVnc(context, previewVncMatch[1]);
    if (developerIDEEdge.matches(url.pathname)) return upgradeDeveloperIDE(context);
    return null;
  }

  return async function tryHandleWebSocketUpgrade(
    context: WebSocketUpgradeRequest,
  ): Promise<WebSocketUpgradeResult> {
    const { request, url } = context;
    const upgrading = isWebSocketUpgrade(request);

    if (upgrading) {
      const specialized = matchSpecializedUpgrade(context);
      if (specialized) return specialized;
    }

    if (url.pathname === "/internal/runtime-connect") {
      return upgradeRuntimeConnector(context);
    }

    if (upgrading) {
      const appSocket = url.pathname.match(APP_SOCKET_PATTERN);
      if (appSocket) return upgradeRuntimeApp(context, appSocket);
    }

    return { handled: false };
  };
}

function createWebSocketHandlers(options: {
  application: KabiroTransportServices;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { application, onOpen, onClose } = options;
  const {
    desktopVncHandler,
    developerIDEEdge,
    runtimeAccess,
    runtimeHub,
    voiceStreamHandler,
    agentVoiceLiveHandler,
  } = application;

  type SpecializedKind = "voice-stream" | "agent-voice-live" | "desktop-vnc" | "developer-editor";

  type SpecializedSocketHandler = {
    open(socket: ServerWebSocket<never>): void;
    message(socket: ServerWebSocket<never>, message: string | Buffer<ArrayBuffer>): void;
    close(socket: ServerWebSocket<never>): void;
  };

  const specializedHandlers: Record<SpecializedKind, SpecializedSocketHandler | undefined> = {
    "voice-stream": voiceStreamHandler,
    "agent-voice-live": agentVoiceLiveHandler,
    "desktop-vnc": desktopVncHandler,
    "developer-editor": developerIDEEdge,
  };

  function isSpecializedKind(kind: KabiroSocketData["kind"]): kind is SpecializedKind {
    return Object.hasOwn(specializedHandlers, kind);
  }

  function isRevokedBrowserSocket(data: KabiroSocketData): boolean {
    return (
      data.kind === "browser" &&
      data.accessToken !== undefined &&
      !runtimeAccess.has(data.accessToken)
    );
  }

  return {
    maxPayloadLength: 12 << 20,
    open(socket: ServerWebSocket<KabiroSocketData>) {
      onOpen();
      if (isSpecializedKind(socket.data.kind)) {
        specializedHandlers[socket.data.kind]?.open(socket as never);
        return;
      }
      if (isRevokedBrowserSocket(socket.data)) {
        socket.close(1008, "Runtime access revoked");
        return;
      }
      runtimeHub.open(socket as ServerWebSocket<RuntimeSocketData>);
    },
    message(socket: ServerWebSocket<KabiroSocketData>, message: string | Buffer<ArrayBuffer>) {
      if (isSpecializedKind(socket.data.kind)) {
        specializedHandlers[socket.data.kind]?.message(socket as never, message);
        return;
      }
      if (isRevokedBrowserSocket(socket.data)) {
        socket.close(1008, "Runtime access revoked");
        runtimeHub.close(socket as ServerWebSocket<RuntimeSocketData>);
        return;
      }
      runtimeHub.message(socket as ServerWebSocket<RuntimeSocketData>, message);
    },
    close(socket: ServerWebSocket<KabiroSocketData>) {
      onClose();
      if (isSpecializedKind(socket.data.kind)) {
        specializedHandlers[socket.data.kind]?.close(socket as never);
        return;
      }
      runtimeHub.close(socket as ServerWebSocket<RuntimeSocketData>);
      if (
        socket.data.kind === "browser" &&
        socket.data.channel === "ssh" &&
        socket.data.accessToken
      ) {
        runtimeAccess.revoke(socket.data.accessToken);
      }
    },
  };
}

function isInternalMetricsRequest(request: Request, publicOrigin: string): boolean {
  if (request.headers.get("x-forwarded-host") || request.headers.get("x-forwarded-for")) {
    return false;
  }
  const host = (request.headers.get("host") ?? "").split(":")[0]?.toLowerCase() ?? "";
  const publicHost = new URL(publicOrigin).hostname.toLowerCase();
  if (!host || host === publicHost || host.endsWith(`.runtime.${publicHost}`)) return false;
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "[::1]" ||
    host.endsWith(".svc") ||
    host.endsWith(".svc.cluster.local") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
  );
}

function renderPrometheusMetrics(counters: {
  httpRequestsTotal: number;
  httpErrorsTotal: number;
  activeWebSockets: number;
}): Response {
  const memory = process.memoryUsage();
  const metrics = [
    ["kabiro_up", "gauge", "Whether Kabiro HTTP server is running.", 1],
    [
      "kabiro_process_uptime_seconds",
      "gauge",
      "Process uptime in seconds.",
      process.uptime().toFixed(3),
    ],
    ["kabiro_process_resident_memory_bytes", "gauge", "Resident set size in bytes.", memory.rss],
    ["kabiro_process_heap_used_bytes", "gauge", "JS heap used in bytes.", memory.heapUsed],
    [
      "kabiro_http_requests_total",
      "counter",
      "Total HTTP requests handled.",
      counters.httpRequestsTotal,
    ],
    ["kabiro_http_errors_total", "counter", "Total 5xx HTTP responses.", counters.httpErrorsTotal],
    [
      "kabiro_websockets_active",
      "gauge",
      "Active WebSocket connections.",
      counters.activeWebSockets,
    ],
  ] as const;
  const body = `${metrics.map(([n, type, help, val]) => `# HELP ${n} ${help}\n# TYPE ${n} ${type}\n${n} ${val}`).join("\n")}\n`;
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function startWorkspaceSSHGateway(
  workspaceSSHGateway: KabiroTransportServices["workspaceSSHGateway"],
  primaryPort: number | undefined,
) {
  const sshConfig = workspaceSSHGateway?.publicConfig();
  if (!workspaceSSHGateway || !sshConfig?.enabled || !primaryPort) return;
  void workspaceSSHGateway
    .startProcess({ httpPort: primaryPort, listenPort: sshConfig.port })
    .then((info) => {
      console.info(
        `Kabiro SSH gateway listening on ${info.listenAddr} (${info.hostKeyFingerprint})`,
      );
    })
    .catch((cause) => {
      console.error("Kabiro SSH gateway failed to start:", cause);
    });
}

export function startKabiroTransport(application: KabiroTransportServices) {
  const { database, helmRelease, kabiroHost, kabiroOrigin, kabiroPort, workspaceSSHGateway } =
    application;
  const protocols = createKabiroProtocols(application);
  const resolvedPort = Number(kabiroPort ?? process.env["KABIRO_PORT"] ?? 3000);
  const hasHelmRelease = () => Boolean(helmRelease ?? process.env["KABIRO_HELM_RELEASE"]);

  const counters = { httpRequestsTotal: 0, httpErrorsTotal: 0, activeWebSockets: 0 };
  const tryHandleWebSocketUpgrade = createWebSocketUpgradeDispatcher(application, hasHelmRelease);

  async function tryHandleDirectHttpRoute(
    request: Request,
    connectionRequest: Request,
    url: URL,
  ): Promise<Response | undefined> {
    if (request.method === "GET" && url.pathname === "/metrics") {
      if (!isInternalMetricsRequest(connectionRequest, kabiroOrigin)) {
        return new Response("Not found", { status: 404 });
      }
      return renderPrometheusMetrics(counters);
    }
    if (request.method === "GET" && MCP_RESOURCE_METADATA_PATHS.has(url.pathname)) {
      return json(await application.kabiroAuth.mcpResourceMetadata());
    }
    if (request.method === "GET" && MCP_DISCOVERY_PATHS.has(url.pathname)) {
      return json(await application.kabiroAuth.mcpDiscovery());
    }
    if (url.pathname === "/internal/ssh-gateway/authorize" && request.method === "POST") {
      if (hasHelmRelease() && (await installationInMaintenance(database))) {
        return json({ error: "Kabiro is in maintenance" }, 503);
      }
      if (!workspaceSSHGateway) {
        return json({ error: "Workspace SSH gateway is unavailable" }, 404);
      }
      return workspaceSSHGateway.authorize(request);
    }
    return undefined;
  }

  async function dispatchHttpRequest(request: Request, url: URL): Promise<Response> {
    let response: Response;
    if (url.pathname === "/_server" || url.pathname.startsWith("/_server/")) {
      response = await application.serverFunctionEndpoint(request);
    } else if (PROTOCOL_ROUTE_PATTERN.test(url.pathname)) {
      response = await application.startFetch(request, { context: { protocols } });
    } else {
      response = await application.staticAssets(request);
    }
    if (response.status >= 500) counters.httpErrorsTotal++;
    return response;
  }

  const servers = serveKabiro<KabiroSocketData>(kabiroHost, {
    port: resolvedPort,
    maxRequestBodySize: maximumHTTPRequestBytes,
    idleTimeout: 180,
    async fetch(request, server) {
      counters.httpRequestsTotal++;
      const connectionRequest = request;
      const routedRequest = runtimeAppRequest(request, kabiroOrigin);
      const url = kabiroRequestURL(routedRequest, kabiroOrigin);
      const originApp = runtimeAppOriginRoute(kabiroOrigin, url);

      if (BUILD_BROWSER_PATTERN.test(url.pathname)) {
        // Cold image preparation has its own 180-second bound, followed by the
        // bounded container and cold Chrome setup. Do not time out transport first.
        server.timeout(routedRequest, 270);
      }

      const directResponse = await tryHandleDirectHttpRoute(routedRequest, connectionRequest, url);
      if (directResponse) return directResponse;

      let upgradeResult: WebSocketUpgradeResult;
      try {
        upgradeResult = await tryHandleWebSocketUpgrade({
          request: routedRequest,
          connectionRequest,
          url,
          server,
          originApp,
        });
      } catch (cause) {
        if (cause instanceof CommandError) {
          return json({ error: cause.message }, cause.status);
        }
        counters.httpErrorsTotal++;
        logFailure("WebSocket upgrade failed", cause, {
          component: "transport",
          path: url.pathname,
        });
        return json({ error: "WebSocket upgrade failed" }, 500);
      }
      if (upgradeResult.handled) return upgradeResult.response;

      return dispatchHttpRequest(routedRequest, url);
    },
    websocket: createWebSocketHandlers({
      application,
      onOpen: () => {
        counters.activeWebSockets++;
      },
      onClose: () => {
        counters.activeWebSockets = Math.max(0, counters.activeWebSockets - 1);
      },
    }),
  });

  startWorkspaceSSHGateway(workspaceSSHGateway, servers[0]?.port);
  return servers;
}
