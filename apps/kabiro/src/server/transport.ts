import { runtimeWriteAuthorityIn } from "../access/change-writer";
import { json, maximumHTTPRequestBytes } from "../http";
import { serveKabiro } from "../http-listener";
import { installationInMaintenance } from "../installation/maintenance";
import { kabiroRequestURL } from "../request-origin";
import { createRuntimeWriterBoundary } from "../runtime/browser-writer";
import { runtimeAppRequest } from "../runtime-app-request";
import { runtimeAppOriginRoute } from "../runtime-origins";
import { createKabiroProtocols } from "./protocols";
import {
  createWebSocketHandlers,
  createWebSocketUpgradeDispatcher,
  type KabiroSocketData,
  type KabiroTransportServices,
} from "./transport-websocket";

const BUILD_BROWSER_PATTERN = /^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const PROTOCOL_ROUTE_PATTERN = /^\/(?:api|internal|runtime|editor|health|hooks)(?:\/|$)/;
const MCP_RESOURCE_METADATA_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/mcp",
]);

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
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/oauth-authorization-server/api/auth"
    ) {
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

      const upgradeResult = await tryHandleWebSocketUpgrade({
        request: routedRequest,
        connectionRequest,
        url,
        server,
        originApp,
      });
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
