import type { Server, ServerWebSocket } from "bun";
import { hashConnectorToken } from "#domain/runtime";
import type { DesktopVncSocketData } from "../../coding/runtime/api";
import {
  appRuntimeSocketContext,
  RuntimeHub,
  type RuntimeSocketData,
} from "../../coding/runtime/hub";
import type { DeveloperEditorSocketData } from "../../coding/workspace/developer-ide-edge";
import type { AgentVoiceLiveSocketData } from "../../integrations/voice/api";
import {
  normalizeVoiceLanguage,
  normalizeVoicePrompt,
  type VoiceStreamSocketData,
} from "../../integrations/voice/stream";
import { CommandError } from "../../shared/command-error";
import { installationInMaintenance } from "../installation/maintenance";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";
import {
  json,
  maintenanceUnavailableResponse,
  maximumHTTPRequestBytes,
  parseKabiroOrigin,
  requireKabiroOrigin,
  resolveTransportRequest,
} from "./http";
import { createKabiroProtocols, type KabiroProtocolServices } from "./protocols";

const IPV6_UNAVAILABLE = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"]);
const AGENT_VOICE_LIVE_RE =
  /^\/api\/project-agents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/agents\/([a-z0-9][a-z0-9-]{0,79})\/voice\/live$/;
const BUILD_BROWSER_RE = /^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const PREVIEW_VNC_RE = /^\/runtime\/([0-9a-f-]+)\/desktop\/vnc$/;
const APP_SOCKET_RE =
  /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/;
const MCP_RESOURCE_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/mcp",
]);
const MCP_DISCOVERY_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/api/auth",
  "/api/auth/.well-known/oauth-authorization-server",
]);

function isIPv6UnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && typeof error.code === "string") return IPV6_UNAVAILABLE.has(error.code);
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

