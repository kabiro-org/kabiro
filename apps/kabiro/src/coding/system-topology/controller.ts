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
  type SystemTopologyReleaseSummary,
  type SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import type { createForgejoClient } from "#forge/forge";
import type { createMCPConnections } from "../../integrations/mcp/api";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeHub } from "../runtime/api";
import { readPersonalWorkspaceOverlay } from "../workspace/api";

const REPO_SCAN_CONCURRENCY = 8;

const repositoryNameFromURL = (rawUrl: string): string | null =>
  /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim())?.[1] ?? null;

const isTopologyCandidatePath = (path: string, actorTemplatePath: string): boolean =>
  path === ".kabiro/system.json" || path === ".kabiro/release.json" || path === actorTemplatePath;

type RepoScanResult = {
  repoPaths: string[];
  repoFiles: Array<{ path: string; content: string }>;
};

const EMPTY_SCAN: RepoScanResult = { repoPaths: [], repoFiles: [] };

function summarizeEnvironments(
  environments: typeof project.$inferSelect.environments | null | undefined,
): SystemRuntimeSummary["environments"] {
  return (["development", "main-preview"] as const).map((name) => {
    const entry = environments?.[name];
    const vars = (entry?.manifest as { variables?: unknown[] } | null)?.variables;
    const variableCount = Array.isArray(vars) ? vars.length : 0;
    return {
      name,
      variableCount,
      configured: Boolean(entry && (entry.version > 0 || variableCount > 0 || entry.secretKey)),
    };
  });
}

function mapStagingState(state: string | undefined): SystemRuntimeSummary["stagingState"] {
  if (!state) return "none";
  if (state === "ready" || state === "starting" || state === "paused" || state === "failed")
    return state;
  return "stopped";
}

function buildRuntimeSnapshot(input: {
  latestStaging: { id: string; state: string; revision: string } | undefined;
  activeWorkspaceIds: readonly string[];
  repoFiles: ReadonlyArray<{ path: string; content: string }>;
  actorTemplatePath: string;
  environments: typeof project.$inferSelect.environments | null | undefined;
  runtimeHub: Pick<RuntimeHub, "connected" | "appChannels"> | undefined;
}): SystemRuntimeSummary {
  const { latestStaging, runtimeHub } = input;
  const stagingConnected =
    latestStaging?.state === "ready" && Boolean(runtimeHub?.connected(latestStaging.id));
  const stagingChannels = new Set(
    latestStaging && stagingConnected && runtimeHub ? runtimeHub.appChannels(latestStaging.id) : [],
  );
  const fileMap = new Map(input.repoFiles.map((f) => [f.path, f.content]));
  const contract = parseSystemJsonSafe(fileMap.get(".kabiro/system.json"));
  return {
    stagingState: mapStagingState(latestStaging?.state),
    stagingRevision: latestStaging?.revision ?? null,
    activeWorkspaces: new Set(input.activeWorkspaceIds).size,
    apps: declaredAppsFromContract(contract, stagingChannels),
    containers: parseActorTemplateContainers(fileMap.get(input.actorTemplatePath)),
    environments: summarizeEnvironments(input.environments),
  };
}

