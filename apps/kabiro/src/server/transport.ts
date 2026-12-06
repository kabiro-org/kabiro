import type { ServerWebSocket } from "bun";
import { hashConnectorToken } from "#domain/runtime/identity";
import { runtimeWriteAuthorityIn } from "../access/change-writer";
import { CommandError } from "../command-error";
import { json, maximumHTTPRequestBytes, sameKabiroOrigin } from "../http";
import { serveKabiro } from "../http-listener";
import { installationInMaintenance } from "../installation/maintenance";
import { kabiroRequestURL } from "../request-origin";
import type { DesktopVncSocketData } from "../runtime/api";
import { createRuntimeWriterBoundary } from "../runtime/browser-writer";
import { appRuntimeSocketContext, RuntimeHub, type RuntimeSocketData } from "../runtime/hub";
import { runtimeAppRequest } from "../runtime-app-request";
import { runtimeAppOriginRoute } from "../runtime-origins";
import {
  normalizeVoiceLanguage,
  normalizeVoicePrompt,
  type VoiceStreamSocketData,
} from "../voice/stream";
import type { DeveloperEditorSocketData } from "../workspace/developer-ide-edge";
import type { KabiroApplication } from "./application";
import { createKabiroProtocols, type KabiroProtocolServices } from "./protocols";

type KabiroTransportServices = KabiroProtocolServices &
  Pick<
    KabiroApplication,
    "kabiroHost" | "runtimeController" | "startFetch" | "staticAssets" | "serverFunctionEndpoint"
  > & {
    voiceStreamHandler?: KabiroApplication["voiceStreamHandler"];
    desktopVncHandler?: KabiroApplication["desktopVncHandler"];
    workspaceSSHGateway?: KabiroApplication["workspaceSSHGateway"];
  };

