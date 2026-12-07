import { and, eq, inArray, isNull } from "drizzle-orm";
import { project, runtimeAttempt } from "#db/schema";
import { kabiroRequestURL } from "../../request-origin";
import {
  runtimeSourcePath,
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "../../runtime/git-http";
import { substrateWorkspaceSourceIn } from "../../runtime/substrate-grant";
import { substrateIsolatedSourceIn } from "../../runtime/substrate-isolated-grant";
import { substrateVerificationSourceIn } from "../../runtime/substrate-verification-grant";
import { personalGitRepository } from "../../workspace/personal-git";
import type { KabiroApplication } from "../application";

import { protocolFailure } from "./failure";

type InternalServices = Pick<
  KabiroApplication,
  | "buildBrowserEndpoint"
  | "database"
  | "mcpSourceEndpoint"
  | "relayModel"
  | "releaseController"
  | "runtimeEnvironmentEndpoint"
  | "workspaceSources"
  | "kabiroOrigin"
> & {
  forgeConfig?: KabiroApplication["forgeConfig"];
};
export function createInternalProtocol(services: InternalServices) {
  const {
    buildBrowserEndpoint,
    database,
    forgeConfig,
    mcpSourceEndpoint,
    relayModel,
    releaseController,
    runtimeEnvironmentEndpoint,
    workspaceSources,
    kabiroOrigin,
  } = services;
  async function handlePersonalGitSource(
    request: Request,
    commandID: string,
    capability: string,
  ): Promise<Response> {
    if (!validRuntimeSourceCapability(`personal-git:${commandID}`, capability))
      return new Response("Not found", { status: 404 });
    const target = await personalGitRepository(database, commandID);
    if (!target) return new Response("Not found", { status: 404 });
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
      return new Response("Not found", { status: 404 });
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
    if (!repository) return new Response("Not found", { status: 404 });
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
    if (!granted) return new Response("Not found", { status: 404 });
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
    const nativeSource = pathname.match(/^\/internal\/substrate-source\/([0-9a-f-]{36})$/);
    if (nativeSource?.[1]) return workspaceSources.nativeRestore(request, nativeSource[1]);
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
    return new Response("Not found", { status: 404 });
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
