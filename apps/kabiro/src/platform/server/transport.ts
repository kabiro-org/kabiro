import type { Server, ServerWebSocket } from "bun";
import { hashConnectorToken } from "#domain/runtime";
import {
  appRuntimeSocketContext,
  RuntimeHub,
  type RuntimeSocketData,
} from "../../coding/runtime/hub";
import { CommandError } from "../../shared/command-error";
import type { KabiroApplication } from "./application";
import { compressResponse } from "./compression";
import { logFailure } from "./failure-log";
import {
  json,
  maximumHTTPRequestBytes,
  parseKabiroOrigin,
  requireNotInMaintenance,
  resolveTransportRequest,
} from "./http";
import { createKabiroProtocols, RUNTIME_ROUTE_RE } from "./protocols";

const IPV6_UNAVAILABLE = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"]);
const BUILD_BROWSER_RE = /^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

function isIPv6UnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && typeof error.code === "string") return IPV6_UNAVAILABLE.has(error.code);
  const msg =
    error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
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
  try {
    await Promise.race([
      drain,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, drainTimeoutMs);
        timer.unref();
      }),
    ]);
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

type UpgradeReq = {
  request: Request;
  connectionRequest: Request;
  url: URL;
  server: Server<RuntimeSocketData>;
  originApp: { attemptID: string; channel: string } | undefined;
};

const finishUpgrade = (
  req: UpgradeReq,
  options: { data: RuntimeSocketData; headers?: Record<string, string> },
  failure: Response,
): true | Response => (req.server.upgrade(req.connectionRequest, options) ? true : failure);