export function startKabiroTransport(application: KabiroTransportServices) {
  const {
    accessController,
    database,
    desktopVncHandler,
    developerIDEEdge,
    kabiroHost,
    kabiroOrigin,
    requireSession,
    runtimeAccess,
    runtimeController,
    runtimeHub,
    runtimeReady,
    voiceStreamHandler,
    workspaceSSHGateway,
  } = application;
  const protocols = createKabiroProtocols(application);
  const { KABIRO_PORT } = process.env;
  type KabiroSocketData =
    | RuntimeSocketData
    | DeveloperEditorSocketData
    | VoiceStreamSocketData
    | DesktopVncSocketData;
  const runtimeWriter = createRuntimeWriterBoundary(runtimeHub, async (data, send) => {
    if (data.kind !== "browser" || !data.accessToken)
      throw new Error("Interactive identity is required");
    const accessToken = data.accessToken;
    const userID = await runtimeAccess.user(accessToken);
    await database.client.begin(async (sql) => {
      await runtimeWriteAuthorityIn(sql, data.attemptID, userID);
      if (!runtimeAccess.has(accessToken)) throw new Error("Interactive access revoked");
      send();
    });
  });
  let httpRequestsTotal = 0;
  let httpErrorsTotal = 0;
  let activeWebSockets = 0;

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

  function renderPrometheusMetrics(): Response {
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
      `kabiro_http_requests_total ${httpRequestsTotal}`,
      "# HELP kabiro_http_errors_total Total 5xx HTTP responses.",
      "# TYPE kabiro_http_errors_total counter",
      `kabiro_http_errors_total ${httpErrorsTotal}`,
      "# HELP kabiro_websockets_active Active WebSocket connections.",
      "# TYPE kabiro_websockets_active gauge",
      `kabiro_websockets_active ${activeWebSockets}`,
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

  const servers = serveKabiro<KabiroSocketData>(kabiroHost, {
    port: Number(KABIRO_PORT ?? 3000),
    maxRequestBodySize: maximumHTTPRequestBytes,
    idleTimeout: 180,
    async fetch(request, server) {
      httpRequestsTotal++;
      const connectionRequest = request;
      request = runtimeAppRequest(request, kabiroOrigin);
      const url = kabiroRequestURL(request, kabiroOrigin);
      if (request.method === "GET" && url.pathname === "/metrics") {
        if (!isInternalMetricsRequest(connectionRequest, kabiroOrigin))
          return new Response("Not found", { status: 404 });
        return renderPrometheusMetrics();
      }
      const originApp = runtimeAppOriginRoute(kabiroOrigin, url);
      if (
        request.method === "GET" &&
        [
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-protected-resource/api/mcp",
        ].includes(url.pathname)
      )
        return json(await application.kabiroAuth.mcpResourceMetadata());
      if (
        request.method === "GET" &&
        url.pathname === "/.well-known/oauth-authorization-server/api/auth"
      )
        return json(await application.kabiroAuth.mcpDiscovery());
      if (/^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(url.pathname))
        // Cold image preparation has its own 180-second bound, followed by the
        // bounded container and cold Chrome setup. Do not time out transport first.
        server.timeout(request, 270);
      if (url.pathname === "/internal/ssh-gateway/authorize" && request.method === "POST") {
        if (process.env["KABIRO_HELM_RELEASE"] && (await installationInMaintenance(database))) {
          return json({ error: "Kabiro is in maintenance" }, 503);
        }
        if (!workspaceSSHGateway)
          return json({ error: "Workspace SSH gateway is unavailable" }, 404);
        return workspaceSSHGateway.authorize(request);
      }
      if (
        url.pathname === "/internal/ssh-gateway/stream" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        if (!workspaceSSHGateway)
          return json({ error: "Workspace SSH gateway is unavailable" }, 404);
        const authorized = workspaceSSHGateway.authorizeStream(request);
        if (authorized instanceof Response) return authorized;
        if (!server.upgrade(connectionRequest, { data: authorized })) {
          if (authorized.kind === "browser" && authorized.accessToken)
            runtimeAccess.revoke(authorized.accessToken);
          return json({ error: "Workspace SSH upgrade failed" }, 500);
        }
        return undefined;
      }
      if (
        url.pathname === "/api/voice/stream" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        if (!sameKabiroOrigin(request)) {
          return json({ error: "Kabiro command origin is invalid" }, 403);
        }
        if (process.env["KABIRO_HELM_RELEASE"] && (await installationInMaintenance(database))) {
          return json(
            {
              error:
                "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
            },
            503,
            { "retry-after": "30" },
          );
        }
        const session = await requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        try {
          await accessController.authorizeAPI(request, session.user.id);
        } catch (cause) {
          if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
          return json({ error: "Voice stream authorization failed" }, 503);
        }
        if (!voiceStreamHandler?.enabled) {
          return json(
            {
              code: "voice.not_configured",
              error:
                "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
            },
            503,
          );
        }
        const language = normalizeVoiceLanguage(url.searchParams.get("language"));
        const prompt = normalizeVoicePrompt(url.searchParams.get("prompt"));
        if (
          !server.upgrade(connectionRequest, {
            data: {
              kind: "voice-stream",
              userID: session.user.id,
              ...(language ? { language } : {}),
              ...(prompt ? { prompt } : {}),
            },
          })
        ) {
          return json({ error: "Voice stream upgrade failed" }, 500);
        }
        return undefined;
      }
      const liveVncMatch = url.pathname.match(/^\/api\/changes\/([0-9a-f-]+)\/review\/live-vnc$/);
      if (liveVncMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (!sameKabiroOrigin(request))
          return json({ error: "Cross-origin WebSocket rejected" }, 403);
        const session = await requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        try {
          await accessController.authorizeAPI(request, session.user.id);
        } catch (cause) {
          if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
          return json({ error: "Live QA desktop authorization failed" }, 503);
        }
        const sessionId = url.searchParams.get("sessionId") ?? undefined;
        if (!desktopVncHandler || !sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
          return json({ error: "Live QA desktop stream is unavailable" }, 404);
        }
        const vncProto = request.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .map((value) => value.trim())
          .find((value) => value === "binary");
        if (
          !server.upgrade(connectionRequest, {
            ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
            data: {
              kind: "desktop-vnc",
              mode: "qa-live",
              readOnly: true,
              userID: session.user.id,
              sessionId,
            },
          })
        ) {
          return json({ error: "Live QA desktop upgrade failed" }, 500);
        }
        return undefined;
      }
      const previewVncMatch = url.pathname.match(/^\/runtime\/([0-9a-f-]+)\/desktop\/vnc$/);
      if (previewVncMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (!sameKabiroOrigin(request))
          return json({ error: "Cross-origin WebSocket rejected" }, 403);
        const session = await requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        const attemptID = previewVncMatch[1];
        if (!attemptID || !desktopVncHandler)
          return json({ error: "Remote desktop preview is unavailable" }, 404);
        try {
          await accessController.authorizeAPI(request, session.user.id);
        } catch (cause) {
          if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
          return json({ error: "Remote desktop authorization failed" }, 503);
        }
        if (!(await runtimeReady(attemptID))) {
          return json({ error: "Runtime is not ready" }, 409);
        }
        const vncProto = request.headers
          .get("sec-websocket-protocol")
          ?.split(",")
          .map((value) => value.trim())
          .find((value) => value === "binary");
        if (
          !server.upgrade(connectionRequest, {
            ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
            data: {
              kind: "desktop-vnc",
              mode: "preview",
              readOnly: false,
              userID: session.user.id,
              attemptID,
            },
          })
        ) {
          return json({ error: "Remote desktop preview upgrade failed" }, 500);
        }
        return undefined;
      }
      if (
        developerIDEEdge.matches(url.pathname) &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        try {
          const data = url.pathname.includes("/__kabiro/")
            ? await developerIDEEdge.executionSocketData(request)
            : await developerIDEEdge.socketData(request);
          if (data instanceof Response) return data;
          if (!server.upgrade(connectionRequest, { data }))
            return json({ error: "Editor connection failed" }, 500);
          return undefined;
        } catch (cause) {
          if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
          return json({ error: "Editor connection unavailable" }, 503);
        }
      }
      if (url.pathname === "/internal/runtime-connect") {
        const data = runtimeHub.authorize(request, hashConnectorToken);
        if (!data || !(await runtimeController.authorizeConnector(request)))
          return new Response("Unauthorized", { status: 401 });
        if (
          !server.upgrade(connectionRequest, {
            data,
            headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
          })
        ) {
          return new Response("Upgrade failed", { status: 500 });
        }
        return undefined;
      }
      const appSocket = url.pathname.match(
        /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/,
      );
      if (appSocket && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const [, attemptID, directChannel, previewChannel, suffix] = appSocket;
        const appChannel = previewChannel ?? directChannel;
        const accessToken =
          attemptID && appChannel
            ? await runtimeAccess.authorize(request, attemptID, "app", appChannel)
            : undefined;
        if (!attemptID || !appChannel || !accessToken) {
          return new Response("Runtime access required", { status: 401 });
        }
        if (!(await runtimeReady(attemptID))) {
          return new Response("Runtime is not ready", { status: 409 });
        }
        if (previewChannel && !runtimeHub.hasAppChannel(attemptID, appChannel)) {
          return new Response("Declared App is not available", { status: 404 });
        }
        const path = `${suffix || "/"}${url.search}`;
        const socketContext = appRuntimeSocketContext(
          request,
          path,
          originApp?.attemptID === attemptID && originApp.channel === appChannel,
        );
        if (
          !server.upgrade(connectionRequest, {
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
          })
        ) {
          return new Response("Upgrade failed", { status: 500 });
        }
        return undefined;
      }
      if (url.pathname === "/_server" || url.pathname.startsWith("/_server/")) {
        const res = await application.serverFunctionEndpoint(request);
        if (res.status >= 500) httpErrorsTotal++;
        return res;
      }
      if (/^\/(?:api|internal|runtime|editor|health|hooks)(?:\/|$)/.test(url.pathname)) {
        const res = await application.startFetch(request, { context: { protocols } });
        if (res.status >= 500) httpErrorsTotal++;
        return res;
      }
      const res = await application.staticAssets(request);
      if (res.status >= 500) httpErrorsTotal++;
      return res;
    },
    websocket: {
      maxPayloadLength: 12 << 20,
      open(socket) {
        activeWebSockets++;
        if (socket.data.kind === "voice-stream") {
          voiceStreamHandler?.open(socket as ServerWebSocket<VoiceStreamSocketData>);
          return;
        }
        if (socket.data.kind === "desktop-vnc") {
          desktopVncHandler?.open(socket as ServerWebSocket<DesktopVncSocketData>);
          return;
        }
        if (socket.data.kind === "developer-editor") {
          developerIDEEdge.open(socket as ServerWebSocket<DeveloperEditorSocketData>);
          return;
        }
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
      message(socket, message) {
        if (socket.data.kind === "voice-stream") {
          voiceStreamHandler?.message(socket as ServerWebSocket<VoiceStreamSocketData>, message);
          return;
        }
        if (socket.data.kind === "desktop-vnc") {
          desktopVncHandler?.message(socket as ServerWebSocket<DesktopVncSocketData>, message);
          return;
        }
        if (socket.data.kind === "developer-editor")
          developerIDEEdge.message(socket as ServerWebSocket<DeveloperEditorSocketData>, message);
        else runtimeWriter.message(socket as ServerWebSocket<RuntimeSocketData>, message);
      },
      close(socket) {
        activeWebSockets = Math.max(0, activeWebSockets - 1);
        if (socket.data.kind === "voice-stream") {
          voiceStreamHandler?.close(socket as ServerWebSocket<VoiceStreamSocketData>);
          return;
        }
        if (socket.data.kind === "desktop-vnc") {
          desktopVncHandler?.close(socket as ServerWebSocket<DesktopVncSocketData>);
          return;
        }
        if (socket.data.kind === "developer-editor")
          developerIDEEdge.close(socket as ServerWebSocket<DeveloperEditorSocketData>);
        else {
          runtimeWriter.close(socket as ServerWebSocket<RuntimeSocketData>);
          if (
            socket.data.kind === "browser" &&
            socket.data.channel === "ssh" &&
            socket.data.accessToken
          )
            runtimeAccess.revoke(socket.data.accessToken);
        }
      },
    },
  });
  const sshConfig = workspaceSSHGateway?.publicConfig();
  const primaryPort = servers[0]?.port;
  if (workspaceSSHGateway && sshConfig?.enabled && primaryPort) {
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
  return servers;
}
