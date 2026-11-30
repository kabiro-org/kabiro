import type { ServerWebSocket } from "bun";
import { hashConnectorToken } from "#runtime-domain/identity";
import { runtimeWriteAuthorityIn } from "../access/change-writer";
import { CommandError } from "../command-error";
import { json, maximumHTTPRequestBytes, sameFactoryOrigin } from "../http";
import { serveFactory } from "../http-listener";
import { installationInMaintenance } from "../installation/maintenance";
import { factoryRequestURL } from "../request-origin";
import { createRuntimeWriterBoundary } from "../runtime/browser-writer";
import {
  appRuntimeSocketContext,
  RuntimeHub,
  type RuntimeSocketData,
  theiaConnectionToken,
} from "../runtime/hub";
import { runtimeAppRequest } from "../runtime-app-request";
import { runtimeAppOriginRoute } from "../runtime-origins";
import {
  normalizeVoiceLanguage,
  normalizeVoicePrompt,
  type VoiceStreamSocketData,
} from "../voice/stream";
import type { DeveloperEditorSocketData } from "../workspace/developer-ide-edge";
import type { FactoryApplication } from "./application";
import { createFactoryProtocols, type FactoryProtocolServices } from "./protocols";

type FactoryTransportServices = FactoryProtocolServices &
  Pick<
    FactoryApplication,
    "factoryHost" | "startFetch" | "staticAssets" | "serverFunctionEndpoint"
  > & {
    voiceStreamHandler?: FactoryApplication["voiceStreamHandler"];
  };

