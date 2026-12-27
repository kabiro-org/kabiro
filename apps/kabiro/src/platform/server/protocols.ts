import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { workspace } from "#db/schema";
import { hashConnectorToken } from "#domain/runtime";
import { authorizeRuntimeSourceIn, scopeAppCookies } from "../../coding/runtime/api";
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
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin, runtimeAppOriginRoute } from "../../shared/runtime-origins";
import { requireRuntimeIn } from "../access/authority";
import type { KabiroApplication } from "./application";
import {
  json,
  protocolFailure,
  readBoundedJSON,
  requireKabiroOrigin,
  wrapProtocolHandler,
} from "./http";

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
): Promise<boolean> {
  const [ws] = await database.db
    .select({ state: workspace.state })
    .from(workspace)
    .where(eq(workspace.id, attemptID));
  return ws?.state === "ready";
}

async function handleRuntimeAccess(
  app: KabiroApplication,
  session: AuthSession,
  url: URL,
): Promise<Response> {
  const path = url.searchParams.get("path");
  const [, attemptID, route, previewChannel] = path?.match(RUNTIME_ACCESS_RE) ?? [];
  if (!path || !attemptID || !route) return json({ error: "Runtime path is invalid" }, 400);
  const projectID = await requireRuntimeIn(app.database.db, session.user.id, attemptID, "app");
  if (!(await app.demandRuntime(attemptID, session.user.id)))
    return json({ error: "Runtime is not ready" }, 409);
  if (previewChannel && !app.runtimeHub.hasAppChannel(attemptID, previewChannel))
    return json({ error: "Declared App is not available" }, 404);
  const appChannel = previewChannel ?? "app";
  const token = await app.runtimeAccess.issue({
    attemptID,
    authorizedProjectID: projectID,
    channel: "app",
    appChannel,
    userID: session.user.id,
    sessionID: session.session.id,
    expires: Date.now() + 8 * 60 * 60 * 1_000,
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
    if (pathname.startsWith("/api/attachments/"))
      return (await app.attachmentRoutes(request, uid)) ?? new Response(null, { status: 404 });
    if (pathname === "/api/events/invalidation")
      return app.readInvalidationHub?.handleRoute(request, uid);
    if (pathname === "/api/mcp/oauth/callback") return app.mcpOAuthCallback(request, uid);
    if (request.method === "GET" && pathname === "/api/runtime-access")
      return handleRuntimeAccess(app, session, url);
    if (pathname.startsWith("/api/workspaces/"))
      return (
        (await app.sourceProtocol(request, uid)) ??
        app.developerIDERuntime.route(pathname, request, uid)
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
    runtimeHub,
    substrateBrowsers,
  } = app;
  const releaseController = app.services?.releases;
  const workspaceSSHGateway = app.services?.sshGateway;

  const routes: ReadonlyArray<
    readonly [RegExp, (req: Request, m: RegExpMatchArray) => Promise<Response>]
  > = [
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
      /^\/internal\/runtime-ready$/,
      async (req) => {
        if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
        const auth = req.headers.get("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!token) return json({ error: "Unauthorized" }, 401);
        const body = await readBoundedJSON(req, { maxBytes: 16 << 10 });
        if (!body.ok || !body.value || typeof body.value !== "object")
          return json({ error: "Invalid payload" }, 400);
        const v = body.value as Record<string, unknown>;
        const ok = await runtimeHub.registerReady(
          {
            attemptID: typeof v["runtimeAttemptId"] === "string" ? v["runtimeAttemptId"] : "",
            token,
            ...(typeof v["actorUid"] === "string" && v["actorUid"]
              ? { actorUID: v["actorUid"] }
              : {}),
            ...(typeof v["listenUrl"] === "string" && v["listenUrl"]
              ? { listenURL: v["listenUrl"] }
              : {}),
          },
          hashConnectorToken,
        );
        return ok ? json({ ok: true }, 200) : json({ error: "Unauthorized" }, 401);
      },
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
                .then((repository) => (repository ? { repository, allowPush: false } : null))
                .catch(() => null);
        return target
          ? serveRuntimeRepository(req, target.repository, `/internal/${kind}/${id}/${cap}`, {
              ...(target.allowPush ? { allowPush: true } : {}),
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
    (runtimeDocumentRequest(req) && (await demandRuntime(id, await runtimeAccess.user(token)))) ||
    (await isRuntimeReady(database, id));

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

  async function handleActivity(request: Request, url: URL, id: string, token: string) {
    const bad = requireKabiroOrigin(request, url.origin, {
      error: "Runtime origin is invalid",
      exact: true,
    });
    if (bad) return bad;
    return hubReady(id) || (await demandRuntime(id, await runtimeAccess.user(token)))
      ? new Response(null, { status: 204 })
      : json({ error: "Runtime is not ready" }, 409);
  }

  async function handleApp(request: Request, url: URL, match: RegExpMatchArray): Promise<Response> {
    const [, id, directCh, previewCh, suffix] = match;
    const ch = previewCh ?? directCh;
    if (!id || !ch) return notFound();
    const base = previewCh ? `/runtime/${id}/preview/${ch}` : `/runtime/${id}/app`;
    const originApp = runtimeAppOriginRoute(kabiroOrigin, url);
    const scoped = originApp?.attemptID === id && originApp.channel === ch;
    const redeemed = await runtimeAccess.redeem(url, id, "app", scoped ? "/" : `${base}/`, ch);
    if (redeemed) return redeemed;
    const token = await runtimeAccess.authorize(request, id, "app", ch);
    if (!token) return requireAppAccess(request, url);
    if (suffix === "/__kabiro/activity" && request.method === "POST")
      return handleActivity(request, url, id, token);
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
