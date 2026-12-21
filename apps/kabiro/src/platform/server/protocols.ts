import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { hashConnectorToken } from "#domain/runtime";
import { authorizeRuntimeSourceIn, scopeAppCookies } from "../../coding/runtime/api";
import { runtimeDocumentRequest } from "../../coding/runtime/demand";
import {
  appRequestFailureResponse,
  previewAttachmentFailure,
  previewBridgeResponse,
  scopeRuntimeEmbedding,
} from "../../coding/runtime/embedding";
import {
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "../../coding/runtime/git-http";
import { IDE_ACCENT_PATTERN, IDE_SURFACE_PATTERN } from "../../coding/workspace/developer-ide-edge";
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

type AuthSession = NonNullable<Awaited<ReturnType<KabiroApplication["requireSession"]>>>;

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
const paramMatch = (url: URL, name: string, re: RegExp) => {
  const v = url.searchParams.get(name)?.trim();
  return v && re.test(v) ? v : undefined;
};

async function handleDeveloperIdeAccess(
  edge: KabiroApplication["developerIDEEdge"],
  session: AuthSession,
  url: URL,
) {
  const workspaceID = url.searchParams.get("workspace") ?? undefined;
  if (workspaceID && !UUID_RE.test(workspaceID))
    return json({ error: "Workspace identity is invalid" }, 400);
  const projectID = workspaceID ? undefined : paramMatch(url, "project", UUID_RE);
  const t = url.searchParams.get("theme");
  const accent = paramMatch(url, "accent", IDE_ACCENT_PATTERN);
  const surface = paramMatch(url, "surface", IDE_SURFACE_PATTERN);
  const extras =
    accent || surface || projectID
      ? {
          ...(accent ? { accent } : {}),
          ...(surface ? { surface } : {}),
          ...(projectID ? { projectID } : {}),
        }
      : undefined;
  return redirect(
    (
      await edge.issue(
        session.user.id,
        session.session.id,
        url.searchParams.get("embed") === "1",
        workspaceID,
        t === "dark" || t === "light" ? t : undefined,
        extras,
      )
    ).toString(),
  );
}

async function handleRuntimeAccess(
  services: KabiroApplication,
  session: AuthSession,
  url: URL,
): Promise<Response> {
  const path = url.searchParams.get("path");
  const [, attemptID, route, previewChannel] = path?.match(RUNTIME_ACCESS_RE) ?? [];
  if (!path || !attemptID || !route) return json({ error: "Runtime path is invalid" }, 400);
  const projectID = await requireRuntimeIn(services.database.db, session.user.id, attemptID, "app");
  if (!(await services.demandRuntime(attemptID, session.user.id)))
    return json({ error: "Runtime is not ready" }, 409);
  if (previewChannel && !services.runtimeHub.hasAppChannel(attemptID, previewChannel))
    return json({ error: "Declared App is not available" }, 404);
  const appChannel = previewChannel ?? "app";
  const token = await services.runtimeAccess.issue({
    attemptID,
    authorizedProjectID: projectID,
    channel: "app",
    appChannel,
    userID: session.user.id,
    sessionID: session.session.id,
    expires: Date.now() + 8 * 60 * 60 * 1_000,
    mode: url.searchParams.get("embed") === "1" ? "embedded" : "top-level",
  });
  const dest = new URL(path, services.kabiroOrigin);
  dest.host = new URL(appRuntimeOrigin(services.kabiroOrigin, attemptID, appChannel)).host;
  dest.pathname = dest.pathname.slice(`/runtime/${attemptID}/${route}`.length) || "/";
  dest.searchParams.set("kabiro-grant", token);
  return redirect(dest.toString());
}

function createApiProtocol(services: KabiroApplication) {
  const prefixes: ReadonlyArray<
    readonly [string, ((req: Request, uid: string) => Promise<Response | undefined>) | undefined]
  > = [
    ["/api/workspaces/", services.sourceProtocol],
    ["/api/changes/", services.reviewMediaRoutes],
    ["/api/voice/", services.voiceRoutes],
  ];

  async function dispatchAuthed(request: Request, url: URL, session: AuthSession) {
    const { pathname } = url;
    const uid = session.user.id;
    if (pathname.startsWith("/api/attachments/"))
      return (await services.attachmentRoutes(request, uid)) ?? new Response(null, { status: 404 });
    if (pathname === "/api/events/invalidation")
      return services.readInvalidationRoutes?.(request, uid);
    if (pathname === "/api/mcp/oauth/callback") return services.mcpOAuthCallback(request, uid);
    if (request.method === "GET" && pathname === "/api/developer-ide/access")
      return handleDeveloperIdeAccess(services.developerIDEEdge, session, url);
    if (request.method === "GET" && pathname === "/api/runtime-access")
      return handleRuntimeAccess(services, session, url);
    for (const [prefix, handler] of prefixes)
      if (pathname.startsWith(prefix)) return handler?.(request, uid);
    return undefined;
  }

  return wrapProtocolHandler(services.kabiroOrigin, async (request, url) => {
    const { pathname } = url;
    if (!pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    const isMutation = !READ_ONLY.has(request.method);
    const sourceEvent = pathname.match(WIKI_EVENT_RE);
    if (sourceEvent?.[1]) return services.wikiSourceUpdates.receive(request, sourceEvent[1]);
    if (pathname.startsWith("/api/auth/")) return services.kabiroAuth.handler(request);
    if (pathname === "/api/mcp") return services.externalMCP(request);
    if (isMutation) {
      const badOrigin = requireKabiroOrigin(request, services.kabiroOrigin);
      if (badOrigin) return badOrigin;
    }
    const session = await services.requireSession(request);
    if (!session) return json({ error: "Authentication required" }, 401);
    return (await dispatchAuthed(request, url, session)) ?? json({ error: "Not found" }, 404);
  });
}

export function createInternalProtocol(services: KabiroApplication) {
  const {
    buildBrowserEndpoint,
    database,
    forgeConfig,
    kabiroOrigin,
    relayModel,
    releaseController,
    runtimeBootstrapEndpoint,
    runtimeHub,
    substrateBrowsers,
  } = services;
  const routes: ReadonlyArray<
    readonly [RegExp, (req: Request, m: RegExpMatchArray) => Promise<Response>]
  > = [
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
        const attemptID = typeof v["runtimeAttemptId"] === "string" ? v["runtimeAttemptId"] : "";
        const actorUID = typeof v["actorUid"] === "string" ? v["actorUid"] : undefined;
        const listenURL =
          typeof v["listenUrl"] === "string" && v["listenUrl"] ? v["listenUrl"] : undefined;
        const ok = await runtimeHub.registerReady(
          {
            attemptID,
            token,
            ...(actorUID ? { actorUID } : {}),
            ...(listenURL ? { listenURL } : {}),
          },
          hashConnectorToken,
        );
        return ok ? json({ ok: true }, 200) : json({ error: "Unauthorized" }, 401);
      },
    ],
    [
      /^\/internal\/browser-app\/([0-9a-f-]{36})\/([a-z][a-z0-9-]{0,31})(\/.*)?$/,
      (req, m) => {
        const u = new URL(req.url);
        return substrateBrowsers.proxyApp(
          req,
          m[1] as string,
          m[2] as string,
          `${m[3] || "/"}${u.search}`,
        );
      },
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
        if (kind === "personal-git") {
          if (!UUID_RE.test(id) || !validRuntimeSourceCapability(`personal-git:${id}`, cap))
            return notFound();
          const target = await personalGitRepository(database, id);
          return target
            ? serveRuntimeRepository(
                req,
                target.repository,
                `/internal/personal-git/${id}/${cap}`,
                { allowPush: target.allowPush, ...(forgeConfig ? { forgeConfig } : {}) },
              )
            : notFound();
        }
        if (!validRuntimeSourceCapability(id, cap)) return notFound();
        const repoUrl = await database.db
          .transaction((tx) => authorizeRuntimeSourceIn(tx, id))
          .catch(() => null);
        return repoUrl
          ? serveRuntimeRepository(
              req,
              repoUrl,
              `/internal/runtime-source/${id}/${cap}`,
              forgeConfig ? { forgeConfig } : undefined,
            )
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

function createRuntimeProtocol(services: KabiroApplication) {
  const { demandRuntime, kabiroOrigin, runtimeAccess, runtimeHub, runtimeReady } = services;
  const hubReady = (id: string) => runtimeHub.ready(id) && runtimeHub.use(id);
  const appAccessRequired = (req: Request, url: URL) => {
    if (
      runtimeDocumentRequest(req) &&
      req.headers.get("sec-fetch-dest") === "document" &&
      !url.searchParams.has("kabiro-grant")
    ) {
      const access = new URL("/api/runtime-access", kabiroOrigin);
      access.searchParams.set("path", `${url.pathname}${url.search}`);
      return redirect(access.href);
    }
    return json({ error: "Runtime access required" }, 401);
  };
  const ensureReady = async (req: Request, id: string, token: string) =>
    hubReady(id) ||
    (runtimeDocumentRequest(req) && (await demandRuntime(id, await runtimeAccess.user(token)))) ||
    (await runtimeReady(id));

  async function forwardToRuntime(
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
    if (!token) return appAccessRequired(request, url);
    if (suffix === "/__kabiro/activity" && request.method === "POST")
      return handleActivity(request, url, id, token);
    if (!(await ensureReady(request, id, token)))
      return json({ error: "Runtime is not ready" }, 409);
    if (previewCh && !runtimeHub.hasAppChannel(id, ch))
      return json({ error: "Declared App is not available" }, 404);
    return forwardToRuntime(request, url, { id, ch, suffix, base, token, scoped });
  }

  return wrapProtocolHandler(
    kabiroOrigin,
    async (request, url) => {
      const match = url.pathname.match(RUNTIME_ROUTE_RE);
      return match ? handleApp(request, url, match) : notFound();
    },
    (request, cause) =>
      previewAttachmentFailure(
        request,
        kabiroOrigin,
        protocolFailure(request, cause, appRequestFailureResponse),
      ),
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
  editor: wrapProtocolHandler(app.kabiroOrigin, (req) => app.developerIDEEdge.route(req)),
});
