import { authorizeRuntimeSourceIn } from "../../coding/runtime/api";
import {
  runtimeSourcePath,
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "../../coding/runtime/git-http";
import { personalGitRepository } from "../../coding/workspace/personal-git";
import type { KabiroApplication } from "./application";
import { kabiroRequestURL, protocolFailure } from "./http";

type InternalServices = Pick<
  KabiroApplication,
  | "buildBrowserEndpoint"
  | "database"
  | "mcpSourceEndpoint"
  | "relayModel"
  | "releaseController"
  | "runtimeBootstrapEndpoint"
  | "runtimeEnvironmentByActorEndpoint"
  | "kabiroOrigin"
> & {
  forgeConfig?: KabiroApplication["forgeConfig"];
  learningMcpEndpoint?: KabiroApplication["learningMcpEndpoint"];
};

const notFound = () => new Response("Not found", { status: 404 });

export function createInternalProtocol(services: InternalServices) {
  const {
    buildBrowserEndpoint,
    database,
    forgeConfig,
    learningMcpEndpoint,
    mcpSourceEndpoint,
    relayModel,
    releaseController,
    runtimeBootstrapEndpoint,
    runtimeEnvironmentByActorEndpoint,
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
    const repositoryUrl = await database.client
      .begin((sql) => authorizeRuntimeSourceIn(database, sql, attemptID))
      .catch(() => null);
    if (!repositoryUrl) return notFound();
    return serveRuntimeRepository(
      request,
      repositoryUrl.startsWith("file://")
        ? `file://${runtimeSourcePath(attemptID)}`
        : repositoryUrl,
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
    if (pathname === "/internal/runtime-bootstrap") return runtimeBootstrapEndpoint(request);
    if (pathname === "/internal/runtime-environment/by-actor")
      return runtimeEnvironmentByActorEndpoint(request);
    const browserTool = pathname.match(/^\/internal\/build-browser\/([0-9a-f-]+)\/([0-9a-f-]+)$/);
    if (browserTool?.[1] && browserTool[2])
      return buildBrowserEndpoint(request, { attemptID: browserTool[1], turnID: browserTool[2] });
    const learningTool = pathname.match(/^\/internal\/learning\/([0-9a-f-]+)$/);
    if (learningTool?.[1] && learningMcpEndpoint)
      return learningMcpEndpoint.handle(request, learningTool[1]);
    const sourceTool = pathname.match(/^\/internal\/mcp\/([0-9a-f-]+)\/([0-9a-f-]+)$/);
    if (sourceTool?.[1] && sourceTool[2])
      return mcpSourceEndpoint(request, sourceTool[1], sourceTool[2]);
    const modelRelay = pathname.match(
      /^\/internal\/model\/([0-9a-f-]+)\/v1\/(chat\/completions|responses|messages|models\/[A-Za-z0-9._-]+:(?:streamGenerateContent|generateContent))$/,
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
