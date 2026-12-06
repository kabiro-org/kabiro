import { and, desc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  monitoringHook,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentRun,
  projectRelease,
} from "#db/schema";
import { isMastraCandidatePath } from "#domain/project/agents";
import {
  type SystemTopologyReleaseSummary,
  type SystemTopologySnapshot,
  synthesizeSystemTopology,
} from "#domain/project/system-topology";
import type { createForgejoClient } from "#forge/forge";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import type { createMCPConnections } from "../mcp/api";

function repositoryNameFromURL(rawUrl: string): string | null {
  const match = /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim());
  return match?.[1] ?? null;
}

export function createSystemTopologyController(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
}) {
  const { database, forge, forgeOwner, mcpConnections } = dependencies;

  return {
    async snapshot(userID: string, projectID: string): Promise<SystemTopologySnapshot> {
      const access = await database.client.begin(async (sql) =>
        projectAccessIn(sql, userID, projectID),
      );
      if (!access.develop && !access.manage) {
        throw new CommandError(
          "forbidden",
          "Developer or Project Manager permission is required to view System topology.",
        );
      }

      const [[proj], hooks, agents, prodRuns, incidents, releases] = await Promise.all([
        database.db
          .select({ id: project.id, name: project.name, repositoryUrl: project.repositoryUrl })
          .from(project)
          .where(eq(project.id, projectID))
          .limit(1),
        database.db
          .select({ id: monitoringHook.id })
          .from(monitoringHook)
          .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
          .limit(1),
        database.db
          .select({
            id: projectAgent.id,
            slug: projectAgent.slug,
            name: projectAgent.name,
            description: projectAgent.description,
            mcpConnectionIds: projectAgent.mcpConnectionIds,
            subAgentIds: projectAgent.subAgentIds,
          })
          .from(projectAgent)
          .where(eq(projectAgent.projectId, projectID)),
        database.db
          .select({
            id: projectAgentRun.id,
            agentId: projectAgentRun.agentId,
            entityName: projectAgentRun.entityName,
            kind: projectAgentRun.kind,
            status: projectAgentRun.status,
            environment: projectAgentRun.environment,
            promptVersion: projectAgentRun.promptVersion,
            durationMs: projectAgentRun.durationMs,
            feedbackScore: projectAgentRun.feedbackScore,
          })
          .from(projectAgentRun)
          .where(
            and(eq(projectAgentRun.projectId, projectID), eq(projectAgentRun.source, "production")),
          )
          .orderBy(desc(projectAgentRun.createdAt))
          .limit(200),
        database.db
          .select({
            id: monitoringIncident.id,
            title: monitoringIncident.title,
            status: monitoringIncident.state,
            context: monitoringIncident.context,
            ticketId: monitoringIncident.ticketId,
            createdAt: monitoringIncident.lastSeenAt,
          })
          .from(monitoringIncident)
          .where(eq(monitoringIncident.projectId, projectID))
          .orderBy(desc(monitoringIncident.lastSeenAt))
          .limit(60),
        database.db
          .select({
            id: projectRelease.id,
            version: projectRelease.version,
            commitSha: projectRelease.commitSha,
            publishedAt: projectRelease.publishedAt,
            artifacts: projectRelease.artifacts,
          })
          .from(projectRelease)
          .where(
            and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
          )
          .orderBy(desc(projectRelease.publishedAt))
          .limit(1),
      ]);

      // Optional MCP view
      const mcps: Array<{ id: string; name: string; description: string; connected: boolean }> = [];
      if (mcpConnections) {
        try {
          const view = await mcpConnections.library.view(userID, projectID);
          for (const entry of view.entries) {
            if (!entry.connection) continue;
            const rev = entry.revisions[0];
            mcps.push({
              id: entry.id,
              name: rev?.content.name ?? entry.id,
              description: rev?.content.description ?? "",
              connected: entry.connection.state === "ready",
            });
          }
        } catch {
          /* Ignore optional MCP read errors so System canvas stays resilient. */
        }
      }

      // Optional Forgejo repo scan
      let repoPaths: string[] = [];
      const repoFiles: Array<{ path: string; content: string }> = [];
      const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
      if (forge && forgeOwner && repoName) {
        try {
          const repository = { owner: forgeOwner, name: repoName };
          const defaultBranch = await forge.getDefaultBranch(repository);
          const entries = await forge.listFiles(repository, defaultBranch.headSha);
          repoPaths = entries.map((e) => e.path);
          const candidates = entries
            .filter(
              (entry) =>
                (isMastraCandidatePath(entry.path) ||
                  entry.path === ".kabiro/actor-template.json") &&
                entry.size <= 128_000,
            )
            .slice(0, 60);
          const loaded = await Promise.all(
            candidates.map(async (entry) => ({
              path: entry.path,
              content:
                (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "",
            })),
          );
          for (const f of loaded) {
            if (f.content.length > 0) repoFiles.push(f);
          }
        } catch {
          /* Repository may still be initializing; never block the System view. */
        }
      }

      const rel = releases[0];
      const latestRelease: SystemTopologyReleaseSummary | null = rel?.publishedAt
        ? {
            id: rel.id,
            version: rel.version,
            commitSha: rel.commitSha,
            publishedAt: rel.publishedAt.toISOString(),
            artifactCount: Array.isArray(rel.artifacts) ? rel.artifacts.length : 0,
          }
        : null;

      return synthesizeSystemTopology({
        projectId: projectID,
        projectName: proj?.name ?? "Project",
        hasMonitoringHook: hooks.length > 0,
        repoPaths,
        repoFiles,
        studioAgents: agents.map((a) => ({
          id: a.id,
          slug: a.slug,
          name: a.name,
          description: a.description,
          mcpConnectionIds: a.mcpConnectionIds ?? [],
          subAgentIds: a.subAgentIds ?? [],
        })),
        productionRuns: prodRuns,
        incidents: incidents.map((i) => ({
          ...i,
          createdAt: i.createdAt.toISOString(),
        })),
        mcps,
        latestRelease,
      });
    },
  };
}
