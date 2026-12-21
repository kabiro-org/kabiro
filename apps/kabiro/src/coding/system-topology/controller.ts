import { and, desc, eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { monitoringIncident, project, projectRelease } from "#db/schema";
import {
  type ObservedOtelEdge,
  type ObservedOtelService,
  parseSystemJsonSafe,
  type SystemTopologySnapshot,
  synthesizeSystemTopology,
} from "#domain/system-topology";
import type { createForgejoClient } from "#forge/forge";
import type { createMCPConnections } from "../../integrations/mcp/api";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export function createSystemTopologyController(deps: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
}) {
  const { database, forge, forgeOwner, mcpConnections } = deps;

  async function readRepo(repositoryUrl: string | undefined) {
    const repoName = repositoryUrl
      ? (/\/([\w.-]+?)(?:\.git)?$/i.exec(repositoryUrl.trim())?.[1] ?? null)
      : null;
    if (!forge || !forgeOwner || !repoName)
      return { repoPaths: [] as string[], systemJson: undefined as string | undefined };
    try {
      const repo = { owner: forgeOwner, name: repoName };
      const { headSha } = await forge.getDefaultBranchCached(repo);
      const entries = await forge.listFiles(repo, headSha);
      const systemJson = entries.some((e) => e.path === ".kabiro/system.json")
        ? ((await forge.getOptionalFile(repo, ".kabiro/system.json", headSha)) ?? undefined)
        : undefined;
      return { repoPaths: entries.map((e) => e.path), systemJson };
    } catch {
      return { repoPaths: [] as string[], systemJson: undefined };
    }
  }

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
      const [projRow] = await database.db
        .select({
          name: project.name,
          repositoryUrl: project.repositoryUrl,
          otelTopology: project.otelTopology,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);

      const [scan, incidents, releases, mcps] = await Promise.all([
        (options?.includeRepo ?? true)
          ? readRepo(projRow?.repositoryUrl)
          : Promise.resolve({ repoPaths: [] as string[], systemJson: undefined }),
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
          : Promise.resolve([]),
      ]);

      const rawOtel = (projRow?.otelTopology ?? {}) as {
        services?: ObservedOtelService[];
        edges?: ObservedOtelEdge[];
      };
      return synthesizeSystemTopology({
        projectId: projectID,
        projectName: projRow?.name ?? "Project",
        contract: parseSystemJsonSafe(scan.systemJson),
        repoPaths: scan.repoPaths,
        releases: releases.flatMap((r) =>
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
        ),
        observedServices: Array.isArray(rawOtel.services) ? rawOtel.services : [],
        observedEdges: Array.isArray(rawOtel.edges) ? rawOtel.edges : [],
        incidents,
        mcps,
      });
    },
  };
}