export function startFactoryTransport(application: FactoryTransportServices) {
  const {
    accessController,
    database,
    developerIDEEdge,
    factoryHost,
    factoryOrigin,
    requireSession,
    runtimeAccess,
    runtimeController,
    runtimeHub,
    runtimeReady,
    voiceStreamHandler,
  } = application;
  const protocols = createFactoryProtocols(application);
  const { KABIRO_PORT } = process.env;
  type FactorySocketData = RuntimeSocketData | DeveloperEditorSocketData | VoiceStreamSocketData;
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
      "# HELP factory_up Whether the Factory HTTP server is running.",
      "# TYPE factory_up gauge",
      "factory_up 1",
      "# HELP factory_process_uptime_seconds Process uptime in seconds.",
      "# TYPE factory_process_uptime_seconds gauge",
      `factory_process_uptime_seconds ${process.uptime().toFixed(3)}`,
      "# HELP factory_process_resident_memory_bytes Resident set size in bytes.",
      "# TYPE factory_process_resident_memory_bytes gauge",
      `factory_process_resident_memory_bytes ${memory.rss}`,
      "# HELP factory_process_heap_used_bytes JS heap used in bytes.",
      "# TYPE factory_process_heap_used_bytes gauge",
      `factory_process_heap_used_bytes ${memory.heapUsed}`,
      "# HELP factory_http_requests_total Total HTTP requests handled.",
      "# TYPE factory_http_requests_total counter",
      `factory_http_requests_total ${httpRequestsTotal}`,
      "# HELP factory_http_errors_total Total 5xx HTTP responses.",
      "# TYPE factory_http_errors_total counter",
      `factory_http_errors_total ${httpErrorsTotal}`,
      "# HELP factory_websockets_active Active WebSocket connections.",
      "# TYPE factory_websockets_active gauge",
      `factory_websockets_active ${activeWebSockets}`,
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

  const servers = serveFactory<FactorySocketData>(factoryHost, {
    port: Number(KABIRO_PORT ?? 3000),
    maxRequestBodySize: maximumHTTPRequestBytes,
    idleTimeout: 180,
    async fetch(request, server) {
      httpRequestsTotal++;
      const connectionRequest = request;
      request = runtimeAppRequest(request, factoryOrigin);
      const url = factoryRequestURL(request, factoryOrigin);
      if (request.method === "GET" && url.pathname === "/metrics") {
        if (!isInternalMetricsRequest(connectionRequest, factoryOrigin))
          return new Response("Not found", { status: 404 });
        return renderPrometheusMetrics();
      }
      const originApp = runtimeAppOriginRoute(factoryOrigin, url);
      if (
        request.method === "GET" &&
        [
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-protected-resource/api/mcp",
        ].includes(url.pathname)
      )
        return json(await application.factoryAuth.mcpResourceMetadata());
      if (
        request.method === "GET" &&
        url.pathname === "/.well-known/oauth-authorization-server/api/auth"
      )
        return json(await application.factoryAuth.mcpDiscovery());
      if (/^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(url.pathname))
        // Cold image preparation has its own 180-second bound, followed by the
        // bounded container and cold Chrome setup. Do not time out transport first.
        server.timeout(request, 270);
      if (
        url.pathname === "/api/voice/stream" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        if (!sameFactoryOrigin(request)) {
          return json({ error: "Factory command origin is invalid" }, 403);
        }
        if (process.env["KABIRO_HELM_RELEASE"] && (await installationInMaintenance(database))) {
          return json(
            {
              error:
                "Factory is being updated. Your saved work is retained. Try again after maintenance.",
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
      if (
        developerIDEEdge.matches(url.pathname) &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        try {
          const data = url.pathname.includes("/__factory/")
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
      const factoryTerminalSocket = url.pathname.match(
        /^\/runtime\/([0-9a-f-]+)\/ide\/__factory\/terminal\/([a-zA-Z0-9_-]{1,64})$/,
      );
      if (factoryTerminalSocket && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const attemptID = factoryTerminalSocket[1];
        const terminalID = factoryTerminalSocket[2];
        const accessToken = attemptID
          ? await runtimeAccess.authorize(request, attemptID, "ide")
          : undefined;
        if (!attemptID || !accessToken) {
          return new Response("Runtime access required", { status: 401 });
        }
        if (!(await runtimeReady(attemptID))) {
          return new Response("Runtime is not ready", { status: 409 });
        }
        if (
          !server.upgrade(connectionRequest, {
            data: {
              kind: "browser",
              attemptID,
              channel: "terminal",
              path: `/${terminalID}`,
              accessToken,
            },
          })
        ) {
          return new Response("Upgrade failed", { status: 500 });
        }
        return undefined;
      }
      const appPreviewSocket = url.pathname.match(
        /^\/runtime\/([0-9a-f-]+)\/preview\/(app(?:-[a-z][a-z0-9-]{0,26})?)(\/.*)?$/,
      );
      if (appPreviewSocket && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const [, attemptID, appChannel, suffix] = appPreviewSocket;
        const accessToken = attemptID
          ? await runtimeAccess.authorize(request, attemptID, "app", appChannel)
          : undefined;
        if (!attemptID || !appChannel || !accessToken) {
          return new Response("Runtime access required", { status: 401 });
        }
        if (!(await runtimeReady(attemptID))) {
          return new Response("Runtime is not ready", { status: 409 });
        }
        if (!runtimeHub.hasAppChannel(attemptID, appChannel)) {
          return new Response("Declared App is not available", { status: 404 });
        }
        const socketContext = appRuntimeSocketContext(
          request,
          `${suffix || "/"}${url.search}`,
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
              path: `${suffix || "/"}${url.search}`,
              ...socketContext,
              accessToken,
            },
          })
        ) {
          return new Response("Upgrade failed", { status: 500 });
        }
        return undefined;
      }
      const channelSocket = url.pathname.match(/^\/runtime\/([0-9a-f-]+)\/(app|ide)(\/.*)?$/);
      if (channelSocket && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const [, attemptID, channel, suffix] = channelSocket;
        if (!attemptID || (channel !== "app" && channel !== "ide"))
          return new Response("Not found", { status: 404 });
        const accessToken = await runtimeAccess.authorize(request, attemptID, channel);
        if (!accessToken) return new Response("Runtime access required", { status: 401 });
        if (!(await runtimeReady(attemptID)))
          return new Response("Runtime is not ready", { status: 409 });
        const path = `${suffix || "/"}${url.search}`;
        const connectionToken =
          channel === "ide" ? theiaConnectionToken(request.headers) : undefined;
        const socketContext: { headers?: Record<string, string>; protocol?: string } =
          channel === "app"
            ? appRuntimeSocketContext(
                request,
                path,
                originApp?.attemptID === attemptID && originApp.channel === channel,
              )
            : {};
        if (
          !server.upgrade(connectionRequest, {
            ...(socketContext.protocol
              ? { headers: { "sec-websocket-protocol": socketContext.protocol } }
              : {}),
            data: {
              kind: "browser",
              attemptID,
              channel,
              path,
              accessToken,
              ...socketContext,
              ...(connectionToken ? { theiaConnectionToken: connectionToken } : {}),
            },
          })
        )
          return new Response("Upgrade failed", { status: 500 });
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
        if (socket.data.kind === "developer-editor")
          developerIDEEdge.close(socket as ServerWebSocket<DeveloperEditorSocketData>);
        else runtimeWriter.close(socket as ServerWebSocket<RuntimeSocketData>);
      },
    },
  });
  return servers;
}
