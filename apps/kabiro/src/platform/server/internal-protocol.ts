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

  const routes: ReadonlyArray<
    readonly [RegExp, (req: Request, m: RegExpMatchArray) => Promise<Response>]
  > = [
    [
      /^\/internal\/releases\/([0-9a-f-]{36})\/credentials$/,
      (req, m) =>
        releaseController
          .credentials(req, m[1] as string)
          .catch(
            () => new Response(null, { status: 503, headers: { "cache-control": "no-store" } }),
          ),
    ],
    [
      /^\/internal\/build-browser\/([0-9a-f-]+)\/([0-9a-f-]+)$/,
      (req, m) => buildBrowserEndpoint(req, { attemptID: m[1] as string, turnID: m[2] as string }),
    ],
    [
      /^\/internal\/learning\/([0-9a-f-]+)$/,
      async (req, m) =>
        learningMcpEndpoint ? learningMcpEndpoint.handle(req, m[1] as string) : notFound(),
    ],
    [
      /^\/internal\/mcp\/([0-9a-f-]+)\/([0-9a-f-]+)$/,
      (req, m) => mcpSourceEndpoint(req, m[1] as string, m[2] as string),
    ],
    [
      /^\/internal\/model\/([0-9a-f-]+)\/v1\/(chat\/completions|responses|messages|models\/[A-Za-z0-9._-]+:(?:streamGenerateContent|generateContent))$/,
      (req, m) => relayModel(req, m[1] as string, m[2] as string),
    ],
    [
      /^\/internal\/personal-git\/([a-f0-9-]{36})\/([a-f0-9]{64})(\/.*)?$/,
      async (req, m) => {
        const [, id, cap] = m as [string, string, string];
        if (!validRuntimeSourceCapability(`personal-git:${id}`, cap)) return notFound();
        const target = await personalGitRepository(database, id);
        return target
          ? serveRuntimeRepository(req, target.repository, `/internal/personal-git/${id}/${cap}`, {
              allowPush: target.allowPush,
              ...(forgeConfig ? { forgeConfig } : {}),
            })
          : notFound();
      },
    ],
    [
      /^\/internal\/runtime-source\/([a-z0-9-]+)\/([0-9a-f]{64})(\/.*)?$/,
      async (req, m) => {
        const [, id, cap] = m as [string, string, string];
        if (!validRuntimeSourceCapability(id, cap)) return notFound();
        const repoUrl = await database.client
          .begin((sql) => authorizeRuntimeSourceIn(database, sql, id))
          .catch(() => null);
        return repoUrl
          ? serveRuntimeRepository(
              req,
              repoUrl.startsWith("file://") ? `file://${runtimeSourcePath(id)}` : repoUrl,
              `/internal/runtime-source/${id}/${cap}`,
              forgeConfig ? { forgeConfig } : undefined,
            )
          : notFound();
      },
    ],
  ];

  async function route(request: Request, pathname: string): Promise<Response> {
    if (pathname === "/internal/runtime-bootstrap") return runtimeBootstrapEndpoint(request);
    if (pathname === "/internal/runtime-environment/by-actor")
      return runtimeEnvironmentByActorEndpoint(request);
    for (const [pattern, handler] of routes) {
      const m = pathname.match(pattern);
      if (m) return handler(request, m);
    }
    return notFound();
  }

  return async (request: Request): Promise<Response> => {
    try {
      return await route(request, kabiroRequestURL(request, kabiroOrigin).pathname);
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}