export function createSystemTopologyController(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
  runtimeHub?:
    | Pick<RuntimeHub, "connected" | "parentOperation" | "request" | "appChannels">
    | undefined;
}) {
  const { database, forge, forgeOwner, mcpConnections, runtimeHub } = dependencies;

  async function requireSystemAuthority(userID: string, projectID: string) {
    const access = await projectAccessIn(database.db, userID, projectID);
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

  async function readProjectRepository(
    repositoryUrl: string | undefined,
    actorTemplatePath: string,
  ): Promise<RepoScanResult> {
    const repoName = repositoryUrl ? repositoryNameFromURL(repositoryUrl) : null;
    if (!forge || !forgeOwner || !repoName) return EMPTY_SCAN;
    try {
      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = await forge.getDefaultBranchCached(repository);
      const entries = await forge.listFiles(repository, defaultBranch.headSha);
      const candidates = entries
        .filter((entry) => isTopologyCandidatePath(entry.path, actorTemplatePath))
        .slice(0, 12);
      const loaded = new Array<{ path: string; content: string } | undefined>(candidates.length);
      await runBounded(candidates, REPO_SCAN_CONCURRENCY, async (entry, index) => {
        const content =
          (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "";
        if (content.length > 0) loaded[index] = { path: entry.path, content };
      });
      return {
        repoPaths: entries.map((e) => e.path),
        repoFiles: loaded.filter(
          (file): file is { path: string; content: string } => file !== undefined,
        ),
      };
    } catch {
      /* Repository may still be initializing; never block the System view. */
      return EMPTY_SCAN;
    }
  }

  async function readBoundedPersonalOverlay(
    access: { develop: boolean },
    userID: string,
    projectID: string,
    actorTemplatePath: string,
    includeRepo: boolean,
  ) {
    if (!includeRepo || !access.develop || !runtimeHub) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readPersonalWorkspaceOverlay(database, runtimeHub, userID, projectID, (p) =>
          isTopologyCandidatePath(p, actorTemplatePath),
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

  async function resolveStagingAttempt(
    projectID: string,
    attachedAttemptId: string | null | undefined,
  ) {
    if (attachedAttemptId) {
      const [attached] = await database.db
        .select({
          id: runtimeAttempt.id,
          state: runtimeAttempt.state,
          revision: runtimeAttempt.revision,
        })
        .from(runtimeAttempt)
        .where(
          and(eq(runtimeAttempt.id, attachedAttemptId), eq(runtimeAttempt.projectId, projectID)),
        )
        .limit(1);
      if (attached) return attached;
    }
    const [latest] = await database.db
      .select({
        id: runtimeAttempt.id,
        state: runtimeAttempt.state,
        revision: runtimeAttempt.revision,
      })
      .from(runtimeAttempt)
      .where(
        and(eq(runtimeAttempt.projectId, projectID), eq(runtimeAttempt.isolatedKind, "staging")),
      )
      .orderBy(desc(runtimeAttempt.updatedAt))
      .limit(1);
    return latest;
  }

  return {
    async snapshot(
      userID: string,
      projectID: string,
      options?: { includeRepo?: boolean | undefined },
    ): Promise<SystemTopologySnapshot> {
      const access = await requireSystemAuthority(userID, projectID);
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

      const [
        scan,
        hooks,
        hydratedIncidents,
        releases,
        mcps,
        overlay,
        latestStaging,
        activeWorkspaceRows,
      ] = await Promise.all([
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
            context: sql<string>`coalesce(${monitoringIncident.context}, '')`,
            ticketId: monitoringIncident.ticketId,
            createdAt: monitoringIncident.lastSeenAt,
          })
          .from(monitoringIncident)
          .where(eq(monitoringIncident.projectId, projectID))
          .orderBy(desc(monitoringIncident.lastSeenAt))
          .limit(60)
          .then((rows) => rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }))),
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
        readBoundedPersonalOverlay(access, userID, projectID, actorTemplatePath, includeRepo),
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

      const { repoPaths, repoFiles, workspaceOverlayPaths } = mergePersonalWorkspaceOverlay(
        scan,
        overlay,
      );

      const runtimeSummary = buildRuntimeSnapshot({
        latestStaging,
        activeWorkspaceIds: activeWorkspaceRows.map((r) => r.id),
        repoFiles,
        actorTemplatePath,
        environments: projRow?.environments,
        runtimeHub,
      });

      const releaseSummaries: SystemTopologyReleaseSummary[] = releases
        .filter((r): r is typeof r & { publishedAt: Date } => Boolean(r.publishedAt))
        .map((r) => ({
          id: r.id,
          version: r.version,
          commitSha: r.commitSha,
          publishedAt: r.publishedAt.toISOString(),
          artifactCount: Array.isArray(r.artifacts) ? r.artifacts.length : 0,
        }));

      const rawOtelTopo = (projRow?.otelTopology ?? {}) as {
        services?: Parameters<typeof synthesizeSystemTopology>[0]["observedServices"];
        edges?: Parameters<typeof synthesizeSystemTopology>[0]["observedEdges"];
      };

      return synthesizeSystemTopology({
        projectId: projectID,
        projectName: projRow?.name ?? "Project",
        actorTemplatePath,
        runtime: runtimeSummary,
        hasMonitoringHook: hooks.length > 0,
        repoPaths,
        repoFiles,
        workspaceOverlayPaths,
        releases: releaseSummaries,
        observedServices: Array.isArray(rawOtelTopo.services) ? rawOtelTopo.services : [],
        observedEdges: Array.isArray(rawOtelTopo.edges) ? rawOtelTopo.edges : [],
        incidents: hydratedIncidents,
        mcps,
        latestRelease: releaseSummaries[0] ?? null,
      });
    },
  };
}
