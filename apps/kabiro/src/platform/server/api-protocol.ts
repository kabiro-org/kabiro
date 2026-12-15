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
  voiceRoutes?: KabiroApplication["voiceRoutes"];
  projectAgentRoutes?: KabiroApplication["projectAgentRoutes"];
  readInvalidationRoutes?: KabiroApplication["readInvalidationRoutes"];
};

type AuthenticatedSession = NonNullable<Awaited<ReturnType<ApiServices["requireSession"]>>>;

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const WIKI_SOURCE_EVENT_PATTERN = /^\/api\/wiki\/source-events\/([0-9a-f-]{36})$/;
const WORKSPACE_ID_PATTERN = /^[a-f0-9-]{36}$/;
const IDE_ACCENT_PATTERN = /^#[0-9a-f]{3,8}$/i;
const IDE_SURFACE_PATTERN = /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/;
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

const redirectResponse = (location: string) =>
  new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
    },
  });

async function handlePublicApiRoute(
  services: ApiServices,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const sourceEvent = url.pathname.match(WIKI_SOURCE_EVENT_PATTERN);
  if (sourceEvent?.[1]) return await services.wikiSourceUpdates.receive(request, sourceEvent[1]);
  if (request.method === "GET" && url.pathname === "/api/auth/.well-known/openid-configuration") {
    return json(await services.kabiroAuth.discovery());
  }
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
  const projectParam = url.searchParams.get("project") ?? undefined;
  const projectID =
    !workspaceID && projectParam && WORKSPACE_ID_PATTERN.test(projectParam)
      ? projectParam
      : undefined;
  const themeParam = url.searchParams.get("theme");
  const theme = themeParam === "dark" || themeParam === "light" ? themeParam : undefined;
  const accentParam = url.searchParams.get("accent")?.trim();
  const accent = accentParam && IDE_ACCENT_PATTERN.test(accentParam) ? accentParam : undefined;
  const surfaceParam = url.searchParams.get("surface")?.trim();
  const surface = surfaceParam && IDE_SURFACE_PATTERN.test(surfaceParam) ? surfaceParam : undefined;
  const location = await developerIDEEdge.issue(
    session.user.id,
    session.session.id,
    url.searchParams.get("embed") === "1",
    workspaceID,
    theme,
    accent || surface || projectID
      ? {
          ...(accent ? { accent } : {}),
          ...(surface ? { surface } : {}),
          ...(projectID ? { projectID } : {}),
        }
      : undefined,
  );
  return redirectResponse(location.toString());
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
  return redirectResponse(destination.toString());
}

async function handleAuthenticatedApiRoute(
  services: ApiServices,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const session = await services.requireSession(request);
  if (!session) return json({ error: "Authentication required" }, 401);

  const { pathname } = url;
  if (pathname === "/api/events/invalidation") {
    return services.readInvalidationRoutes?.(request, session.user.id);
  }
  if (pathname.startsWith("/api/workspaces/")) {
    return services.sourceProtocol(request, session.user.id);
  }
  if (pathname.startsWith("/api/changes/")) {
    return services.reviewMediaRoutes(request, session.user.id);
  }
  if (pathname.startsWith("/api/project-agents/")) {
    return services.projectAgentRoutes?.(request, session.user.id);
  }
  if (pathname.startsWith("/api/voice/")) {
    return services.voiceRoutes?.(request, session.user.id);
  }
  if (pathname === "/api/mcp/oauth/callback") {
    return services.mcpOAuthCallback(request, session.user.id);
  }
  if (pathname.startsWith("/api/admin/forge/")) {
    return services.forgeIdentityRoutes(request, session.user.id);
  }
  if (request.method === "GET" && pathname === "/api/developer-ide/access") {
    return handleDeveloperIdeAccess(services.developerIDEEdge, session, url);
  }
  if (request.method === "GET" && pathname === "/api/runtime-access") {
    return handleRuntimeAccess(services, session, url);
  }
  return undefined;
}

export function createApiProtocol(services: ApiServices) {
  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, services.kabiroOrigin);
      if (await isBlockedByMaintenance(services, request, url)) {
        return maintenanceUnavailableResponse();
      }

      const publicResponse = await handlePublicApiRoute(services, request, url);
      if (publicResponse) return publicResponse;

      if (url.pathname.startsWith("/api/") && !READ_ONLY_METHODS.has(request.method)) {
        const invalidOrigin = requireKabiroOrigin(request, services.kabiroOrigin);
        if (invalidOrigin) return invalidOrigin;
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