function serveKabiro<T>(
  hostname: string,
  options: Parameters<typeof Bun.serve<T>>[0] & { unix?: never },
) {
  const primaryHost = hostname === "localhost" ? "127.0.0.1" : hostname;
  const primary = Bun.serve<T>({ ...options, hostname: primaryHost });
  const { port } = primary;
  if (port === undefined) {
    primary.stop(true);
    throw new Error("Kabiro requires a TCP listener");
  }
  const companion =
    primaryHost === "127.0.0.1" || primaryHost === "0.0.0.0"
      ? "::1"
      : primaryHost === "::1"
        ? "127.0.0.1"
        : undefined;
  try {
    return companion
      ? [primary, Bun.serve<T>({ ...options, hostname: companion, port })]
      : [primary];
  } catch (error) {
    if (primaryHost === "0.0.0.0" && companion === "::1" && isIPv6UnavailableError(error)) {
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
  if (!servers.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const drain = Promise.all(servers.map((s) => s.stop(false)));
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
    await Promise.allSettled(servers.map((s) => s.stop(true)));
    throw cause;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (timedOut) {
    await Promise.all(servers.map((s) => s.stop(true)));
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
    "kabiroHost" | "runtimeController" | "staticAssets" | "serverFunctionEndpoint"
  > & {
    startFetch?: KabiroApplication["startFetch"];
    readInvalidationHub?: KabiroApplication["readInvalidationHub"];
    kabiroPort?: KabiroApplication["kabiroPort"];
    helmRelease?: KabiroApplication["helmRelease"];
    voiceStreamHandler?: KabiroApplication["voiceStreamHandler"];
    agentVoiceLiveHandler?: KabiroApplication["agentVoiceLiveHandler"];
    desktopVncHandler?: KabiroApplication["desktopVncHandler"];
    workspaceSSHGateway?: KabiroApplication["workspaceSSHGateway"];
  };

type UpgradeResult = { handled: false } | { handled: true; response?: Response };
type UpgradeReq = {
  request: Request;
  connectionRequest: Request;
  url: URL;
  server: Server<KabiroSocketData>;
  originApp: { attemptID: string; channel: string } | undefined;
};

const handled = (response?: Response): UpgradeResult =>
  response ? { handled: true, response } : { handled: true };

function finishUpgrade(
  req: UpgradeReq,
  options: { data: KabiroSocketData; headers?: Record<string, string> },
  failure: Response,
): UpgradeResult {
  return req.server.upgrade(req.connectionRequest, options) ? handled() : handled(failure);
}

function createWebSocketUpgradeDispatcher(
  app: KabiroTransportServices,
  hasHelmRelease: () => boolean,
) {
  const {
    accessController,
    database,
    desktopVncHandler,
    developerIDEEdge,
    kabiroOrigin,
    requireSession,
    runtimeAccess,
    runtimeController,
    runtimeHub,
    runtimeReady,
    voiceStreamHandler,
    agentVoiceLiveHandler,
    workspaceSSHGateway,
  } = app;

  async function authWS(opts: {
    request: Request;
    originError: string;
    authFailureMessage?: string;
    checkMaintenance?: boolean;
    authorize?: (userID: string) => Promise<void>;
  }): Promise<{ userID: string; sessionID: string } | Response> {
    const invalidOrigin = requireKabiroOrigin(opts.request, kabiroOrigin, opts.originError);
    if (invalidOrigin) return invalidOrigin;
    if (opts.checkMaintenance && hasHelmRelease() && (await installationInMaintenance(database)))
      return maintenanceUnavailableResponse();
    const session = await requireSession(opts.request);
    if (!session) return json({ error: "Authentication required" }, 401);
    if (opts.authorize) {
      try {
        await opts.authorize(session.user.id);
      } catch (cause) {
        return cause instanceof CommandError
          ? json({ error: cause.message }, cause.status)
          : json({ error: opts.authFailureMessage ?? "WebSocket authorization failed" }, 503);
      }
    }
    return { userID: session.user.id, sessionID: session.session.id };
  }

  function upgradeSSH(req: UpgradeReq): UpgradeResult {
    if (!workspaceSSHGateway)
      return handled(json({ error: "Workspace SSH gateway is unavailable" }, 404));
    const authorized = workspaceSSHGateway.authorizeStream(req.request);
    if (authorized instanceof Response) return handled(authorized);
    if (!req.server.upgrade(req.connectionRequest, { data: authorized })) {
      if (authorized.kind === "browser" && authorized.accessToken)
        runtimeAccess.revoke(authorized.accessToken);
      return handled(json({ error: "Workspace SSH upgrade failed" }, 500));
    }
    return handled();
  }

  async function upgradeVoice(req: UpgradeReq): Promise<UpgradeResult> {
    const auth = await authWS({
      request: req.request,
      originError: "Kabiro command origin is invalid",
      checkMaintenance: true,
    });
    if (auth instanceof Response) return handled(auth);
    if (!voiceStreamHandler?.enabled)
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
    const language = normalizeVoiceLanguage(req.url.searchParams.get("language"));
    const prompt = normalizeVoicePrompt(req.url.searchParams.get("prompt"));
    return finishUpgrade(
      req,
      {
        data: {
          kind: "voice-stream",
          ...auth,
          ...(language ? { language } : {}),
          ...(prompt ? { prompt } : {}),
        },
      },
      json({ error: "Voice stream upgrade failed" }, 500),
    );
  }

  async function upgradeVoiceLive(
    req: UpgradeReq,
    projectID: string | undefined,
    agentID: string | undefined,
  ): Promise<UpgradeResult> {
    const auth = await authWS({
      request: req.request,
      originError: "Kabiro command origin is invalid",
      checkMaintenance: true,
    });
    if (auth instanceof Response) return handled(auth);
    if (!agentVoiceLiveHandler || !projectID || !agentID)
      return handled(json({ error: "Agent live voice is unavailable." }, 503));
    const allowed = await agentVoiceLiveHandler.authorizeUpgrade(auth.userID, projectID, agentID);
    if (!allowed.ok) return handled(json({ error: allowed.error }, allowed.status));
    return finishUpgrade(
      req,
      { data: { kind: "agent-voice-live", ...auth, projectID, agentID } },
      json({ error: "Live voice upgrade failed" }, 500),
    );
  }

  async function upgradeVnc(
    req: UpgradeReq,
    attemptID: string | undefined,
  ): Promise<UpgradeResult> {
    if (!attemptID || !desktopVncHandler)
      return handled(json({ error: "Remote desktop preview is unavailable" }, 404));
    const auth = await authWS({
      request: req.request,
      originError: "Cross-origin WebSocket rejected",
      authFailureMessage: "Remote desktop authorization failed",
      authorize: (userID) => accessController.requireRuntime(userID, attemptID, "app"),
    });
    if (auth instanceof Response) return handled(auth);
    if (!(await runtimeReady(attemptID)))
      return handled(json({ error: "Runtime is not ready" }, 409));
    const vncProto = req.request.headers
      .get("sec-websocket-protocol")
      ?.split(",")
      .map((v) => v.trim())
      .find((v) => v === "binary");
    return finishUpgrade(
      req,
      {
        ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
        data: { kind: "desktop-vnc", ...auth, attemptID },
      },
      json({ error: "Remote desktop preview upgrade failed" }, 500),
    );
  }

  async function upgradeEditor(req: UpgradeReq): Promise<UpgradeResult> {
    try {
      const data = req.url.pathname.includes("/__kabiro/")
        ? await developerIDEEdge.executionSocketData(req.request)
        : await developerIDEEdge.socketData(req.request);
      return data instanceof Response
        ? handled(data)
        : finishUpgrade(req, { data }, json({ error: "Editor connection failed" }, 500));
    } catch (cause) {
      return handled(
        cause instanceof CommandError
          ? json({ error: cause.message }, cause.status)
          : json({ error: "Editor connection unavailable" }, 503),
      );
    }
  }

  async function upgradeApp(req: UpgradeReq, match: RegExpMatchArray): Promise<UpgradeResult> {
    const [, attemptID, directChannel, previewChannel, suffix] = match;
    const channel = previewChannel ?? directChannel;
    const accessToken =
      attemptID && channel
        ? await runtimeAccess.authorize(req.request, attemptID, "app", channel)
        : undefined;
    if (!attemptID || !channel || !accessToken)
      return handled(new Response("Runtime access required", { status: 401 }));
    if (!(await runtimeReady(attemptID)))
      return handled(new Response("Runtime is not ready", { status: 409 }));
    if (previewChannel && !runtimeHub.hasAppChannel(attemptID, channel))
      return handled(new Response("Declared App is not available", { status: 404 }));
    const path = `${suffix || "/"}${req.url.search}`;
    const socketCtx = appRuntimeSocketContext(
      req.request,
      path,
      req.originApp?.attemptID === attemptID && req.originApp.channel === channel,
    );
    return finishUpgrade(
      req,
      {
        ...(socketCtx.protocol
          ? { headers: { "sec-websocket-protocol": socketCtx.protocol } }
          : {}),
        data: { kind: "browser", attemptID, channel, path, ...socketCtx, accessToken },
      },
      new Response("Upgrade failed", { status: 500 }),
    );
  }

  async function upgradeConnector(req: UpgradeReq): Promise<UpgradeResult> {
    const data = runtimeHub.authorize(req.request, hashConnectorToken);
    if (!data || !(await runtimeController.authorizeConnector(req.request)))
      return handled(new Response("Unauthorized", { status: 401 }));
    return finishUpgrade(
      req,
      { data, headers: { "sec-websocket-protocol": RuntimeHub.protocol() } },
      new Response("Upgrade failed", { status: 500 }),
    );
  }

  return async function tryHandleWebSocketUpgrade(req: UpgradeReq): Promise<UpgradeResult> {
    const { pathname } = req.url;
    if (pathname === "/internal/runtime-connect") return upgradeConnector(req);
    if (req.request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return { handled: false };
    if (pathname === "/internal/ssh-gateway/stream") return upgradeSSH(req);
    if (pathname === "/api/voice/stream") return upgradeVoice(req);
    const voiceLive = pathname.match(AGENT_VOICE_LIVE_RE);
    if (voiceLive) return upgradeVoiceLive(req, voiceLive[1], voiceLive[2]);
    const vnc = pathname.match(PREVIEW_VNC_RE);
    if (vnc) return upgradeVnc(req, vnc[1]);
    if (developerIDEEdge.matches(pathname)) return upgradeEditor(req);
    const appSocket = pathname.match(APP_SOCKET_RE);
    return appSocket ? upgradeApp(req, appSocket) : { handled: false };
  };
}

function createWebSocketHandlers(
  app: KabiroTransportServices,
  onOpen: () => void,
  onClose: () => void,
) {
  type SpecKind = "voice-stream" | "agent-voice-live" | "desktop-vnc" | "developer-editor";
  type SpecHandler = {
    open(s: ServerWebSocket<never>): void;
    message(s: ServerWebSocket<never>, m: string | Buffer<ArrayBuffer>): void;
    close(s: ServerWebSocket<never>): void;
  };
  const spec: Record<SpecKind, SpecHandler | undefined> = {
    "voice-stream": app.voiceStreamHandler,
    "agent-voice-live": app.agentVoiceLiveHandler,
    "desktop-vnc": app.desktopVncHandler,
    "developer-editor": app.developerIDEEdge,
  };
  const isSpec = (k: KabiroSocketData["kind"]): k is SpecKind => Object.hasOwn(spec, k);
  const isRevoked = (d: KabiroSocketData) =>
    d.kind === "browser" && d.accessToken !== undefined && !app.runtimeAccess.has(d.accessToken);

  return {
    maxPayloadLength: 12 << 20,
    open(s: ServerWebSocket<KabiroSocketData>) {
      onOpen();
      if (isSpec(s.data.kind)) return spec[s.data.kind]?.open(s as never);
      if (isRevoked(s.data)) return s.close(1008, "Runtime access revoked");
      app.runtimeHub.open(s as ServerWebSocket<RuntimeSocketData>);
    },
    message(s: ServerWebSocket<KabiroSocketData>, m: string | Buffer<ArrayBuffer>) {
      if (isSpec(s.data.kind)) return spec[s.data.kind]?.message(s as never, m);
      if (isRevoked(s.data)) {
        s.close(1008, "Runtime access revoked");
        return app.runtimeHub.close(s as ServerWebSocket<RuntimeSocketData>);
      }
      app.runtimeHub.message(s as ServerWebSocket<RuntimeSocketData>, m);
    },
    close(s: ServerWebSocket<KabiroSocketData>) {
      onClose();
      if (isSpec(s.data.kind)) return spec[s.data.kind]?.close(s as never);
      app.runtimeHub.close(s as ServerWebSocket<RuntimeSocketData>);
      if (s.data.kind === "browser" && s.data.channel === "ssh" && s.data.accessToken)
        app.runtimeAccess.revoke(s.data.accessToken);
    },
  };
}

function isInternalMetricsRequest(request: Request, publicHostname: string): boolean {
  if (request.headers.get("x-forwarded-host") || request.headers.get("x-forwarded-for"))
    return false;
  const host = (request.headers.get("host") ?? "").split(":")[0]?.toLowerCase() ?? "";
  if (!host || host === publicHostname || host.endsWith(`.runtime.${publicHostname}`)) return false;
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "[::1]" ||
    host.endsWith(".svc") ||
    host.endsWith(".svc.cluster.local") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
  );
}

function renderMetrics(c: {
  httpRequestsTotal: number;
  httpErrorsTotal: number;
  activeWebSockets: number;
}) {
  const mem = process.memoryUsage();
  const rows = [
    ["kabiro_up", "gauge", "Whether Kabiro HTTP server is running.", 1],
    [
      "kabiro_process_uptime_seconds",
      "gauge",
      "Process uptime in seconds.",
      process.uptime().toFixed(3),
    ],
    ["kabiro_process_resident_memory_bytes", "gauge", "Resident set size in bytes.", mem.rss],
    ["kabiro_process_heap_used_bytes", "gauge", "JS heap used in bytes.", mem.heapUsed],
    ["kabiro_http_requests_total", "counter", "Total HTTP requests handled.", c.httpRequestsTotal],
    ["kabiro_http_errors_total", "counter", "Total 5xx HTTP responses.", c.httpErrorsTotal],
    ["kabiro_websockets_active", "gauge", "Active WebSocket connections.", c.activeWebSockets],
  ] as const;
  return new Response(
    `${rows.map(([n, t, h, v]) => `# HELP ${n} ${h}\n# TYPE ${n} ${t}\n${n} ${v}`).join("\n")}\n`,
    {
      status: 200,
      headers: {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

export function startKabiroTransport(app: KabiroTransportServices) {
  const { database, helmRelease, kabiroHost, kabiroOrigin, kabiroPort, workspaceSSHGateway } = app;
  const parsedOrigin = parseKabiroOrigin(kabiroOrigin);
  void app.readInvalidationHub?.start().catch((cause) => {
    logFailure("Read invalidation hub failed to start", cause, { component: "transport" });
  });
  const protocols = createKabiroProtocols(app);
  const resolvedPort = Number(kabiroPort ?? process.env["KABIRO_PORT"] ?? 3000);
  const hasHelmRelease = () => Boolean(helmRelease ?? process.env["KABIRO_HELM_RELEASE"]);
  const counters = { httpRequestsTotal: 0, httpErrorsTotal: 0, activeWebSockets: 0 };
  const tryUpgrade = createWebSocketUpgradeDispatcher(app, hasHelmRelease);

  function dispatchProtocol(pathname: string, request: Request): Promise<Response> | undefined {
    if (pathname === "/api" || pathname.startsWith("/api/")) return protocols.api(request);
    if (pathname === "/runtime" || pathname.startsWith("/runtime/"))
      return protocols.runtime(request);
    if (pathname === "/editor" || pathname.startsWith("/editor/")) return protocols.editor(request);
    if (pathname === "/internal" || pathname.startsWith("/internal/"))
      return protocols.internal(request);
    if (pathname === "/health" || pathname.startsWith("/health/")) return protocols.health(request);
    if (pathname === "/hooks" || pathname.startsWith("/hooks/")) return protocols.hooks(request);
    return undefined;
  }

  async function tryDirectRoute(
    req: Request,
    connReq: Request,
    url: URL,
  ): Promise<Response | undefined> {
    if (req.method === "GET") {
      if (url.pathname === "/metrics")
        return isInternalMetricsRequest(connReq, parsedOrigin.hostname)
          ? renderMetrics(counters)
          : new Response("Not found", { status: 404 });
      if (MCP_RESOURCE_PATHS.has(url.pathname))
        return json(await app.kabiroAuth.mcpResourceMetadata());
      if (MCP_DISCOVERY_PATHS.has(url.pathname)) return json(await app.kabiroAuth.mcpDiscovery());
    }
    if (url.pathname === "/internal/ssh-gateway/authorize" && req.method === "POST") {
      if (hasHelmRelease() && (await installationInMaintenance(database)))
        return json({ error: "Kabiro is in maintenance" }, 503);
      if (!workspaceSSHGateway) return json({ error: "Workspace SSH gateway is unavailable" }, 404);
      return workspaceSSHGateway.authorize(req);
    }
    return undefined;
  }

  const servers = serveKabiro<KabiroSocketData>(kabiroHost, {
    port: resolvedPort,
    maxRequestBodySize: maximumHTTPRequestBytes,
    idleTimeout: 180,
    async fetch(connectionRequest, server) {
      counters.httpRequestsTotal++;
      const { request, url, originApp } = resolveTransportRequest(connectionRequest, parsedOrigin);
      if (BUILD_BROWSER_RE.test(url.pathname)) server.timeout(request, 270);

      const direct = await tryDirectRoute(request, connectionRequest, url);
      if (direct) return direct;

      try {
        const up = await tryUpgrade({ request, connectionRequest, url, server, originApp });
        if (up.handled) return up.response;
      } catch (cause) {
        if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
        counters.httpErrorsTotal++;
        logFailure("WebSocket upgrade failed", cause, {
          component: "transport",
          path: url.pathname,
        });
        return json({ error: "WebSocket upgrade failed" }, 500);
      }

      const protocolResponse =
        url.pathname === "/_server" || url.pathname.startsWith("/_server/")
          ? app.serverFunctionEndpoint(request)
          : (dispatchProtocol(url.pathname, request) ?? app.staticAssets(request));
      const response = await protocolResponse;
      if (response.status >= 500) counters.httpErrorsTotal++;
      return response;
    },
    websocket: createWebSocketHandlers(
      app,
      () => {
        counters.activeWebSockets++;
      },
      () => {
        counters.activeWebSockets = Math.max(0, counters.activeWebSockets - 1);
      },
    ),
  });

  const sshConfig = workspaceSSHGateway?.publicConfig();
  if (workspaceSSHGateway && sshConfig?.enabled && servers[0]?.port) {
    void workspaceSSHGateway
      .startProcess({ httpPort: servers[0].port, listenPort: sshConfig.port })
      .then((info) =>
        console.info(
          `Kabiro SSH gateway listening on ${info.listenAddr} (${info.hostKeyFingerprint})`,
        ),
      )
      .catch((cause) => console.error("Kabiro SSH gateway failed to start:", cause));
  }
  return servers;
}