function createWebSocketUpgradeDispatcher(app: KabiroApplication) {
  const { developerIDEEdge, runtimeAccess, runtimeHub, runtimeReady, workspaceSSHGateway } = app;

  function upgradeSSH(req: UpgradeReq): true | Response {
    if (!workspaceSSHGateway) return json({ error: "Workspace SSH gateway is unavailable" }, 404);
    const authorized = workspaceSSHGateway.authorizeStream(req.request);
    if (authorized instanceof Response) return authorized;
    if (!req.server.upgrade(req.connectionRequest, { data: authorized })) {
      if (authorized.kind === "browser" && authorized.accessToken)
        runtimeAccess.revoke(authorized.accessToken);
      return json({ error: "Workspace SSH upgrade failed" }, 500);
    }
    return true;
  }

  async function upgradeEditor(req: UpgradeReq) {
    if (!req.url.pathname.includes("/__kabiro/"))
      return json({ error: "Editor socket is unavailable" }, 404);
    try {
      const data = await developerIDEEdge.executionSocketData(req.request);
      return data instanceof Response
        ? data
        : finishUpgrade(req, { data }, json({ error: "Editor connection failed" }, 500));
    } catch (cause) {
      return cause instanceof CommandError
        ? json({ error: cause.message }, cause.status)
        : json({ error: "Editor connection unavailable" }, 503);
    }
  }

  async function upgradeApp(req: UpgradeReq, match: RegExpMatchArray) {
    const [, attemptID, directChannel, previewChannel, suffix] = match;
    const channel = previewChannel ?? directChannel;
    const accessToken =
      attemptID && channel
        ? await runtimeAccess.authorize(req.request, attemptID, "app", channel)
        : undefined;
    if (!attemptID || !channel || !accessToken)
      return new Response("Runtime access required", { status: 401 });
    if (!(await runtimeReady(attemptID)))
      return new Response("Runtime is not ready", { status: 409 });
    if (previewChannel && !runtimeHub.hasAppChannel(attemptID, channel))
      return new Response("Declared App is not available", { status: 404 });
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

  return async (req: UpgradeReq): Promise<true | Response | undefined> => {
    const { pathname } = req.url;
    if (pathname === "/internal/runtime-connect") {
      const data = runtimeHub.authorize(req.request, hashConnectorToken);
      return data
        ? finishUpgrade(
            req,
            { data, headers: { "sec-websocket-protocol": RuntimeHub.protocol() } },
            new Response("Upgrade failed", { status: 500 }),
          )
        : new Response("Unauthorized", { status: 401 });
    }
    if (req.request.headers.get("upgrade")?.toLowerCase() !== "websocket") return undefined;
    if (pathname === "/internal/ssh-gateway/stream") return upgradeSSH(req);
    if (developerIDEEdge.matches(pathname)) return upgradeEditor(req);
    const appSocket = pathname.match(RUNTIME_ROUTE_RE);
    return appSocket ? upgradeApp(req, appSocket) : undefined;
  };
}

function isInternalMetricsRequest(request: Request, publicHostname: string): boolean {
  if (request.headers.get("x-forwarded-host") || request.headers.get("x-forwarded-for"))
    return false;
  const rawHost = (request.headers.get("host") ?? "").trim().toLowerCase();
  const host = rawHost.startsWith("[")
    ? rawHost.slice(0, rawHost.indexOf("]") + 1)
    : (rawHost.split(":")[0] ?? "");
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
  const { rss, heapUsed } = process.memoryUsage();
  const rows = [
    ["kabiro_up", "gauge", "Whether Kabiro HTTP server is running.", 1],
    [
      "kabiro_process_uptime_seconds",
      "gauge",
      "Process uptime in seconds.",
      process.uptime().toFixed(3),
    ],
    ["kabiro_process_resident_memory_bytes", "gauge", "Resident set size in bytes.", rss],
    ["kabiro_process_heap_used_bytes", "gauge", "JS heap used in bytes.", heapUsed],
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

export function startKabiroTransport(app: KabiroApplication) {
  const { database, helmRelease, kabiroHost, kabiroOrigin, kabiroPort, workspaceSSHGateway } = app;
  const parsedOrigin = parseKabiroOrigin(kabiroOrigin);
  void app.readInvalidationHub?.start().catch((cause) => {
    logFailure("Read invalidation hub failed to start", cause, { component: "transport" });
  });
  const protocols = createKabiroProtocols(app);
  const counters = { httpRequestsTotal: 0, httpErrorsTotal: 0, activeWebSockets: 0 };
  const tryUpgrade = createWebSocketUpgradeDispatcher(app);
  const protocolRoutes: ReadonlyArray<readonly [string, (req: Request) => Promise<Response>]> = [
    ["/_server", app.serverFunctionEndpoint],
    ["/api", protocols.api],
    ["/runtime", protocols.runtime],
    ["/editor", protocols.editor],
    ["/internal", protocols.internal],
    ["/health", protocols.health],
    ["/hooks", protocols.hooks],
  ];
  const isRevoked = (d: RuntimeSocketData) =>
    d.kind === "browser" && d.accessToken !== undefined && !app.runtimeAccess.has(d.accessToken);

  async function tryDirectRoute(req: Request, connReq: Request, url: URL) {
    if (req.method === "GET" && url.pathname === "/metrics")
      return isInternalMetricsRequest(connReq, parsedOrigin.hostname)
        ? renderMetrics(counters)
        : new Response("Not found", { status: 404 });
    if (url.pathname === "/internal/ssh-gateway/authorize" && req.method === "POST") {
      const blocked = await requireNotInMaintenance(database, helmRelease);
      if (blocked) return blocked;
      return workspaceSSHGateway
        ? workspaceSSHGateway.authorize(req)
        : json({ error: "Workspace SSH gateway is unavailable" }, 404);
    }
    return undefined;
  }

  const servers = serveKabiro<RuntimeSocketData>(kabiroHost, {
    port: Number(kabiroPort ?? process.env["KABIRO_PORT"] ?? 3000),
    maxRequestBodySize: maximumHTTPRequestBytes,
    idleTimeout: 180,
    async fetch(connectionRequest, server) {
      counters.httpRequestsTotal++;
      const { request, url, originApp } = resolveTransportRequest(connectionRequest, parsedOrigin);
      if (BUILD_BROWSER_RE.test(url.pathname)) server.timeout(request, 270);
      const direct = await tryDirectRoute(request, connectionRequest, url);
      if (direct) return compressResponse(request, direct);
      try {
        const up = await tryUpgrade({ request, connectionRequest, url, server, originApp });
        if (up === true) return undefined;
        if (up) return up;
      } catch (cause) {
        if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
        counters.httpErrorsTotal++;
        logFailure("WebSocket upgrade failed", cause, {
          component: "transport",
          path: url.pathname,
        });
        return json({ error: "WebSocket upgrade failed" }, 500);
      }
      const route = protocolRoutes.find(
        ([prefix]) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
      );
      const response = await (route ? route[1](request) : app.staticAssets(request));
      if (response.status >= 500) counters.httpErrorsTotal++;
      return compressResponse(request, response, {
        streaming: !route || route[0] === "/runtime" || route[0] === "/internal",
      });
    },
    websocket: {
      maxPayloadLength: 12 << 20,
      perMessageDeflate: true,
      open(s: ServerWebSocket<RuntimeSocketData>) {
        counters.activeWebSockets++;
        if (isRevoked(s.data)) return s.close(1008, "Runtime access revoked");
        app.runtimeHub.open(s);
      },
      message(s: ServerWebSocket<RuntimeSocketData>, m: string | Buffer<ArrayBuffer>) {
        if (isRevoked(s.data)) {
          s.close(1008, "Runtime access revoked");
          return app.runtimeHub.close(s);
        }
        app.runtimeHub.message(s, m);
      },
      close(s: ServerWebSocket<RuntimeSocketData>) {
        counters.activeWebSockets = Math.max(0, counters.activeWebSockets - 1);
        app.runtimeHub.close(s);
        if (s.data.kind === "browser" && s.data.channel === "ssh" && s.data.accessToken)
          app.runtimeAccess.revoke(s.data.accessToken);
      },
    },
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
