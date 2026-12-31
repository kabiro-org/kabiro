import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readWorkspaceCompute } from "../../coding/runtime/actor-lifecycle";
import { authorizeRuntimeSourceIn, scopeAppCookies } from "../../coding/runtime/api";
import { authorizeCompanionSourceIn } from "../../coding/runtime/companion-repositories";
import { runtimeDocumentRequest } from "../../coding/runtime/demand";
import {
  previewAttachmentFailure,
  previewBridgeResponse,
  scopeRuntimeEmbedding,
} from "../../coding/runtime/embedding";
import {
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "../../coding/runtime/git-http";
import { personalGitRepository } from "../../coding/workspace/personal-git";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
import {
  proxyRuntimeMCP,
  runtimeMCPAuthority,
  runtimeMCPRequestSession,
  validRuntimeMCPCall,
  validRuntimeMCPRequest,
} from "../../integrations/mcp/runtime";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin, runtimeAppOriginRoute } from "../../shared/runtime-origins";
import { requireRuntimeIn } from "../access/authority";
import type { KabiroApplication } from "./application";
import { json, protocolFailure, requireKabiroOrigin, wrapProtocolHandler } from "./http";

type AuthSession = NonNullable<Awaited<ReturnType<KabiroApplication["kabiroAuth"]["session"]>>>;

export const RUNTIME_ROUTE_RE =
  /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/;
const RUNTIME_ACCESS_RE =
  /^\/runtime\/([0-9a-f-]+)\/(app|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))\//;
const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);
const WIKI_EVENT_RE = /^\/api\/wiki\/source-events\/([0-9a-f-]{36})$/;
const UUID_RE = /^[a-f0-9-]{36}$/;
const NO_STORE = { "cache-control": "no-store" } as const;

const notFound = () => new Response("Not found", { status: 404 });
const redirect = (location: string) =>
  new Response(null, {
    status: 302,
    headers: { location, "cache-control": "private, no-store", "referrer-policy": "no-referrer" },
  });

export async function isRuntimeReady(
  database: KabiroApplication["database"],
  attemptID: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await readWorkspaceCompute(database.db, attemptID, undefined, signal))?.state === "ready";
}

async function handleRuntimeAccess(
  app: KabiroApplication,
  session: AuthSession,
  url: URL,
  request: Request,
): Promise<Response> {
  const fetchSite = request.headers.get("sec-fetch-site");
  const userNavigation =
    request.headers.get("sec-fetch-mode") === "navigate" &&
    request.headers.get("sec-fetch-dest") === "document" &&
    request.headers.get("sec-fetch-user") === "?1";
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none" && !userNavigation)
    return json({ error: "Forbidden" }, 403);
  const path = url.searchParams.get("path");
  const [, attemptID, route, previewChannel] = path?.match(RUNTIME_ACCESS_RE) ?? [];
  if (!path || !attemptID || !route) return json({ error: "Runtime path is invalid" }, 400);
  const projectID = await requireRuntimeIn(app.database.db, session.user.id, attemptID, "app");
  if (!(await app.demandRuntime(attemptID, session.user.id, request.signal)))
    return json({ error: "Runtime is not ready" }, 409);
  if (previewChannel && !app.runtimeHub.hasAppChannel(attemptID, previewChannel))
    return json({ error: "Declared App is not available" }, 404);
  const appChannel = previewChannel ?? "app";
  const bootstrapExpiry = Date.now() + 60_000;
  const sessionExpiry =
    typeof session.expiresAtMs === "number" && Number.isFinite(session.expiresAtMs)
      ? session.expiresAtMs
      : undefined;
  const token = await app.runtimeAccess.issue({
    attemptID,
    authorizedProjectID: projectID,
    channel: "app",
    appChannel,
    userID: session.user.id,
    sessionID: session.session.id,
    ...(sessionExpiry !== undefined ? { sessionExpiresAtMs: sessionExpiry } : {}),
    expires:
      sessionExpiry !== undefined ? Math.min(bootstrapExpiry, sessionExpiry) : bootstrapExpiry,
    mode: url.searchParams.get("embed") === "1" ? "embedded" : "top-level",
  });
  const dest = new URL(path, app.kabiroOrigin);
  dest.host = new URL(appRuntimeOrigin(app.kabiroOrigin, attemptID, appChannel)).host;
  dest.pathname = dest.pathname.slice(`/runtime/${attemptID}/${route}`.length) || "/";
  dest.searchParams.set("kabiro-grant", token);
  return redirect(dest.toString());
}

