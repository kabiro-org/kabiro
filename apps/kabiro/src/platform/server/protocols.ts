import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { project, runtimeAttempt } from "#db/schema";
import { SystemContractError } from "#domain/system-contract";
import { appRequestFailureResponse } from "../../coding/runtime/app-request-failure";
import { runtimeDocumentRequest } from "../../coding/runtime/demand";
import {
  previewBridgeResponse,
  previewRendererResponse,
  scopeRuntimeEmbedding,
} from "../../coding/runtime/embedding";
import {
  runtimeSourcePath,
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "../../coding/runtime/git-http";
import { previewAttachmentFailure } from "../../coding/runtime/preview-attachment-failure";
import { substrateWorkspaceSourceIn } from "../../coding/runtime/substrate-grant";
import { substrateIsolatedSourceIn } from "../../coding/runtime/substrate-isolated-grant";
import { substrateVerificationSourceIn } from "../../coding/runtime/substrate-verification-grant";
import { personalGitRepository } from "../../coding/workspace/personal-git";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin, runtimeAppOriginRoute } from "../../shared/runtime-origins";
import { installationInMaintenance } from "../installation/maintenance";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";
import { json, kabiroRequestURL, sameKabiroOrigin } from "./http";

function protocolFailure(request: Request, cause: unknown): Response {
  if (cause instanceof CommandError)
    return json({ error: cause.message, code: cause.code }, cause.status);
  if (cause instanceof z.ZodError)
    return json({ error: "Invalid command. Check the entered values." }, 400);
  const appFailure = appRequestFailureResponse(request, cause);
  if (appFailure) return appFailure;
  if (!request.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError"))
    logFailure(`${request.method} ${new URL(request.url).pathname}`, cause);
  if (cause instanceof SystemContractError) return json({ error: cause.message }, 422);
  return json({ error: "Kabiro command failed" }, 500);
}

type HealthServices = Pick<KabiroApplication, "startupID" | "kabiroOrigin">;
export function createHealthProtocol(
  services: HealthServices,
  installationStateDirectory = process.env["KABIRO_STATE_DIRECTORY"] ?? "/var/lib/kabiro",
) {
  const { startupID, kabiroOrigin } = services;
  const readyFile =
    process.env["KABIRO_READY_FILE"] ||
    resolve(installationStateDirectory, "kubernetes-ready.json");
  let cachedStat: { mtimeMs: number; size: number; completed: boolean } | null = null;
  async function installationCompleted() {
    const info = await stat(readyFile).catch(() => null);
    if (!info) {
      cachedStat = null;
      return false;
    }
    if (cachedStat && cachedStat.mtimeMs === info.mtimeMs && cachedStat.size === info.size) {
      return cachedStat.completed;
    }
    const completed = await readFile(readyFile, "utf8")
      .then((text) => JSON.parse(text)?.startupID === startupID)
      .catch(() => false);
    cachedStat = { mtimeMs: info.mtimeMs, size: info.size, completed };
    return completed;
  }
  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      if (url.pathname === "/health/ready") {
        if (request.method !== "GET" && request.method !== "HEAD")
          return new Response(null, { status: 405 });
        if (url.searchParams.get("installation") === "complete") {
          // Check the supervisor's exact startup marker in the existing server.
          // A port accepting HTTP is not proof that installation bootstrap has
          // finished. Avoid spawning a container exec for every readiness poll.
          if (!(await installationCompleted()))
            return json({ ready: false }, 503, { "cache-control": "no-store" });
        }
        return json({ ready: true }, 200, {
          "x-open-kabiro": "ready",
          "x-open-kabiro-startup": startupID,
          "cache-control": "no-store",
        });
      }
      return new Response("Not found", { status: 404 });
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}

type InternalServices = Pick<
  KabiroApplication,
  | "buildBrowserEndpoint"
  | "database"
  | "mcpSourceEndpoint"
  | "relayModel"
  | "releaseController"
  | "runtimeEnvironmentEndpoint"
  | "kabiroOrigin"
> & {
  forgeConfig?: KabiroApplication["forgeConfig"];
};
const notFound = () => new Response("Not found", { status: 404 });

export function createInternalProtocol(services: InternalServices) {
  const {
    buildBrowserEndpoint,
    database,
    forgeConfig,
    mcpSourceEndpoint,
    relayModel,
    releaseController,
    runtimeEnvironmentEndpoint,
    kabiroOrigin,
  } = services;
  async function handlePersonalGitSource(
    request: Request,
    commandID: string,
    capability: string,
  ): Promise<Response> {
    if (!validRuntimeSourceCapability(`personal-git:${commandID}`, capability)) return notFound();
    const target = await personalGitRepository(database, commandID);
    if (!target) return notFound();
    return serveRuntimeRepository(
      request,
      target.repository,
      `/internal/personal-git/${commandID}/${capability}`,
      { allowPush: target.allowPush, ...(forgeConfig ? { forgeConfig } : {}) },
    );
  }

  async function handleRuntimeSource(
    request: Request,
    attemptID: string | undefined,
    capability: string | undefined,
  ): Promise<Response> {
    if (!attemptID || !capability || !validRuntimeSourceCapability(attemptID, capability))
      return notFound();
    const [repository] = await database.db
      .select({
        repositoryUrl: project.repositoryUrl,
        verificationID: runtimeAttempt.verificationId,
        isolatedKind: runtimeAttempt.isolatedKind,
      })
      .from(runtimeAttempt)
      .innerJoin(project, eq(project.id, runtimeAttempt.projectId))
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          inArray(runtimeAttempt.state, ["create-intended", "starting"]),
          isNull(runtimeAttempt.stopIntendedAt),
        ),
      )
      .limit(1);
    if (!repository) return notFound();
    const granted = await database.client
      .begin(async (sql) => {
        if (repository.isolatedKind === "staging" || repository.isolatedKind === "publication")
          return (await substrateIsolatedSourceIn(sql, attemptID)) === repository.repositoryUrl;
        if (repository.verificationID)
          return (await substrateVerificationSourceIn(sql, attemptID)) === repository.repositoryUrl;
        return (
          (await substrateWorkspaceSourceIn(database, sql, attemptID)) === repository.repositoryUrl
        );
      })
      .catch(() => false);
    if (!granted) return notFound();
    return serveRuntimeRepository(
      request,
      repository.repositoryUrl.startsWith("file://")
        ? `file://${runtimeSourcePath(attemptID)}`
        : repository.repositoryUrl,
      `/internal/runtime-source/${attemptID}/${capability}`,
      forgeConfig ? { forgeConfig } : undefined,
    );
  }

  async function routeInternalRequest(request: Request, pathname: string): Promise<Response> {
    const publicationCredentials = pathname.match(
      /^\/internal\/releases\/([0-9a-f-]{36})\/credentials$/,
    );
    if (publicationCredentials?.[1]) {
      return releaseController
        .credentials(request, publicationCredentials[1])
        .catch(() => new Response(null, { status: 503, headers: { "cache-control": "no-store" } }));
    }
    const runtimeEnvironment = pathname.match(/^\/internal\/runtime-environment\/([0-9a-f-]{36})$/);
    if (runtimeEnvironment?.[1]) return runtimeEnvironmentEndpoint(request, runtimeEnvironment[1]);
    const browserTool = pathname.match(/^\/internal\/build-browser\/([0-9a-f-]+)\/([0-9a-f-]+)$/);
    if (browserTool?.[1] && browserTool[2])
      return buildBrowserEndpoint(request, { attemptID: browserTool[1], turnID: browserTool[2] });
    const sourceTool = pathname.match(/^\/internal\/mcp\/([0-9a-f-]+)\/([0-9a-f-]+)$/);
    if (sourceTool?.[1] && sourceTool[2])
      return mcpSourceEndpoint(request, sourceTool[1], sourceTool[2]);
    const modelRelay = pathname.match(
      /^\/internal\/model\/([0-9a-f-]+)\/v1\/(chat\/completions|responses|messages)$/,
    );
    if (modelRelay?.[1] && modelRelay[2]) return relayModel(request, modelRelay[1], modelRelay[2]);
    const personalGitSource = pathname.match(
      /^\/internal\/personal-git\/([a-f0-9-]{36})\/([a-f0-9]{64})(\/.*)?$/,
    );
    if (personalGitSource?.[1] && personalGitSource[2])
      return handlePersonalGitSource(request, personalGitSource[1], personalGitSource[2]);
    const runtimeSource = pathname.match(
      /^\/internal\/runtime-source\/([a-z0-9-]+)\/([0-9a-f]{64})(\/.*)?$/,
    );
    if (runtimeSource) return handleRuntimeSource(request, runtimeSource[1], runtimeSource[2]);
    return notFound();
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      return await routeInternalRequest(request, url.pathname);
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}

