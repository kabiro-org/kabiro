import type { Server, ServerWebSocket } from "bun";
import { isSameAttemptAppOrigin } from "../../coding/runtime/app-headers";
import { appRuntimeSocketContext, type RuntimeSocketData } from "../../coding/runtime/hub";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";
import {
  json,
  maximumHTTPRequestBytes,
  parseKabiroOrigin,
  requireKabiroOrigin,
  resolveTransportRequest,
} from "./http";
import { createKabiroProtocols, isRuntimeReady, RUNTIME_ROUTE_RE } from "./protocols";

const IPV6_UNAVAILABLE = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"]);
const BUILD_BROWSER_RE = /^\/internal\/build-browser\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const BROWSER_APP_RE = /^\/internal\/browser-app\/([0-9a-f-]{36})\/([a-z][a-z0-9-]{0,31})(\/.*)?$/;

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
    clearTimeout(timer);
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

function renderMetrics(c: { http: number; errors: number; ws: number }) {
  const { rss, heapUsed } = process.memoryUsage();
  const body = `# HELP kabiro_up Whether Kabiro HTTP server is running.
# TYPE kabiro_up gauge
kabiro_up 1
# HELP kabiro_process_uptime_seconds Process uptime in seconds.
# TYPE kabiro_process_uptime_seconds gauge
kabiro_process_uptime_seconds ${process.uptime().toFixed(3)}
# HELP kabiro_process_resident_memory_bytes Resident set size in bytes.
# TYPE kabiro_process_resident_memory_bytes gauge
kabiro_process_resident_memory_bytes ${rss}
# HELP kabiro_process_heap_used_bytes JS heap used in bytes.
# TYPE kabiro_process_heap_used_bytes gauge
kabiro_process_heap_used_bytes ${heapUsed}
# HELP kabiro_http_requests_total Total HTTP requests handled.
# TYPE kabiro_http_requests_total counter
kabiro_http_requests_total ${c.http}
# HELP kabiro_http_errors_total Total 5xx HTTP responses.
# TYPE kabiro_http_errors_total counter
kabiro_http_errors_total ${c.errors}
# HELP kabiro_websockets_active Active WebSocket connections.
# TYPE kabiro_websockets_active gauge
kabiro_websockets_active ${c.ws}
`;
  return new Response(body, {
    headers: {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function createUpgradeDispatcher(app: KabiroApplication) {
  const { database, runtimeAccess, runtimeHub } = app;
  const workspaceSSHGateway = app.services.sshGateway;
  const finish = (
    req: UpgradeReq,
    opts: { data: RuntimeSocketData; headers?: Record<string, string> },
    fail: Response,
  ): true | Response => (req.server.upgrade(req.connectionRequest, opts) ? true : fail);

  async function upgradeWorkspaceIDE(req: UpgradeReq) {
    const badOrigin = requireKabiroOrigin(req.request, app.kabiroOrigin);
    if (badOrigin) return badOrigin;
    const session = await app.kabiroAuth.session(req.request);
    if (!session) return json({ error: "Authentication required" }, 401);
    const data = await app.developerIDERuntime.socketData(req.url.pathname, session.user.id, {
      sessionID: session.session.id,
      expiresAtMs: session.expiresAtMs,
    });
    return data
      ? finish(req, { data }, json({ error: "Editor connection failed" }, 500))
      : json({ error: "Editor socket is unavailable" }, 404);
  }

  const appSocketOwner = (grant: {
    userID: string;
    projectID: string;
    sessionID?: string | undefined;
    expires: number;
  }) => ({
    userID: grant.userID,
    projectID: grant.projectID,
    ...(grant.sessionID ? { sessionID: grant.sessionID } : {}),
    expiresAtMs: grant.expires,
  });

  async function upgradeApp(req: UpgradeReq, match: RegExpMatchArray) {
    const [, attemptID, directCh, previewCh, suffix] = match;
    const channel = previewCh ?? directCh;
    if (!attemptID || !channel) return new Response("Forbidden", { status: 403 });
    const scoped = req.originApp?.attemptID === attemptID && req.originApp.channel === channel;
    const origin = req.request.headers.get("origin");
    if (
      (!scoped && appRuntimeOrigin(app.kabiroOrigin, attemptID, channel) !== app.kabiroOrigin) ||
      !origin ||
      !isSameAttemptAppOrigin(origin, req.url, attemptID)
    )
      return new Response("Forbidden", { status: 403 });
    const accessToken = await runtimeAccess.authorize(req.request, attemptID, "app", channel);
    const grant = accessToken ? runtimeAccess.get(accessToken) : undefined;
    if (!accessToken || !grant) return new Response("Runtime access required", { status: 401 });
    if (!(await isRuntimeReady(database, attemptID)))
      return new Response("Runtime is not ready", { status: 409 });
    if (previewCh && !runtimeHub.hasAppChannel(attemptID, channel))
      return new Response("Declared App is not available", { status: 404 });
    const path = `${suffix || "/"}${req.url.search}`;
    const socketCtx = appRuntimeSocketContext(req.request, path, scoped);
    return finish(
      req,
      {
        ...(socketCtx.protocol
          ? { headers: { "sec-websocket-protocol": socketCtx.protocol } }
          : {}),
        data: { attemptID, channel, path, ...socketCtx, accessToken, owner: appSocketOwner(grant) },
      },
      new Response("Upgrade failed", { status: 500 }),
    );
  }

  return async (req: UpgradeReq): Promise<true | Response | undefined> => {
    if (req.request.headers.get("upgrade")?.toLowerCase() !== "websocket") return undefined;
    const { pathname } = req.url;
    if (pathname === "/internal/ssh-gateway/exec" || pathname === "/internal/ssh-gateway/tcp") {
      if (!workspaceSSHGateway) return json({ error: "Workspace SSH gateway is unavailable" }, 404);
      const auth = workspaceSSHGateway.authorizeStream(
        req.request,
        pathname.endsWith("/exec") ? "/exec" : "/tcp",
      );
      return auth instanceof Response
        ? auth
        : finish(req, { data: auth }, json({ error: "Workspace SSH upgrade failed" }, 500));
    }
    const browserApp = pathname.match(BROWSER_APP_RE);
    if (browserApp) {
      const upgraded = app.substrateBrowsers.socketData(
        req.request,
        browserApp[1] as string,
        browserApp[2] as string,
        `${browserApp[3] || "/"}${req.url.search}`,
      );
      return upgraded
        ? finish(req, upgraded, new Response("Upgrade failed", { status: 500 }))
        : new Response("Forbidden", { status: 403 });
    }
    if (app.developerIDERuntime.matchesSocket(pathname)) return upgradeWorkspaceIDE(req);
    const match = pathname.match(RUNTIME_ROUTE_RE);
    return match ? upgradeApp(req, match) : undefined;
  };
}

export function startKabiroTransport(app: KabiroApplication) {
  const { kabiroHost, kabiroOrigin, kabiroPort, runtimeAccess, runtimeHub } = app;
  const workspaceSSHGateway = app.services.sshGateway;
  const parsedOrigin = parseKabiroOrigin(kabiroOrigin);
  void app.readInvalidationHub
    ?.start()
    .catch((cause) =>
      logFailure("Read invalidation hub failed to start", cause, { component: "transport" }),
    );
  const protocols = createKabiroProtocols(app);
  const counters = { http: 0, errors: 0, ws: 0 };
  const tryUpgrade = createUpgradeDispatcher(app);
  const routes: ReadonlyArray<readonly [string, (req: Request) => Promise<Response>]> = [
    ["/_rpc", app.rpcEndpoint],
    ["/api", protocols.api],
    ["/runtime", protocols.runtime],
    ["/internal", protocols.internal],
    ["/health", protocols.health],
    ["/hooks", protocols.hooks],
  ];
  const isRevoked = (d: RuntimeSocketData) =>
    (d.accessToken !== undefined && !runtimeAccess.has(d.accessToken)) ||
    (d.owner?.expiresAtMs !== undefined && d.owner.expiresAtMs <= Date.now());

  const servers = serveKabiro<RuntimeSocketData>(kabiroHost, {
    port: Number(kabiroPort ?? process.env["KABIRO_PORT"] ?? 3000),
    maxRequestBodySize: maximumHTTPRequestBytes,
    idleTimeout: 180,
    async fetch(connectionRequest, server) {
      counters.http++;
      const { request, url, originApp } = resolveTransportRequest(connectionRequest, parsedOrigin);
      if (BUILD_BROWSER_RE.test(url.pathname)) server.timeout(request, 270);
      if (/^\/internal\/kabiro-mcp\//.test(url.pathname)) server.timeout(request, 600);
      else if (/^\/internal\/mcp-proxy\//.test(url.pathname)) server.timeout(request, 180);
      if (request.method === "GET" && url.pathname === "/metrics")
        return isInternalMetricsRequest(connectionRequest, parsedOrigin.hostname)
          ? renderMetrics(counters)
          : new Response("Not found", { status: 404 });
      try {
        const up = await tryUpgrade({ request, connectionRequest, url, server, originApp });
        if (up === true) return undefined;
        if (up) return up;
      } catch (cause) {
        if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
        counters.errors++;
        logFailure("WebSocket upgrade failed", cause, {
          component: "transport",
          path: url.pathname,
        });
        return json({ error: "WebSocket upgrade failed" }, 500);
      }
      const route = routes.find(
        ([prefix]) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
      );
      const response = await (route ? route[1](request) : app.staticAssets(request));
      if (response.status >= 500) counters.errors++;
      return response;
    },
    websocket: {
      maxPayloadLength: 12 << 20,
      perMessageDeflate: true,
      open(s: ServerWebSocket<RuntimeSocketData>) {
        counters.ws++;
        if (isRevoked(s.data)) return s.close(1008, "Runtime access revoked");
        runtimeHub.open(s);
      },
      message(s: ServerWebSocket<RuntimeSocketData>, m: string | Buffer<ArrayBuffer>) {
        if (isRevoked(s.data)) {
          s.close(1008, "Runtime access revoked");
          return runtimeHub.close(s);
        }
        runtimeHub.message(s, m);
      },
      close(s: ServerWebSocket<RuntimeSocketData>) {
        counters.ws = Math.max(0, counters.ws - 1);
        runtimeHub.close(s);
      },
    },
  });

  const sshConfig = workspaceSSHGateway?.publicConfig();
  if (workspaceSSHGateway && sshConfig?.enabled && servers[0]?.port) {
    void workspaceSSHGateway
      .startProcess({ httpPort: servers[0].port, listenPort: sshConfig.port })
      .then(
        (info) =>
          info &&
          console.info(
            `Kabiro SSH gateway listening on ${info.listenAddr} (${info.hostKeyFingerprint})`,
          ),
      )
      .catch((cause) => console.error("Kabiro SSH gateway failed to start:", cause));
  }
  return servers;
}
