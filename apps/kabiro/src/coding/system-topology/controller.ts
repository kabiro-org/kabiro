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
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export function createSystemTopologyController(deps: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
}) {
  const { database, forge, forgeOwner } = deps;

  const repoCache = new Map<string, { repoPaths: string[]; systemJson: string | undefined }>();

  async function readRepo(repositoryUrl: string | undefined, defaultBranch?: string | undefined) {
    if (!forge || !repositoryUrl)
      return { repoPaths: [] as string[], systemJson: undefined as string | undefined };
    try {
      const parsed = forgeRepositoryFromURL(repositoryUrl.trim());
      const repo = forgeOwner ? { owner: forgeOwner, name: parsed.name } : parsed;
      const branch = defaultBranch
        ? ((await forge.getBranch(repo, defaultBranch)) ?? (await forge.getDefaultBranch(repo)))
        : await forge.getDefaultBranch(repo);
      const cacheKey = `${repo.owner}/${repo.name}@${branch.headSha}`;
      const cached = repoCache.get(cacheKey);
      if (cached) return cached;
      const entries = await forge.listFiles(repo, branch.headSha);
      const systemJson = entries.some((e) => e.path === ".kabiro/system.json")
        ? ((await forge.getOptionalFile(repo, ".kabiro/system.json", branch.headSha)) ?? undefined)
        : undefined;
      const result = { repoPaths: entries.map((e) => e.path), systemJson };
      if (repoCache.size >= 32) repoCache.clear();
      repoCache.set(cacheKey, result);
      return result;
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
          defaultBranch: project.defaultBranch,
          otelTopology: project.otelTopology,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);

      const includeRepo = options?.includeRepo ?? true;
      const [scan, incidents, releases] = await Promise.all([
        includeRepo
          ? readRepo(projRow?.repositoryUrl, projRow?.defaultBranch)
          : Promise.resolve({ repoPaths: [] as string[], systemJson: undefined }),
        database.db
          .select({
            id: monitoringIncident.id,
            title: monitoringIncident.title,
            context: sql<string>`left(coalesce(${monitoringIncident.context}, ''), 240)`,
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
      });
    },
  };
}
