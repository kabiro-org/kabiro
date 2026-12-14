import { and, desc, eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  monitoringHook,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentRun,
  projectRelease,
} from "#db/schema";
import { isMastraCandidatePath } from "#domain/project-agents";
import { synthesizeSystemTopology } from "#domain/system-topology";
import type {
  SystemTopologyReleaseSummary,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import type { createForgejoClient } from "#forge/forge";
import type { createMCPConnections } from "../../integrations/mcp/api";
import { projectAccessIn } from "../../platform/access/authority";
import { readTextBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeHub } from "../runtime/api";
import { readPersonalWorkspaceOverlay } from "../workspace/api";

const REPO_SCAN_CONCURRENCY = 8;
const REPO_SCAN_CACHE_MAX = 64;
const INCIDENT_HYDRATION_CONCURRENCY = 8;

const repositoryNameFromURL = (rawUrl: string): string | null =>
  /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim())?.[1] ?? null;

const isTopologyCandidatePath = (path: string): boolean =>
  isMastraCandidatePath(path) ||
  path === ".kabiro/actor-template.json" ||
  path === ".kabiro/system.json";

type RepoScanResult = {
  repoPaths: string[];
  repoFiles: Array<{ path: string; content: string }>;
};

export function createSystemTopologyController(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
}) {
  const { database, forge, forgeOwner, mcpConnections, runtimeHub } = dependencies;
  const repoScanCache = new Map<string, RepoScanResult>();

  async function requireSystemAuthority(userID: string, projectID: string) {
    const access = await projectAccessIn(database.db, userID, projectID, false);
    if (!access.develop && !access.manage) {
      throw new CommandError(
        "forbidden",
        "Developer or Project Manager permission is required to view System topology.",
      );
    }
    return access;
  }

  async function loadOptionalMcpConnections(userID: string, projectID: string) {
    if (!mcpConnections) return [];
    try {
      const view = await mcpConnections.library.view(userID, projectID);
      return view.entries.flatMap((entry) => {
        if (!entry.connection) return [];
        const { content } = entry.current;
        return [
          {
            id: entry.id,
            name: content.name,
            description: content.description,
            connected: entry.connection.state === "ready",
          },
        ];
      });
    } catch {
      /* Ignore optional MCP read errors so System Studio stays resilient. */
      return [];
    }
  }

  async function scanProjectRepository(repositoryUrl: string | undefined): Promise<RepoScanResult> {
    const repoName = repositoryUrl ? repositoryNameFromURL(repositoryUrl) : null;
    if (!forge || !forgeOwner || !repoName) return { repoPaths: [], repoFiles: [] };
    try {
      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = await forge.getDefaultBranchCached(repository);
      const cacheKey = defaultBranch.headSha
        ? `${forgeOwner}/${repoName}:${defaultBranch.headSha}`
        : null;
      if (cacheKey) {
        const cached = repoScanCache.get(cacheKey);
        if (cached) {
          repoScanCache.delete(cacheKey);
          repoScanCache.set(cacheKey, cached);
          return cached;
        }
      }
      const entries = await forge.listFiles(repository, defaultBranch.headSha);
      const candidates = entries
        .filter((entry) => isTopologyCandidatePath(entry.path) && entry.size <= 128_000)
        .slice(0, 75);
      const loaded = new Array<{ path: string; content: string } | undefined>(candidates.length);
      await runBounded(candidates, REPO_SCAN_CONCURRENCY, async (entry, index) => {
        const content =
          (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "";
        if (content.length > 0) loaded[index] = { path: entry.path, content };
      });
      const result: RepoScanResult = {
        repoPaths: entries.map((e) => e.path),
        repoFiles: loaded.filter(
          (file): file is { path: string; content: string } => file !== undefined,
        ),
      };
      if (cacheKey) {
        repoScanCache.delete(cacheKey);
        if (repoScanCache.size >= REPO_SCAN_CACHE_MAX) {
          const oldest = repoScanCache.keys().next().value;
          if (oldest !== undefined) repoScanCache.delete(oldest);
        }
        repoScanCache.set(cacheKey, result);
      }
      return result;
    } catch {
      /* Repository may still be initializing; never block the System view. */
      return { repoPaths: [], repoFiles: [] };
    }
  }

  async function readBoundedPersonalOverlay(
    access: { develop: boolean },
    userID: string,
    projectID: string,
    includeRepo: boolean,
  ) {
    if (!includeRepo || !access.develop || !runtimeHub) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readPersonalWorkspaceOverlay(
          database,
          runtimeHub,
          userID,
          projectID,
          isTopologyCandidatePath,
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1_200);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function mergePersonalWorkspaceOverlay(
    scan: RepoScanResult,
    overlay: Awaited<ReturnType<typeof readPersonalWorkspaceOverlay>>,
  ) {
    if (!overlay) return { ...scan, workspaceOverlayPaths: [] as string[] };
    const pathSet = new Set([...scan.repoPaths, ...overlay.dirtyPaths]);
    const fileByPath = new Map(scan.repoFiles.map((f) => [f.path, f.content]));
    const workspaceOverlayPaths = overlay.files.map((f) => {
      fileByPath.set(f.path, f.content);
      return f.path;
    });
    return {
      repoPaths: [...pathSet],
      repoFiles: [...fileByPath.entries()].map(([path, content]) => ({ path, content })),
      workspaceOverlayPaths,
    };
  }

  return {
    async snapshot(
      userID: string,
      projectID: string,
      options?: { includeRepo?: boolean | undefined },
    ): Promise<SystemTopologySnapshot> {
      const access = await requireSystemAuthority(userID, projectID);
      const includeRepo = options?.includeRepo ?? true;

      const [{ proj, scan }, hooks, agents, prodRuns, hydratedIncidents, releases, mcps, overlay] =
        await Promise.all([
          database.db
            .select({
              id: project.id,
              name: project.name,
              repositoryUrl: project.repositoryUrl,
              otelTopology: project.otelTopology,
            })
            .from(project)
            .where(eq(project.id, projectID))
            .limit(1)
            .then(async ([foundProject]) => ({
              proj: foundProject,
              scan: includeRepo
                ? await scanProjectRepository(foundProject?.repositoryUrl)
                : { repoPaths: [], repoFiles: [] },
            })),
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
              and(
                eq(projectAgentRun.projectId, projectID),
                eq(projectAgentRun.source, "production"),
              ),
            )
            .orderBy(desc(projectAgentRun.createdAt))
            .limit(200),
          database.db
            .select({
              id: monitoringIncident.id,
              title: monitoringIncident.title,
              status: monitoringIncident.state,
              context: sql<string>`coalesce(${monitoringIncident.meta}->>'context', '')`,
              ticketId: monitoringIncident.ticketId,
              createdAt: monitoringIncident.lastSeenAt,
            })
            .from(monitoringIncident)
            .where(eq(monitoringIncident.projectId, projectID))
            .orderBy(desc(monitoringIncident.lastSeenAt))
            .limit(60)
            .then(async (rows) => {
              const hydrated: Array<{
                id: string;
                title: string;
                status: (typeof rows)[number]["status"];
                context: string;
                ticketId: string | null;
                createdAt: string;
              }> = new Array(rows.length);
              await runBounded(rows, INCIDENT_HYDRATION_CONCURRENCY, async (row, index) => {
                hydrated[index] = {
                  ...row,
                  context: await readTextBlob(row.context),
                  createdAt: row.createdAt.toISOString(),
                };
              });
              return hydrated;
            }),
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
            .limit(12),
          loadOptionalMcpConnections(userID, projectID),
          readBoundedPersonalOverlay(access, userID, projectID, includeRepo),
        ]);

      const { repoPaths, repoFiles, workspaceOverlayPaths } = mergePersonalWorkspaceOverlay(
        scan,
        overlay,
      );

      const releaseSummaries: SystemTopologyReleaseSummary[] = releases
        .filter((r): r is typeof r & { publishedAt: Date } => Boolean(r.publishedAt))
        .map((r) => ({
          id: r.id,
          version: r.version,
          commitSha: r.commitSha,
          publishedAt: r.publishedAt.toISOString(),
          artifactCount: Array.isArray(r.artifacts) ? r.artifacts.length : 0,
        }));

      const rawOtelTopo = (proj?.otelTopology ?? {}) as {
        services?: Parameters<typeof synthesizeSystemTopology>[0]["observedServices"];
        edges?: Parameters<typeof synthesizeSystemTopology>[0]["observedEdges"];
      };

      return synthesizeSystemTopology({
        projectId: projectID,
        projectName: proj?.name ?? "Project",
        hasMonitoringHook: hooks.length > 0,
        repoPaths,
        repoFiles,
        workspaceOverlayPaths,
        releases: releaseSummaries,
        observedServices: Array.isArray(rawOtelTopo.services) ? rawOtelTopo.services : [],
        observedEdges: Array.isArray(rawOtelTopo.edges) ? rawOtelTopo.edges : [],
        studioAgents: agents.map((a) => ({ ...a, subAgentIds: a.subAgentIds ?? [] })),
        productionRuns: prodRuns,
        incidents: hydratedIncidents,
        mcps,
        latestRelease: releaseSummaries[0] ?? null,
      });
    },
  };
}