function createApiProtocol(app: KabiroApplication) {
  async function dispatchAuthed(request: Request, url: URL, session: AuthSession) {
    const { pathname } = url;
    const uid = session.user.id;
    if (pathname === "/api/attachments" || pathname.startsWith("/api/attachments/"))
      return (await app.attachmentRoutes(request, uid)) ?? new Response(null, { status: 404 });
    if (pathname === "/api/events/invalidation")
      return app.readInvalidationHub?.handleRoute(request, uid, session.expiresAtMs);
    if (request.method === "GET" && pathname === "/api/runtime-access")
      return handleRuntimeAccess(app, session, url, request);
    if (pathname.startsWith("/api/workspaces/"))
      return (
        (await app.sourceProtocol(request, uid)) ??
        app.developerIDERuntime.route(pathname, request, uid, {
          sessionID: session.session.id,
          expiresAtMs: session.expiresAtMs,
        })
      );
    if (pathname.startsWith("/api/changes/")) return app.reviewMediaRoutes(request, uid);
    if (pathname.startsWith("/api/voice/")) return app.voiceRoutes(request, uid);
    return undefined;
  }

  return wrapProtocolHandler(app.kabiroOrigin, async (request, url) => {
    const { pathname } = url;
    if (!pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    const sourceEvent = pathname.match(WIKI_EVENT_RE);
    if (sourceEvent?.[1]) return app.wikiSourceUpdates.receive(request, sourceEvent[1]);
    if (pathname.startsWith("/api/auth/")) return app.kabiroAuth.handler(request);
    if (pathname === "/api/mcp") return app.externalMCP(request);
    if (!READ_ONLY.has(request.method)) {
      const badOrigin = requireKabiroOrigin(request, app.kabiroOrigin);
      if (badOrigin) return badOrigin;
    }
    const session = await app.kabiroAuth.session(request);
    if (!session) return json({ error: "Authentication required" }, 401);
    return (await dispatchAuthed(request, url, session)) ?? json({ error: "Not found" }, 404);
  });
}

export function createInternalProtocol(app: KabiroApplication) {
  const {
    buildBrowserEndpoint,
    database,
    forgeConfig,
    kabiroOrigin,
    relayModel,
    runtimeBootstrapEndpoint,
    substrateBrowsers,
  } = app;
  const releaseController = app.services?.releases;
  const workspaceSSHGateway = app.services?.sshGateway;

  const routes: ReadonlyArray<
    readonly [RegExp, (req: Request, m: RegExpMatchArray) => Promise<Response>]
  > = [
    [
      /^\/internal\/work-image-result\/([0-9a-f-]{36})$/,
      (req, m) => app.workImageExecutor.handleCallback(req, m[1] as string),
    ],
    [
      /^\/internal\/work-image-context\/([0-9a-f-]{36})$/,
      async (req, m) => app.workImageExecutor.handleContext(req, m[1] as string),
    ],
    [
      /^\/internal\/kabiro-mcp\/([0-9a-f-]{36})$/,
      async (req, m) => {
        const workspaceID = m[1] as string;
        if (
          !validRuntimeMCPRequest(req, app.runtimeSecret, workspaceID) ||
          !(await validRuntimeMCPCall(req))
        )
          return json({ error: "Runtime MCP authentication required" }, 403);
        const actor = await runtimeMCPAuthority(
          database,
          workspaceID,
          await runtimeMCPRequestSession(req),
        );
        if (!actor) return json({ error: "No active Coding authority" }, 403);
        return createExternalKabiroMCP(
          {
            database,
            kabiroAuth: app.kabiroAuth,
            kabiroOrigin,
            runtimeController: app.services.runtime,
            runtimeHub: app.runtimeHub,
            workspaceSources: app.services.workspaces.sources,
            workspaceSubmission: app.workspaceSubmission,
            planning: app.services.planning,
            topology: app.services.systemTopology,
            monitoring: app.services.monitoring,
            releases: app.services.releases,
            tickets: app.services.tickets,
            delivery: app.services.delivery,
            review: app.services.review,
            setup: app.services.setupMcp,
          },
          {
            userID: actor.userID,
            projectID: actor.projectID,
            workspaceID,
            scopes: actor.plan ? ["kabiro:read"] : ["kabiro:read", "kabiro:work"],
          },
        )(req);
      },
    ],
    [
      /^\/internal\/mcp-proxy\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/,
      (req, m) =>
        proxyRuntimeMCP(
          req,
          database,
          app.runtimeSecret,
          m[1] as string,
          m[2] as string,
          app.services.mcp,
        ),
    ],
    [
      /^\/internal\/ssh-gateway\/authorize$/,
      async (req) => {
        if (!workspaceSSHGateway)
          return json({ error: "Workspace SSH gateway is unavailable" }, 404);
        if (req.method === "POST") return workspaceSSHGateway.authorize(req);
        if (req.method === "DELETE") return workspaceSSHGateway.revoke(req);
        return json({ error: "Method not allowed" }, 405);
      },
    ],
    [
      /^\/internal\/releases\/([0-9a-f-]{36})\/credentials$/,
      (req, m) =>
        releaseController
          .credentials(req, m[1] as string)
          .catch(() => new Response(null, { status: 503, headers: NO_STORE })),
    ],
    [
      /^\/internal\/browser-app\/([0-9a-f-]{36})\/([a-z][a-z0-9-]{0,31})(\/.*)?$/,
      (req, m) =>
        substrateBrowsers.proxyApp(
          req,
          m[1] as string,
          m[2] as string,
          `${m[3] || "/"}${new URL(req.url).search}`,
        ),
    ],
    [
      /^\/internal\/build-browser\/([0-9a-f-]+)\/([0-9a-f-]+)$/,
      (req, m) => buildBrowserEndpoint(req, { attemptID: m[1] as string, turnID: m[2] as string }),
    ],
    [
      /^\/internal\/model\/([0-9a-f-]+)\/v1\/(chat\/completions|responses|messages|models\/[A-Za-z0-9._-]+:(?:streamGenerateContent|generateContent))$/,
      (req, m) => relayModel(req, m[1] as string, m[2] as string),
    ],
    [
      /^\/internal\/runtime-source\/([a-z0-9-]+)\/([0-9a-f]{64})\/companion\/([a-z][a-z0-9-]{0,47})(\/.*)?$/,
      async (req, m) => {
        const [, id, cap, alias] = m as [string, string, string, string];
        if (!validRuntimeSourceCapability(id, cap)) return notFound();
        const repository = await database.db
          .transaction((tx) => authorizeCompanionSourceIn(tx, id, alias))
          .catch(() => null);
        return repository
          ? serveRuntimeRepository(
              req,
              repository,
              `/internal/runtime-source/${id}/${cap}/companion/${alias}`,
              {
                allowPush: false,
                ...(forgeConfig ? { forgeConfig } : {}),
              },
            )
          : notFound();
      },
    ],
    [
      /^\/internal\/(personal-git|runtime-source)\/([a-z0-9-]+)\/([0-9a-f]{64})(\/.*)?$/,
      async (req, m) => {
        const [, kind, id, cap] = m as [string, "personal-git" | "runtime-source", string, string];
        const capKey = kind === "personal-git" ? `personal-git:${id}` : id;
        if (
          (kind === "personal-git" && !UUID_RE.test(id)) ||
          !validRuntimeSourceCapability(capKey, cap)
        )
          return notFound();
        const target =
          kind === "personal-git"
            ? await personalGitRepository(database, id)
            : await database.db
                .transaction((tx) => authorizeRuntimeSourceIn(tx, id))
                .then((repository) =>
                  repository ? { repository, allowPush: false, pushPolicy: undefined } : null,
                )
                .catch(() => null);
        return target
          ? serveRuntimeRepository(req, target.repository, `/internal/${kind}/${id}/${cap}`, {
              ...(target.allowPush ? { allowPush: true } : {}),
              ...(target.pushPolicy ? { pushPolicy: target.pushPolicy } : {}),
              ...(forgeConfig ? { forgeConfig } : {}),
            })
          : notFound();
      },
    ],
  ];

  return wrapProtocolHandler(kabiroOrigin, async (request, { pathname }) => {
    if (pathname === "/internal/runtime-bootstrap") return runtimeBootstrapEndpoint(request);
    for (const [pattern, handler] of routes) {
      const m = pathname.match(pattern);
      if (m) return handler(request, m);
    }
    return notFound();
  });
}

function createRuntimeProtocol(app: KabiroApplication) {
  const { database, demandRuntime, kabiroOrigin, runtimeAccess, runtimeHub } = app;
  const hubReady = (id: string) => runtimeHub.ready(id) && runtimeHub.use(id);
  const ensureReady = async (req: Request, id: string, token: string) =>
    hubReady(id) ||
    (runtimeDocumentRequest(req) &&
      (await demandRuntime(id, await runtimeAccess.user(token), req.signal))) ||
    (await isRuntimeReady(database, id, req.signal));

  const requireAppAccess = (request: Request, url: URL) => {
    if (
      runtimeDocumentRequest(request) &&
      request.headers.get("sec-fetch-dest") === "document" &&
      !url.searchParams.has("kabiro-grant")
    ) {
      const access = new URL("/api/runtime-access", kabiroOrigin);
      access.searchParams.set("path", `${url.pathname}${url.search}`);
      return redirect(access.href);
    }
    return json({ error: "Runtime access required" }, 401);
  };

  async function forwardApp(
    request: Request,
    url: URL,
    t: {
      id: string;
      ch: string;
      suffix: string | undefined;
      base: string;
      token: string;
      scoped: boolean;
    },
  ) {
    if (request.method === "GET" && t.suffix === "/__kabiro/review-bridge.js")
      return previewBridgeResponse(kabiroOrigin);
    if (!runtimeAccess.has(t.token)) throw new CommandError("forbidden", "Runtime access revoked");
    if (request.method === "POST" && t.suffix === "/__kabiro/activity")
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    const res = await runtimeHub.request(t.id, t.ch, request, `${t.suffix || "/"}${url.search}`, {
      originScoped: t.scoped,
    });
    return res.headers.get("x-kabiro-runtime-unavailable") === "1"
      ? previewAttachmentFailure(request, kabiroOrigin, res)
      : scopeRuntimeEmbedding(
          scopeAppCookies(res, t.base, t.scoped),
          kabiroOrigin,
          `${t.base}/__kabiro/review-bridge.js`,
        );
  }

  async function handleApp(request: Request, url: URL, match: RegExpMatchArray): Promise<Response> {
    const [, id, directCh, previewCh, suffix] = match;
    const ch = previewCh ?? directCh;
    if (!id || !ch) return notFound();
    const base = previewCh ? `/runtime/${id}/preview/${ch}` : `/runtime/${id}/app`;
    const originApp = runtimeAppOriginRoute(kabiroOrigin, url);
    const scoped = originApp?.attemptID === id && originApp.channel === ch;
    if (!scoped && appRuntimeOrigin(kabiroOrigin, id, ch) !== kabiroOrigin) return notFound();
    const redeemed = await runtimeAccess.redeem(url, id, "app", scoped ? "/" : `${base}/`, ch);
    if (redeemed) return redeemed;
    const token = await runtimeAccess.authorize(request, id, "app", ch);
    if (!token) return requireAppAccess(request, url);
    if (!(await ensureReady(request, id, token)))
      return json({ error: "Runtime is not ready" }, 409);
    if (previewCh && !runtimeHub.hasAppChannel(id, ch))
      return json({ error: "Declared App is not available" }, 404);
    return forwardApp(request, url, { id, ch, suffix, base, token, scoped });
  }

  return wrapProtocolHandler(
    kabiroOrigin,
    async (request, url) => {
      const match = url.pathname.match(RUNTIME_ROUTE_RE);
      return match ? handleApp(request, url, match) : notFound();
    },
    (request, cause) =>
      previewAttachmentFailure(request, kabiroOrigin, protocolFailure(request, cause)),
  );
}

function createHealthProtocol(
  { startupID, kabiroOrigin, database }: KabiroApplication,
  stateDir = process.env["KABIRO_STATE_DIRECTORY"] ?? "/var/lib/kabiro",
) {
  const readyFile = process.env["KABIRO_READY_FILE"] || resolve(stateDir, "kubernetes-ready.json");
  return wrapProtocolHandler(kabiroOrigin, async (request, url) => {
    if (url.pathname !== "/health/ready") return notFound();
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405 });
    if (url.searchParams.get("installation") === "complete") {
      const completed = await readFile(readyFile, "utf8")
        .then((text) => JSON.parse(text)?.startupID === startupID)
        .catch(() => false);
      if (!completed) return json({ ready: false }, 503, NO_STORE);
      if (database?.client && typeof database.client === "function") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ok = await Promise.race([
          database.client`SELECT 1`.then(
            () => true,
            () => false,
          ),
          new Promise<boolean>((done) => {
            timer = setTimeout(() => done(false), 1_000);
          }),
        ]).finally(() => clearTimeout(timer));
        if (!ok) return json({ ready: false, database: "unavailable" }, 503, NO_STORE);
      }
    }
    return json({ ready: true }, 200, {
      "x-open-kabiro": "ready",
      "x-open-kabiro-startup": startupID,
      ...NO_STORE,
    });
  });
}

export const createKabiroProtocols = (app: KabiroApplication) => ({
  api: createApiProtocol(app),
  internal: createInternalProtocol(app),
  runtime: createRuntimeProtocol(app),
  health: createHealthProtocol(app),
  hooks: wrapProtocolHandler(
    app.kabiroOrigin,
    async (req) => (await app.monitoringRoutes.intake(req)) ?? notFound(),
  ),
});
