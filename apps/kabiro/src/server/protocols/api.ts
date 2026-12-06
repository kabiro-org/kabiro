import { json, sameKabiroOrigin } from "../../http";
import { installationInMaintenance } from "../../installation/maintenance";
import { kabiroRequestURL } from "../../request-origin";
import { appRuntimeOrigin } from "../../runtime-origins";
import { handleZeroMutate, handleZeroQuery } from "../../zero/http";
import type { KabiroApplication } from "../application";

import { protocolFailure } from "./failure";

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
  deployOidcIssuer?: KabiroApplication["deployOidcIssuer"];
  voiceRoutes?: KabiroApplication["voiceRoutes"];
  projectAgentRoutes?: KabiroApplication["projectAgentRoutes"];
};
export function createApiProtocol(services: ApiServices) {
  const {
    accessController,
    attachmentRoutes,
    database,
    demandRuntime,
    deployOidcIssuer,
    developerIDEEdge,
    kabiroAuth,
    kabiroOrigin,
    externalMCP,
    workspaceTransferRoutes,
    forgeIdentityRoutes,
    mcpOAuthCallback,
    requireSession,
    reviewMediaRoutes,
    runtimeAccess,
    runtimeHub,
    sourceProtocol,
    projectAgentRoutes,
    voiceRoutes,
    wikiSourceUpdates,
  } = services;
  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      if (
        process.env["KABIRO_HELM_RELEASE"] &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
        new URL(request.url).pathname.startsWith("/api/") &&
        !new URL(request.url).pathname.startsWith("/api/auth/") &&
        new URL(request.url).pathname !== "/api/zero/query" &&
        (await installationInMaintenance(database))
      )
        return json(
          {
            error:
              "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
          },
          503,
          { "retry-after": "30" },
        );
      const sourceEvent = url.pathname.match(/^\/api\/wiki\/source-events\/([0-9a-f-]{36})$/);
      if (sourceEvent?.[1]) return await wikiSourceUpdates.receive(request, sourceEvent[1]);
      if (url.pathname === "/api/auth/.well-known/openid-configuration" && request.method === "GET")
        return json(await kabiroAuth.discovery());
      if (
        url.pathname === "/api/deploy-oidc/.well-known/openid-configuration" &&
        request.method === "GET" &&
        deployOidcIssuer
      ) {
        return json(deployOidcIssuer.discoveryDocument());
      }
      if (
        url.pathname === "/api/deploy-oidc/jwks.json" &&
        request.method === "GET" &&
        deployOidcIssuer
      ) {
        await deployOidcIssuer.ensureInitialized();
        return json(deployOidcIssuer.jwksDocument());
      }
      if (url.pathname.startsWith("/api/auth/")) return kabiroAuth.handler(request);
      if (url.pathname === "/api/mcp") return externalMCP(request);
      if (url.pathname.startsWith("/api/workspace-transfers/"))
        return workspaceTransferRoutes(request);
      if (url.pathname === "/api/zero/query" && request.method === "POST") {
        return handleZeroQuery(request, database, await requireSession(request));
      }
      if (url.pathname === "/api/zero/mutate" && request.method === "POST") {
        if (!sameKabiroOrigin(request))
          return json({ error: "Kabiro command origin is invalid" }, 403);
        return handleZeroMutate(request, database, await requireSession(request));
      }
      if (
        url.pathname.startsWith("/api/") &&
        request.method !== "GET" &&
        !sameKabiroOrigin(request)
      ) {
        return json({ error: "Kabiro command origin is invalid" }, 403);
      }
      if (url.pathname.startsWith("/api/attachments/")) {
        const session = await requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        return (
          (await attachmentRoutes(request, session.user.id)) ?? new Response(null, { status: 404 })
        );
      }
      if (url.pathname.startsWith("/api/")) {
        const session = await requireSession(request);
        if (!session) return json({ error: "Authentication required" }, 401);
        await accessController.authorizeAPI(request, session.user.id);
        const forgeIdentityResponse = await forgeIdentityRoutes(request, session.user.id);
        if (forgeIdentityResponse) return forgeIdentityResponse;
        const reviewMediaResponse = await reviewMediaRoutes(request, session.user.id);
        if (reviewMediaResponse) return reviewMediaResponse;
        const mcpResponse = await mcpOAuthCallback(request, session.user.id);
        if (mcpResponse) return mcpResponse;
        const sourceResponse = await sourceProtocol(request, session.user.id);
        if (sourceResponse) return sourceResponse;
        const voiceResponse = await voiceRoutes?.(request, session.user.id);
        if (voiceResponse) return voiceResponse;
        const projectAgentResponse = await projectAgentRoutes?.(request, session.user.id);
        if (projectAgentResponse) return projectAgentResponse;
        if (url.pathname === "/api/developer-ide/access" && request.method === "GET") {
          const workspaceID = url.searchParams.get("workspace") ?? undefined;
          if (workspaceID && !/^[a-f0-9-]{36}$/.test(workspaceID))
            return json({ error: "Workspace identity is invalid" }, 400);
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
        if (url.pathname === "/api/runtime-access" && request.method === "GET") {
          const path = url.searchParams.get("path");
          const parsed = path?.match(
            /^\/runtime\/([0-9a-f-]+)\/(app|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))\//,
          );
          const attemptID = parsed?.[1];
          const route = parsed?.[2];
          const previewChannel = parsed?.[3];
          if (!path || !attemptID || !route) {
            return json({ error: "Runtime path is invalid" }, 400);
          }
          await accessController.requireRuntime(session.user.id, attemptID, "app");
          if (!(await demandRuntime(attemptID, session.user.id)))
            return json({ error: "Runtime is not ready" }, 409);
          if (previewChannel && !runtimeHub.hasAppChannel(attemptID, previewChannel)) {
            return json({ error: "Declared App is not available" }, 404);
          }
          const token = await runtimeAccess.issue({
            attemptID,
            channel: "app",
            appChannel: previewChannel ?? "app",
            userID: session.user.id,
            sessionID: session.session.id,
            expires: Date.now() + 8 * 60 * 60 * 1_000,
            mode: url.searchParams.get("embed") === "1" ? "embedded" : "top-level",
          });
          const destination = new URL(
            path,
            process.env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000",
          );
          destination.host = new URL(
            appRuntimeOrigin(kabiroOrigin, attemptID, previewChannel ?? "app"),
          ).host;
          // The isolated hostname already identifies the App. Its router must see
          // the same customer path in the browser as the upstream server sees.
          destination.pathname =
            destination.pathname.slice(`/runtime/${attemptID}/${route}`.length) || "/";
          destination.searchParams.set("kabiro-grant", token);
          return Response.redirect(destination, 302);
        }
      }
      return json({ error: "Not found" }, 404);
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}
