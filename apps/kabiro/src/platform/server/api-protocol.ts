import { IDE_ACCENT_PATTERN, IDE_SURFACE_PATTERN } from "../../coding/workspace/developer-ide-edge";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { installationInMaintenance } from "../installation/maintenance";
import type { KabiroApplication } from "./application";
import {
  json,
  kabiroRequestURL,
  maintenanceUnavailableResponse,
  protocolFailure,
  requireKabiroOrigin,
} from "./http";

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
  voiceRoutes?: KabiroApplication["voiceRoutes"];
  projectAgentRoutes?: KabiroApplication["projectAgentRoutes"];
  readInvalidationRoutes?: KabiroApplication["readInvalidationRoutes"];
};

type AuthenticatedSession = NonNullable<Awaited<ReturnType<ApiServices["requireSession"]>>>;

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const WIKI_SOURCE_EVENT_RE = /^\/api\/wiki\/source-events\/([0-9a-f-]{36})$/;
const UUID_RE = /^[a-f0-9-]{36}$/;
const RUNTIME_PATH_RE =
  /^\/runtime\/([0-9a-f-]+)\/(app|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))\//;

const redirect = (location: string) =>
  new Response(null, {
    status: 302,
    headers: { location, "cache-control": "private, no-store", "referrer-policy": "no-referrer" },
  });

async function handleDeveloperIdeAccess(
  developerIDEEdge: ApiServices["developerIDEEdge"],
  session: AuthenticatedSession,
  url: URL,
): Promise<Response> {
  const workspaceID = url.searchParams.get("workspace") ?? undefined;
  if (workspaceID && !UUID_RE.test(workspaceID))
    return json({ error: "Workspace identity is invalid" }, 400);
  const projectParam = url.searchParams.get("project") ?? undefined;
  const projectID =
    !workspaceID && projectParam && UUID_RE.test(projectParam) ? projectParam : undefined;
  const themeParam = url.searchParams.get("theme");
  const theme = themeParam === "dark" || themeParam === "light" ? themeParam : undefined;
  const accentParam = url.searchParams.get("accent")?.trim();
  const accent = accentParam && IDE_ACCENT_PATTERN.test(accentParam) ? accentParam : undefined;
  const surfaceParam = url.searchParams.get("surface")?.trim();
  const surface = surfaceParam && IDE_SURFACE_PATTERN.test(surfaceParam) ? surfaceParam : undefined;
  const extras =
    accent || surface || projectID
      ? {
          ...(accent ? { accent } : {}),
          ...(surface ? { surface } : {}),
          ...(projectID ? { projectID } : {}),
        }
      : undefined;
  const location = await developerIDEEdge.issue(
    session.user.id,
    session.session.id,
    url.searchParams.get("embed") === "1",
    workspaceID,
    theme,
    extras,
  );
  return redirect(location.toString());
}

async function handleRuntimeAccess(
  services: ApiServices,
  session: AuthenticatedSession,
  url: URL,
): Promise<Response> {
  const path = url.searchParams.get("path");
  const [, attemptID, route, previewChannel] = path?.match(RUNTIME_PATH_RE) ?? [];
  if (!path || !attemptID || !route) return json({ error: "Runtime path is invalid" }, 400);
  await services.accessController.requireRuntime(session.user.id, attemptID, "app");
  if (!(await services.demandRuntime(attemptID, session.user.id)))
    return json({ error: "Runtime is not ready" }, 409);
  if (previewChannel && !services.runtimeHub.hasAppChannel(attemptID, previewChannel))
    return json({ error: "Declared App is not available" }, 404);
  const appChannel = previewChannel ?? "app";
  const token = await services.runtimeAccess.issue({
    attemptID,
    channel: "app",
    appChannel,
    userID: session.user.id,
    sessionID: session.session.id,
    expires: Date.now() + 8 * 60 * 60 * 1_000,
    mode: url.searchParams.get("embed") === "1" ? "embedded" : "top-level",
  });
  const destination = new URL(path, services.kabiroOrigin);
  destination.host = new URL(appRuntimeOrigin(services.kabiroOrigin, attemptID, appChannel)).host;
  destination.pathname = destination.pathname.slice(`/runtime/${attemptID}/${route}`.length) || "/";
  destination.searchParams.set("kabiro-grant", token);
  return redirect(destination.toString());
}

async function dispatchAuthenticated(
  services: ApiServices,
  request: Request,
  url: URL,
  session: AuthenticatedSession,
): Promise<Response | undefined> {
  const { pathname } = url;
  const uid = session.user.id;
  if (pathname === "/api/events/invalidation")
    return services.readInvalidationRoutes?.(request, uid);
  if (pathname === "/api/mcp/oauth/callback") return services.mcpOAuthCallback(request, uid);
  if (request.method === "GET" && pathname === "/api/developer-ide/access")
    return handleDeveloperIdeAccess(services.developerIDEEdge, session, url);
  if (request.method === "GET" && pathname === "/api/runtime-access")
    return handleRuntimeAccess(services, session, url);
  const routes: ReadonlyArray<
    readonly [string, ((req: Request, uid: string) => Promise<Response | undefined>) | undefined]
  > = [
    ["/api/workspaces/", services.sourceProtocol],
    ["/api/changes/", services.reviewMediaRoutes],
    ["/api/project-agents/", services.projectAgentRoutes],
    ["/api/voice/", services.voiceRoutes],
    ["/api/admin/forge/", services.forgeIdentityRoutes],
  ];
  for (const [prefix, handler] of routes)
    if (pathname.startsWith(prefix)) return handler?.(request, uid);
  return undefined;
}

export function createApiProtocol(services: ApiServices) {
  const handlePublic = async (request: Request, url: URL): Promise<Response | undefined> => {
    const sourceEvent = url.pathname.match(WIKI_SOURCE_EVENT_RE);
    if (sourceEvent?.[1]) return services.wikiSourceUpdates.receive(request, sourceEvent[1]);
    if (request.method === "GET" && url.pathname === "/api/auth/.well-known/openid-configuration")
      return json(await services.kabiroAuth.discovery());
    if (url.pathname.startsWith("/api/auth/")) return services.kabiroAuth.handler(request);
    if (url.pathname === "/api/mcp") return services.externalMCP(request);
    return undefined;
  };

  const isBlockedByMaintenance = (request: Request, pathname: string) =>
    (services.helmRelease ?? process.env["KABIRO_HELM_RELEASE"]) &&
    !READ_ONLY_METHODS.has(request.method) &&
    pathname.startsWith("/api/") &&
    !pathname.startsWith("/api/auth/")
      ? installationInMaintenance(services.database)
      : Promise.resolve(false);

  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, services.kabiroOrigin);
      const { pathname } = url;
      if (await isBlockedByMaintenance(request, pathname)) return maintenanceUnavailableResponse();

      const pub = await handlePublic(request, url);
      if (pub) return pub;
      if (pathname.startsWith("/api/") && !READ_ONLY_METHODS.has(request.method)) {
        const invalidOrigin = requireKabiroOrigin(request, services.kabiroOrigin);
        if (invalidOrigin) return invalidOrigin;
      }
      if (pathname.startsWith("/api/")) {
        const session = await services.requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        if (pathname.startsWith("/api/attachments/"))
          return (
            (await services.attachmentRoutes(request, session.user.id)) ??
            new Response(null, { status: 404 })
          );
        const response = await dispatchAuthenticated(services, request, url, session);
        if (response) return response;
      }
      return json({ error: "Not found" }, 404);
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}