type RuntimeServices = Pick<
  KabiroApplication,
  | "demandRuntime"
  | "kabiroOrigin"
  | "runtimeAccess"
  | "runtimeHub"
  | "runtimeReady"
  | "sameRuntimeOrigin"
>;

function appAccessRequired(request: Request, url: URL, kabiroOrigin: string) {
  if (
    runtimeDocumentRequest(request) &&
    request.headers.get("sec-fetch-dest") === "document" &&
    !url.searchParams.has("kabiro-grant")
  ) {
    // App origins deliberately do not share cookies. A human opening a link
    // must return through the existing session and Project-authorized issuer,
    // not inherit another App's grant or turn an API/iframe request into login.
    const access = new URL("/api/runtime-access", kabiroOrigin);
    access.searchParams.set("path", `${url.pathname}${url.search}`);
    return new Response(null, {
      status: 302,
      headers: {
        location: access.href,
        "cache-control": "private, no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  return json({ error: "Runtime access required" }, 401);
}

export function createRuntimeProtocol(services: RuntimeServices) {
  const {
    demandRuntime,
    kabiroOrigin,
    runtimeAccess,
    runtimeHub,
    runtimeReady,
    sameRuntimeOrigin,
  } = services;
  function hubReadyInMemory(attemptID: string) {
    return (
      typeof runtimeHub.ready === "function" &&
      runtimeHub.ready(attemptID) &&
      (typeof runtimeHub.use !== "function" || runtimeHub.use(attemptID))
    );
  }
  async function handleActivityPing(
    request: Request,
    attemptID: string,
    accessToken: string,
  ): Promise<Response> {
    if (!sameRuntimeOrigin(request)) return json({ error: "Runtime origin is invalid" }, 403);
    if (hubReadyInMemory(attemptID)) return new Response(null, { status: 204 });
    return (await demandRuntime(attemptID, await runtimeAccess.user(accessToken)))
      ? new Response(null, { status: 204 })
      : json({ error: "Runtime is not ready" }, 409);
  }

  async function ensureRuntimeReady(
    request: Request,
    attemptID: string,
    accessToken: string,
  ): Promise<boolean> {
    let ready = hubReadyInMemory(attemptID);
    if (!ready && runtimeDocumentRequest(request))
      ready = await demandRuntime(attemptID, await runtimeAccess.user(accessToken));
    return ready || (await runtimeReady(attemptID));
  }

  function reviewAssetResponse(request: Request, suffix: string | undefined): Response | undefined {
    if (request.method !== "GET") return undefined;
    if (suffix === "/__kabiro/review-bridge.js") return previewBridgeResponse(kabiroOrigin);
    if (suffix === "/__kabiro/review-renderer.js") return previewRendererResponse();
    return undefined;
  }

  async function proxyRuntimeAppRequest(params: {
    request: Request;
    url: URL;
    attemptID: string;
    appChannel: string;
    suffix: string | undefined;
    routeBase: string;
    accessToken: string;
    originScoped: boolean;
  }): Promise<Response> {
    const { request, url, attemptID, appChannel, suffix, routeBase, accessToken, originScoped } =
      params;
    const asset = reviewAssetResponse(request, suffix);
    if (asset) return asset;
    const response = await runtimeHub.request(
      attemptID,
      appChannel,
      request,
      `${suffix || "/"}${url.search}`,
      async (send) => {
        if (!runtimeAccess.has(accessToken))
          throw new CommandError("forbidden", "Runtime access revoked");
        send();
      },
      accessToken,
      originScoped,
    );
    if (response.headers.get("x-kabiro-runtime-unavailable") === "1")
      return previewAttachmentFailure(request, kabiroOrigin, response);
    return scopeRuntimeEmbedding(response, kabiroOrigin, `${routeBase}/__kabiro/review-bridge.js`);
  }

  async function handleAppRequest(
    request: Request,
    url: URL,
    appRequest: RegExpMatchArray,
  ): Promise<Response> {
    const originApp = runtimeAppOriginRoute(kabiroOrigin, url);
    const [, attemptID, directChannel, previewChannel, suffix] = appRequest;
    const appChannel = previewChannel ?? directChannel;
    if (!attemptID || !appChannel) return new Response("Not found", { status: 404 });
    const isPreview = Boolean(previewChannel);
    const routeBase = isPreview
      ? `/runtime/${attemptID}/preview/${appChannel}`
      : `/runtime/${attemptID}/app`;
    const originScoped = originApp?.attemptID === attemptID && originApp.channel === appChannel;
    const redeemed = await runtimeAccess.redeem(
      url,
      attemptID,
      "app",
      originScoped ? "/" : `${routeBase}/`,
      appChannel,
    );
    if (redeemed) return redeemed;
    const accessToken = await runtimeAccess.authorize(request, attemptID, "app", appChannel);
    if (!accessToken) return appAccessRequired(request, url, kabiroOrigin);
    if (suffix === "/__kabiro/activity" && request.method === "POST")
      return handleActivityPing(request, attemptID, accessToken);
    if (!(await ensureRuntimeReady(request, attemptID, accessToken)))
      return json({ error: "Runtime is not ready" }, 409);
    if (isPreview && !runtimeHub.hasAppChannel(attemptID, appChannel))
      return json({ error: "Declared App is not available" }, 404);
    return proxyRuntimeAppRequest({
      request,
      url,
      attemptID,
      appChannel,
      suffix,
      routeBase,
      accessToken,
      originScoped,
    });
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      const appRequest = url.pathname.match(
        /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/,
      );
      if (appRequest) return await handleAppRequest(request, url, appRequest);
      return new Response("Not found", { status: 404 });
    } catch (cause) {
      return previewAttachmentFailure(request, kabiroOrigin, protocolFailure(request, cause));
    }
  };
}

type ApiServices = Pick<
  KabiroApplication,
  | "accessController"
  | "attachmentRoutes"
  | "database"
  | "demandRuntime"
  | "developerIDEEdge"
  | "kabiroAuth"
  | "kabiroOrigin"
  | "externalMCP"
  | "workspaceTransferRoutes"
  | "forgeIdentityRoutes"
  | "mcpOAuthCallback"
  | "requireSession"
  | "reviewMediaRoutes"
  | "runtimeAccess"
  | "runtimeHub"
  | "sourceProtocol"
  | "wikiSourceUpdates"
> & {
  helmRelease?: KabiroApplication["helmRelease"];
  deployOidcIssuer?: KabiroApplication["deployOidcIssuer"];
  voiceRoutes?: KabiroApplication["voiceRoutes"];
  projectAgentRoutes?: KabiroApplication["projectAgentRoutes"];
  readInvalidationRoutes?: KabiroApplication["readInvalidationRoutes"];
};

type AuthenticatedSession = NonNullable<Awaited<ReturnType<ApiServices["requireSession"]>>>;

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const WIKI_SOURCE_EVENT_PATTERN = /^\/api\/wiki\/source-events\/([0-9a-f-]{36})$/;
const WORKSPACE_ID_PATTERN = /^[a-f0-9-]{36}$/;
const RUNTIME_PATH_PATTERN =
  /^\/runtime\/([0-9a-f-]+)\/(app|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))\//;

async function isBlockedByMaintenance(
  services: ApiServices,
  request: Request,
  url: URL,
): Promise<boolean> {
  if (!(services.helmRelease ?? process.env["KABIRO_HELM_RELEASE"])) return false;
  if (READ_ONLY_METHODS.has(request.method)) return false;
  if (!url.pathname.startsWith("/api/")) return false;
  if (url.pathname.startsWith("/api/auth/")) return false;
  return installationInMaintenance(services.database);
}

async function handleWellKnownDiscovery(
  services: ApiServices,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  if (request.method !== "GET") return undefined;
  if (url.pathname === "/api/auth/.well-known/openid-configuration") {
    return json(await services.kabiroAuth.discovery());
  }
  const { deployOidcIssuer } = services;
  if (!deployOidcIssuer) return undefined;
  if (url.pathname === "/api/deploy-oidc/.well-known/openid-configuration") {
    return json(deployOidcIssuer.discoveryDocument());
  }
  if (url.pathname === "/api/deploy-oidc/jwks.json") {
    await deployOidcIssuer.ensureInitialized();
    return json(deployOidcIssuer.jwksDocument());
  }
  return undefined;
}

async function handlePublicApiRoute(
  services: ApiServices,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const sourceEvent = url.pathname.match(WIKI_SOURCE_EVENT_PATTERN);
  if (sourceEvent?.[1]) return await services.wikiSourceUpdates.receive(request, sourceEvent[1]);

  const discovery = await handleWellKnownDiscovery(services, request, url);
  if (discovery) return discovery;

  if (url.pathname.startsWith("/api/auth/")) return services.kabiroAuth.handler(request);
  if (url.pathname === "/api/mcp") return services.externalMCP(request);
  if (url.pathname.startsWith("/api/workspace-transfers/")) {
    return services.workspaceTransferRoutes(request);
  }
  return undefined;
}

async function handleDeveloperIdeAccess(
  developerIDEEdge: ApiServices["developerIDEEdge"],
  session: AuthenticatedSession,
  url: URL,
): Promise<Response> {
  const workspaceID = url.searchParams.get("workspace") ?? undefined;
  if (workspaceID && !WORKSPACE_ID_PATTERN.test(workspaceID)) {
    return json({ error: "Workspace identity is invalid" }, 400);
  }
  const themeParam = url.searchParams.get("theme");
  const theme = themeParam === "dark" || themeParam === "light" ? themeParam : undefined;
  return Response.redirect(
    await developerIDEEdge.issue(
      session.user.id,
      session.session.id,
      url.searchParams.get("embed") === "1",
      workspaceID,
      theme,
    ),
    302,
  );
}

async function handleRuntimeAccess(
  services: ApiServices,
  session: AuthenticatedSession,
  url: URL,
): Promise<Response> {
  const path = url.searchParams.get("path");
  const parsed = path?.match(RUNTIME_PATH_PATTERN);
  const attemptID = parsed?.[1];
  const route = parsed?.[2];
  const previewChannel = parsed?.[3];
  if (!path || !attemptID || !route) {
    return json({ error: "Runtime path is invalid" }, 400);
  }
  await services.accessController.requireRuntime(session.user.id, attemptID, "app");
  if (!(await services.demandRuntime(attemptID, session.user.id))) {
    return json({ error: "Runtime is not ready" }, 409);
  }
  if (previewChannel && !services.runtimeHub.hasAppChannel(attemptID, previewChannel)) {
    return json({ error: "Declared App is not available" }, 404);
  }
  const token = await services.runtimeAccess.issue({
    attemptID,
    channel: "app",
    appChannel: previewChannel ?? "app",
    userID: session.user.id,
    sessionID: session.session.id,
    expires: Date.now() + 8 * 60 * 60 * 1_000,
    mode: url.searchParams.get("embed") === "1" ? "embedded" : "top-level",
  });
  const destination = new URL(path, services.kabiroOrigin);
  destination.host = new URL(
    appRuntimeOrigin(services.kabiroOrigin, attemptID, previewChannel ?? "app"),
  ).host;
  // The isolated hostname already identifies the App. Its router must see
  // the same customer path in the browser as the upstream server sees.
  destination.pathname = destination.pathname.slice(`/runtime/${attemptID}/${route}`.length) || "/";
  destination.searchParams.set("kabiro-grant", token);
  return Response.redirect(destination, 302);
}

async function handleAuthenticatedApiRoute(
  services: ApiServices,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const session = await services.requireSession(request);
  if (!session) return json({ error: "Authentication required" }, 401);
  await services.accessController.authorizeAPI(request, session.user.id);

  const routeHandlers = [
    services.readInvalidationRoutes,
    services.forgeIdentityRoutes,
    services.reviewMediaRoutes,
    services.mcpOAuthCallback,
    services.sourceProtocol,
    services.voiceRoutes,
    services.projectAgentRoutes,
  ];
  for (const handler of routeHandlers) {
    const response = await handler?.(request, session.user.id);
    if (response) return response;
  }

  if (request.method === "GET" && url.pathname === "/api/developer-ide/access") {
    return handleDeveloperIdeAccess(services.developerIDEEdge, session, url);
  }
  if (request.method === "GET" && url.pathname === "/api/runtime-access") {
    return handleRuntimeAccess(services, session, url);
  }
  return undefined;
}

export function createApiProtocol(services: ApiServices) {
  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, services.kabiroOrigin);
      if (await isBlockedByMaintenance(services, request, url)) {
        return json(
          {
            error:
              "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
          },
          503,
          { "retry-after": "30" },
        );
      }

      const publicResponse = await handlePublicApiRoute(services, request, url);
      if (publicResponse) return publicResponse;

      if (
        url.pathname.startsWith("/api/") &&
        !READ_ONLY_METHODS.has(request.method) &&
        !sameKabiroOrigin(request, services.kabiroOrigin)
      ) {
        return json({ error: "Kabiro command origin is invalid" }, 403);
      }
      if (url.pathname.startsWith("/api/attachments/")) {
        const session = await services.requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        return (
          (await services.attachmentRoutes(request, session.user.id)) ??
          new Response(null, { status: 404 })
        );
      }
      if (url.pathname.startsWith("/api/")) {
        const authenticatedResponse = await handleAuthenticatedApiRoute(services, request, url);
        if (authenticatedResponse) return authenticatedResponse;
      }
      return json({ error: "Not found" }, 404);
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}

type HookServices = Pick<KabiroApplication, "monitoringRoutes">;
type EditorServices = Pick<KabiroApplication, "developerIDEEdge">;

export type KabiroProtocolServices = Parameters<typeof createApiProtocol>[0] &
  Parameters<typeof createInternalProtocol>[0] &
  Parameters<typeof createRuntimeProtocol>[0] &
  Parameters<typeof createHealthProtocol>[0] &
  HookServices &
  EditorServices;

export function createKabiroProtocols(application: KabiroProtocolServices) {
  return {
    api: createApiProtocol(application),
    internal: createInternalProtocol(application),
    runtime: createRuntimeProtocol(application),
    health: createHealthProtocol(application),
    hooks: async (request: Request): Promise<Response> => {
      try {
        return (
          (await application.monitoringRoutes.intake(request)) ??
          new Response("Not found", { status: 404 })
        );
      } catch (cause) {
        return protocolFailure(request, cause);
      }
    },
    editor: async (request: Request): Promise<Response> => {
      try {
        return await application.developerIDEEdge.route(request);
      } catch (cause) {
        return protocolFailure(request, cause);
      }
    },
  };
}
export type KabiroProtocols = ReturnType<typeof createKabiroProtocols>;

// Keep Start's injected host context at the framework boundary. The RC route
// generics do not carry the optional fetch context through every parent route.
export function kabiroProtocolContext(context: unknown): KabiroProtocols {
  const protocols = (context as { protocols?: KabiroProtocols } | undefined)?.protocols;
  if (!protocols) throw new Response("Kabiro host unavailable", { status: 503 });
  return protocols;
}
