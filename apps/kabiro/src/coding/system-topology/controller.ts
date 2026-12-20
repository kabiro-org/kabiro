import { and, desc, eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  developmentWorkspace,
  monitoringHook,
  monitoringIncident,
  project,
  projectRelease,
  runtimeAttempt,
} from "#db/schema";
import { synthesizeSystemTopology } from "#domain/system-topology";
import {
  declaredAppsFromContract,
  parseActorTemplateContainers,
  parseSystemJsonSafe,
  type SystemRuntimeSummary,
  type SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import type { createForgejoClient } from "#forge/forge";
import type { createMCPConnections } from "../../integrations/mcp/api";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { readPersonalWorkspaceOverlay } from "../workspace/api";

const EMPTY_SCAN = {
  repoPaths: [] as string[],
  repoFiles: [] as Array<{ path: string; content: string }>,
};

const isTopologyCandidate = (path: string, tplPath: string) =>
  path === ".kabiro/system.json" || path === ".kabiro/release.json" || path === tplPath;

const summarizeEnvironments = (
  environments: typeof project.$inferSelect.environments | null | undefined,
): SystemRuntimeSummary["environments"] =>
  (["development", "main-preview"] as const).map((name) => {
    const entry = environments?.[name];
    const vars = (entry?.manifest as { variables?: unknown[] } | null)?.variables;
    const variableCount = Array.isArray(vars) ? vars.length : 0;
    return {
      name,
      variableCount,
      configured: Boolean(entry && (entry.version > 0 || variableCount > 0 || entry.secretKey)),
    };
  });

const mapStagingState = (state: string | undefined): SystemRuntimeSummary["stagingState"] =>
  !state
    ? "none"
    : state === "ready" || state === "starting" || state === "paused" || state === "failed"
      ? state
      : "stopped";

export function createSystemTopologyController(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
  runtimeHub?:
    | Pick<
        RuntimeHub,
        "connected" | "parentOperation" | "request" | "appChannels" | "sourceConnected"
      >
    | undefined;
}) {
  const { database, forge, forgeOwner, mcpConnections, runtimeHub } = dependencies;

  async function readProjectRepository(repositoryUrl: string | undefined, tplPath: string) {
    const repoName = repositoryUrl
      ? (/\/([\w.-]+?)(?:\.git)?$/i.exec(repositoryUrl.trim())?.[1] ?? null)
      : null;
    if (!forge || !forgeOwner || !repoName) return EMPTY_SCAN;
    try {
      const repo = { owner: forgeOwner, name: repoName };
      const { headSha } = await forge.getDefaultBranchCached(repo);
      const entries = await forge.listFiles(repo, headSha);
      const loaded = await Promise.all(
        entries
          .filter((e) => isTopologyCandidate(e.path, tplPath))
          .map(async (e) => {
            const content = (await forge.getOptionalFile(repo, e.path, headSha)) ?? "";
            return content ? { path: e.path, content } : undefined;
          }),
      );
      return {
        repoPaths: entries.map((e) => e.path),
        repoFiles: loaded.filter((f): f is { path: string; content: string } => Boolean(f)),
      };
    } catch {
      return EMPTY_SCAN;
    }
  }

  async function resolveStagingAttempt(projectID: string, attachedId: string | null | undefined) {
    const cols = {
      id: runtimeAttempt.id,
      state: runtimeAttempt.state,
      revision: runtimeAttempt.revision,
    };
    if (attachedId) {
      const [attached] = await database.db
        .select(cols)
        .from(runtimeAttempt)
        .where(and(eq(runtimeAttempt.id, attachedId), eq(runtimeAttempt.projectId, projectID)))
        .limit(1);
      if (attached) return attached;
    }
    const [latest] = await database.db
      .select(cols)
      .from(runtimeAttempt)
      .where(
        and(eq(runtimeAttempt.projectId, projectID), eq(runtimeAttempt.isolatedKind, "staging")),
      )
      .orderBy(desc(runtimeAttempt.updatedAt))
      .limit(1);
    return latest;
  }

  const loadMcps = (userID: string, projectID: string) =>
    mcpConnections
      ? mcpConnections.library
          .view(userID, projectID)
          .then((v) =>
            v.entries.flatMap((e) =>
              e.connection
                ? [
                    {
                      id: e.id,
                      name: e.current.content.name,
                      description: e.current.content.description,
                      connected: e.connection.state === "ready",
                    },
                  ]
                : [],
            ),
          )
          .catch(() => [])
      : Promise.resolve([]);

  return {
    async snapshot(
      userID: string,
      projectID: string,
      options?: { includeRepo?: boolean | undefined },
    ): Promise<SystemTopologySnapshot> {
      const access = await projectAccessIn(database.db, userID, projectID);
      if (!access.develop && !access.manage)
        throw new CommandError(
          "forbidden",
          "Developer or Project Manager permission is required to view System topology.",
        );
      const includeRepo = options?.includeRepo ?? true;
      const [projRow] = await database.db
        .select({
          id: project.id,
          name: project.name,
          repositoryUrl: project.repositoryUrl,
          actorTemplatePath: project.actorTemplatePath,
          otelTopology: project.otelTopology,
          environments: project.environments,
          stagingAttemptId: project.stagingAttemptId,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      const actorTemplatePath = projRow?.actorTemplatePath || ".kabiro/actor-template.json";

      const [scan, hooks, incidents, releases, mcps, overlay, latestStaging, activeWs] =
        await Promise.all([
          includeRepo
            ? readProjectRepository(projRow?.repositoryUrl, actorTemplatePath)
            : Promise.resolve(EMPTY_SCAN),
          database.db
            .select({ id: monitoringHook.id })
            .from(monitoringHook)
            .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
            .limit(1),
          database.db
            .select({
              id: monitoringIncident.id,
              title: monitoringIncident.title,
              status: monitoringIncident.state,
              context: sql<string>`left(coalesce(${monitoringIncident.context}, ''), 240)`,
              ticketId: monitoringIncident.ticketId,
              createdAt: monitoringIncident.lastSeenAt,
            })
            .from(monitoringIncident)
            .where(eq(monitoringIncident.projectId, projectID))
            .orderBy(desc(monitoringIncident.lastSeenAt))
            .limit(20)
            .then((rows) => rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }))),
          database.db
            .select({
              id: projectRelease.id,
              version: projectRelease.version,
              commitSha: projectRelease.commitSha,
              publishedAt: projectRelease.publishedAt,
              artifactCount: sql<number>`coalesce(jsonb_array_length(${projectRelease.artifacts}), 0)`,
            })
            .from(projectRelease)
            .where(
              and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
            )
            .orderBy(desc(projectRelease.publishedAt))
            .limit(12),
          loadMcps(userID, projectID),
          includeRepo && access.develop && runtimeHub
            ? readPersonalWorkspaceOverlay(database, runtimeHub, userID, projectID, (p) =>
                isTopologyCandidate(p, actorTemplatePath),
              )
            : Promise.resolve(null),
          resolveStagingAttempt(projectID, projRow?.stagingAttemptId),
          database.db
            .select({ id: developmentWorkspace.id })
            .from(developmentWorkspace)
            .innerJoin(runtimeAttempt, eq(runtimeAttempt.workspaceId, developmentWorkspace.id))
            .where(
              and(eq(developmentWorkspace.projectId, projectID), eq(runtimeAttempt.state, "ready")),
            )
            .limit(20),
        ]);

      const fileMap = new Map(scan.repoFiles.map((f) => [f.path, f.content]));
      const workspaceOverlayPaths =
        overlay?.files.map((f) => {
          fileMap.set(f.path, f.content);
          return f.path;
        }) ?? [];
      const stagingConnected =
        latestStaging?.state === "ready" && Boolean(runtimeHub?.connected(latestStaging.id));
      const stagingChannels = new Set(
        latestStaging && stagingConnected && runtimeHub
          ? runtimeHub.appChannels(latestStaging.id)
          : [],
      );
      const releaseSummaries = releases.flatMap((r) =>
        r.publishedAt
          ? [
              {
                id: r.id,
                version: r.version,
                commitSha: r.commitSha,
                publishedAt: r.publishedAt.toISOString(),
                artifactCount: Number(r.artifactCount) || 0,
              },
            ]
          : [],
      );
      const rawOtel = (projRow?.otelTopology ?? {}) as {
        services?: Parameters<typeof synthesizeSystemTopology>[0]["observedServices"];
        edges?: Parameters<typeof synthesizeSystemTopology>[0]["observedEdges"];
      };

      return synthesizeSystemTopology({
        projectId: projectID,
        projectName: projRow?.name ?? "Project",
        actorTemplatePath,
        runtime: {
          stagingState: mapStagingState(latestStaging?.state),
          stagingRevision: latestStaging?.revision ?? null,
          activeWorkspaces: new Set(activeWs.map((r) => r.id)).size,
          apps: declaredAppsFromContract(
            parseSystemJsonSafe(fileMap.get(".kabiro/system.json")),
            stagingChannels,
          ),
          containers: parseActorTemplateContainers(fileMap.get(actorTemplatePath)),
          environments: summarizeEnvironments(projRow?.environments),
        },
        hasMonitoringHook: hooks.length > 0,
        repoPaths: overlay
          ? [...new Set([...scan.repoPaths, ...overlay.dirtyPaths])]
          : scan.repoPaths,
        repoFiles: [...fileMap.entries()].map(([path, content]) => ({ path, content })),
        workspaceOverlayPaths,
        releases: releaseSummaries,
        observedServices: Array.isArray(rawOtel.services) ? rawOtel.services : [],
        observedEdges: Array.isArray(rawOtel.edges) ? rawOtel.edges : [],
        incidents,
        mcps,
        latestRelease: releaseSummaries[0] ?? null,
      });
    },
  };
}
