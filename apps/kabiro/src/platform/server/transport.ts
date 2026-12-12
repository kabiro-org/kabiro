import type { Server, ServerWebSocket } from "bun";
import { hashConnectorToken } from "#domain/runtime";
import type { AgentVoiceLiveSocketData } from "../../agents/studio/agent-voice-live";
import type { DesktopVncSocketData } from "../../coding/runtime/api";
import { createRuntimeWriterBoundary } from "../../coding/runtime/browser-writer";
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
import { runtimeWriteAuthorityIn } from "../access/api";
import { installationInMaintenance } from "../installation/maintenance";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";
import {
  json,
  kabiroRequestURL,
  maximumHTTPRequestBytes,
  runtimeAppRequest,
  sameKabiroOrigin,
} from "./http";
import { createKabiroProtocols, type KabiroProtocolServices } from "./protocols";

const IPV6_UNAVAILABLE_CODES = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"]);

function isIPv6UnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code) {
    if (IPV6_UNAVAILABLE_CODES.has(code)) return true;
    if (code === "EADDRINUSE" || code === "EACCES") return false;
  }
  const message =
    error instanceof Error
      ? error.message
      : "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  if (message.includes("in use") || message.includes("EADDRINUSE")) return false;
  return (
    message.includes("EADDRNOTAVAIL") ||
    message.includes("EAFNOSUPPORT") ||
    message.includes("EPROTONOSUPPORT") ||
    message.includes("Failed to start server")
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
const LIVE_VNC_PATTERN = /^\/api\/changes\/([0-9a-f-]+)\/review\/live-vnc$/;
const PREVIEW_VNC_PATTERN = /^\/runtime\/([0-9a-f-]+)\/desktop\/vnc$/;
const APP_SOCKET_PATTERN =
  /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/;
const SESSION_UUID_PATTERN = /^[0-9a-f-]{36}$/i;

const handled = (response?: Response): WebSocketUpgradeResult =>
  response ? { handled: true, response } : { handled: true };

function negotiateBinaryVncProtocol(request: Request): string | undefined {
  return request.headers
    .get("sec-websocket-protocol")
    ?.split(",")
    .map((value) => value.trim())
    .find((value) => value === "binary");
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

function upgradeVncSocket(
  server: Server<KabiroSocketData>,
  request: Request,
  connectionRequest: Request,
  data: DesktopVncSocketData,
  failureMessage: string,
): WebSocketUpgradeResult {
  const vncProto = negotiateBinaryVncProtocol(request);
  const upgraded = server.upgrade(connectionRequest, {
    ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
    data,
  });
  return upgraded ? handled() : handled(json({ error: failureMessage }, 500));
}

function createWebSocketAuthorizer(
  application: KabiroTransportServices,
  hasHelmRelease: () => boolean,
) {
  const { database, kabiroOrigin, requireSession } = application;
  return async function authorizeAuthenticatedWebSocket(options: {
    request: Request;
    originError: string;
    authFailureMessage: string;
    checkMaintenance?: boolean;
    authorize: (userID: string) => Promise<void>;
  }): Promise<{ userID: string; sessionID: string } | Response> {
    if (!sameKabiroOrigin(options.request, kabiroOrigin)) {
      return json({ error: options.originError }, 403);
    }
    if (
      options.checkMaintenance &&
      hasHelmRelease() &&
      (await installationInMaintenance(database))
    ) {
      return json(
        {
          error:
            "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
        },
        503,
        { "retry-after": "30" },
      );
    }
    const session = await requireSession(options.request);
    if (!session) return json({ error: "Authentication required" }, 401);
    try {
      await options.authorize(session.user.id);
    } catch (cause) {
      if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
      return json({ error: options.authFailureMessage }, 503);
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
      authFailureMessage: "Voice stream authorization failed",
      checkMaintenance: true,
      authorize: (userID) => accessController.authorizeAPI(request, userID),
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
    const upgraded = server.upgrade(connectionRequest, {
      data: {
        kind: "voice-stream",
        userID: auth.userID,
        sessionID: auth.sessionID,
        ...(language ? { language } : {}),
        ...(prompt ? { prompt } : {}),
      },
    });
    return upgraded ? handled() : handled(json({ error: "Voice stream upgrade failed" }, 500));
  }

  async function upgradeAgentVoiceLive(
    { request, connectionRequest, server }: WebSocketUpgradeRequest,
    projectID: string | undefined,
    agentID: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Kabiro command origin is invalid",
      authFailureMessage: "Live voice authorization failed",
      checkMaintenance: true,
      authorize: (userID) => accessController.authorizeAPI(request, userID),
    });
    if (auth instanceof Response) return handled(auth);
    if (!agentVoiceLiveHandler || !projectID || !agentID) {
      return handled(json({ error: "Agent live voice is unavailable." }, 503));
    }
    const allowed = await agentVoiceLiveHandler.authorizeUpgrade(auth.userID, projectID, agentID);
    if (!allowed.ok) return handled(json({ error: allowed.error }, allowed.status));
    const upgraded = server.upgrade(connectionRequest, {
      data: {
        kind: "agent-voice-live",
        userID: auth.userID,
        sessionID: auth.sessionID,
        projectID,
        agentID,
      },
    });
    return upgraded ? handled() : handled(json({ error: "Live voice upgrade failed" }, 500));
  }

  async function upgradeLiveVnc(
    context: WebSocketUpgradeRequest,
    changeId: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    const { request, connectionRequest, url, server } = context;
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Cross-origin WebSocket rejected",
      authFailureMessage: "Live QA desktop authorization failed",
      authorize: (userID) => accessController.authorizeAPI(request, userID),
    });
    if (auth instanceof Response) return handled(auth);
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    if (
      !changeId ||
      !desktopVncHandler ||
      !sessionId ||
      !SESSION_UUID_PATTERN.test(sessionId) ||
      !desktopVncHandler.hasLiveSessionForChange(sessionId, changeId)
    ) {
      return handled(json({ error: "Live QA desktop stream is unavailable" }, 404));
    }
    return upgradeVncSocket(
      server,
      request,
      connectionRequest,
      {
        kind: "desktop-vnc",
        mode: "qa-live",
        readOnly: true,
        userID: auth.userID,
        sessionID: auth.sessionID,
        changeId,
        sessionId,
      },
      "Live QA desktop upgrade failed",
    );
  }

  async function upgradePreviewVnc(
    context: WebSocketUpgradeRequest,
    attemptID: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    const { request, connectionRequest, server } = context;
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
    return upgradeVncSocket(
      server,
      request,
      connectionRequest,
      {
        kind: "desktop-vnc",
        mode: "preview",
        readOnly: false,
        userID: auth.userID,
        sessionID: auth.sessionID,
        attemptID,
      },
      "Remote desktop preview upgrade failed",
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
      if (!server.upgrade(connectionRequest, { data })) {
        return handled(json({ error: "Editor connection failed" }, 500));
      }
      return handled();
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
    const upgraded = server.upgrade(connectionRequest, {
      data,
      headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
    });
    return upgraded ? handled() : handled(new Response("Upgrade failed", { status: 500 }));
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
    const upgraded = server.upgrade(connectionRequest, {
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
    });
    return upgraded ? handled() : handled(new Response("Upgrade failed", { status: 500 }));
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
    const liveVncMatch = url.pathname.match(LIVE_VNC_PATTERN);
    if (liveVncMatch) return upgradeLiveVnc(context, liveVncMatch[1]);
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
  runtimeWriter: ReturnType<typeof createRuntimeWriterBoundary>;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { application, runtimeWriter, onOpen, onClose } = options;
  const {
    desktopVncHandler,
    developerIDEEdge,
    runtimeAccess,
    voiceStreamHandler,
    agentVoiceLiveHandler,
  } = application;

  function dispatchSpecialized(
    socket: ServerWebSocket<KabiroSocketData>,
    event: "open" | "close",
  ): boolean {
    if (socket.data.kind === "voice-stream") {
      voiceStreamHandler?.[event](socket as ServerWebSocket<VoiceStreamSocketData>);
      return true;
    }
    if (socket.data.kind === "agent-voice-live") {
      agentVoiceLiveHandler?.[event](socket as ServerWebSocket<AgentVoiceLiveSocketData>);
      return true;
    }
    if (socket.data.kind === "desktop-vnc") {
      desktopVncHandler?.[event](socket as ServerWebSocket<DesktopVncSocketData>);
      return true;
    }
    if (socket.data.kind === "developer-editor") {
      developerIDEEdge[event](socket as ServerWebSocket<DeveloperEditorSocketData>);
      return true;
    }
    return false;
  }

  return {
    maxPayloadLength: 12 << 20,
    open(socket: ServerWebSocket<KabiroSocketData>) {
      onOpen();
      if (dispatchSpecialized(socket, "open")) return;
      if (
        socket.data.kind === "browser" &&
        socket.data.accessToken &&
        !runtimeAccess.has(socket.data.accessToken)
      ) {
        socket.close(1008, "Runtime access revoked");
        return;
      }
      runtimeWriter.open(socket as ServerWebSocket<RuntimeSocketData>);
    },
    message(socket: ServerWebSocket<KabiroSocketData>, message: string | Buffer<ArrayBuffer>) {
      if (socket.data.kind === "voice-stream") {
        voiceStreamHandler?.message(socket as ServerWebSocket<VoiceStreamSocketData>, message);
        return;
      }
      if (socket.data.kind === "agent-voice-live") {
        agentVoiceLiveHandler?.message(
          socket as ServerWebSocket<AgentVoiceLiveSocketData>,
          message,
        );
        return;
      }
      if (socket.data.kind === "desktop-vnc") {
        desktopVncHandler?.message(socket as ServerWebSocket<DesktopVncSocketData>, message);
        return;
      }
      if (socket.data.kind === "developer-editor") {
        developerIDEEdge.message(socket as ServerWebSocket<DeveloperEditorSocketData>, message);
        return;
      }
      runtimeWriter.message(socket as ServerWebSocket<RuntimeSocketData>, message);
    },
    close(socket: ServerWebSocket<KabiroSocketData>) {
      onClose();
      if (dispatchSpecialized(socket, "close")) return;
      runtimeWriter.close(socket as ServerWebSocket<RuntimeSocketData>);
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
  const lines = [
    "# HELP kabiro_up Whether Kabiro HTTP server is running.",
    "# TYPE kabiro_up gauge",
    "kabiro_up 1",
    "# HELP kabiro_process_uptime_seconds Process uptime in seconds.",
    "# TYPE kabiro_process_uptime_seconds gauge",
    `kabiro_process_uptime_seconds ${process.uptime().toFixed(3)}`,
    "# HELP kabiro_process_resident_memory_bytes Resident set size in bytes.",
    "# TYPE kabiro_process_resident_memory_bytes gauge",
    `kabiro_process_resident_memory_bytes ${memory.rss}`,
    "# HELP kabiro_process_heap_used_bytes JS heap used in bytes.",
    "# TYPE kabiro_process_heap_used_bytes gauge",
    `kabiro_process_heap_used_bytes ${memory.heapUsed}`,
    "# HELP kabiro_http_requests_total Total HTTP requests handled.",
    "# TYPE kabiro_http_requests_total counter",
    `kabiro_http_requests_total ${counters.httpRequestsTotal}`,
    "# HELP kabiro_http_errors_total Total 5xx HTTP responses.",
    "# TYPE kabiro_http_errors_total counter",
    `kabiro_http_errors_total ${counters.httpErrorsTotal}`,
    "# HELP kabiro_websockets_active Active WebSocket connections.",
    "# TYPE kabiro_websockets_active gauge",
    `kabiro_websockets_active ${counters.activeWebSockets}`,
    "",
  ];
  return new Response(lines.join("\n"), {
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
  const {
    database,
    helmRelease,
    kabiroHost,
    kabiroOrigin,
    kabiroPort,
    runtimeAccess,
    runtimeHub,
    workspaceSSHGateway,
  } = application;
  const protocols = createKabiroProtocols(application);
  const resolvedPort = Number(kabiroPort ?? process.env["KABIRO_PORT"] ?? 3000);
  const hasHelmRelease = () => Boolean(helmRelease ?? process.env["KABIRO_HELM_RELEASE"]);

  const runtimeWriter = createRuntimeWriterBoundary(runtimeHub, async (data, send) => {
    if (data.kind !== "browser" || !data.accessToken) {
      throw new Error("Interactive identity is required");
    }
    const accessToken = data.accessToken;
    const userID = await runtimeAccess.user(accessToken);
    await database.client.begin(async (sql) => {
      await runtimeWriteAuthorityIn(sql, data.attemptID, userID);
      if (!runtimeAccess.has(accessToken)) throw new Error("Interactive access revoked");
      send();
    });
  });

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
      runtimeWriter,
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
