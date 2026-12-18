import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project } from "#db/schema";
import { parseAgentsContract } from "#domain/agents-contract";
import {
  type ContentWriteOutcome,
  discoverRepoTargetFolders,
  isAgentsManifestPath,
  projectAgentSuggestionBranch,
  type StudioAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { parseStudioRepoFiles } from "#domain/project-agents-repo";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { RuntimeHub } from "../../coding/runtime/api";
import {
  deletePersonalWorkspaceFile,
  readPersonalWorkspaceOverlay,
  writePersonalWorkspaceFiles,
} from "../../coding/workspace/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { findAwakeWorkspace } from "./agent-workspace-exec";

export type RepoInspectionResult = ReturnType<typeof parseStudioRepoFiles> & {
  repoTargetFolders: string[];
  systemContract: SystemContract | null;
  fileMap: ReadonlyMap<string, string>;
};

const OVERLAY_TIMEOUT = Symbol("overlay-timeout");
const DEFAULT_READ_OVERLAY_TIMEOUT_MS = 1_200;
const DEFAULT_WRITE_OVERLAY_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_SUGGESTION_BRANCHES = 128;
const MAX_FORGE_CACHE = 24;

function extractManifestOverlayTargets(manifestRaw: string | undefined): Set<string> {
  const targets = new Set<string>();
  if (!manifestRaw) return targets;
  try {
    const m = parseAgentsContract(manifestRaw);
    for (const a of m.agents) {
      if (a.instructionsPath) targets.add(a.instructionsPath);
      if (a.evalsPath) targets.add(a.evalsPath);
      if (a.knowledgeDir) targets.add(`${a.knowledgeDir.replace(/\/+$/, "")}/`);
    }
    for (const w of m.workflows) targets.add(w.path);
  } catch {
    /* ignore malformed manifest */
  }
  return targets;
}

function collectManifestPaths(manifestRaw: string, allPaths: readonly string[]): string[] {
  const parsedManifest = parseAgentsContract(manifestRaw);
  const wanted = new Set<string>();
  for (const agent of parsedManifest.agents) {
    if (agent.instructionsPath) wanted.add(agent.instructionsPath);
    if (agent.evalsPath) wanted.add(agent.evalsPath);
    if (agent.knowledgeDir) {
      const prefix = `${agent.knowledgeDir.replace(/\/+$/, "")}/`;
      for (const p of allPaths)
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) wanted.add(p);
    }
  }
  for (const wf of parsedManifest.workflows) wanted.add(wf.path);
  return [...wanted];
}

const safeParseSystemContract = (raw: string | undefined): SystemContract | null => {
  if (!raw) return null;
  try {
    return parseSystemContract(raw);
  } catch {
    return null;
  }
};

export function createProjectAgentRepoSync(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "request"> | undefined;
  overlayTimeoutMs?: number | undefined;
}) {
  const { database, forge, forgeOwner, runtimeHub, overlayTimeoutMs } = dependencies;
  const activeSuggestionBranches = new Map<string, string>();
  const forgeCache = new Map<string, { paths: string[]; files: Map<string, string> }>();

  const setBounded = <V>(map: Map<string, V>, max: number, key: string, value: V) => {
    map.delete(key);
    if (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  };

  async function resolveProjectRepo(projectID: string) {
    if (!forge || !forgeOwner) return null;
    const [proj] = await database.db
      .select({ repositoryUrl: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID));
    if (!proj?.repositoryUrl) return null;
    try {
      const parsed = forgeRepositoryFromURL(proj.repositoryUrl);
      return { owner: forgeOwner, name: parsed.name };
    } catch {
      return null;
    }
  }

  async function loadForgeFiles(
    projectID: string,
    fresh = false,
  ): Promise<{ paths: string[]; files: Map<string, string> }> {
    const empty = { paths: [] as string[], files: new Map<string, string>() };
    const repository = await resolveProjectRepo(projectID);
    if (!forge || !repository) return empty;
    try {
      const defaultBranch = fresh
        ? await forge.getDefaultBranch(repository)
        : await forge.getDefaultBranchCached(repository);
      const cacheKey = `${projectID}\0${defaultBranch.headSha}`;
      const cached = forgeCache.get(cacheKey);
      if (cached) {
        setBounded(forgeCache, MAX_FORGE_CACHE, cacheKey, cached);
        return { paths: cached.paths.slice(), files: new Map(cached.files) };
      }
      const entries = await forge.listFiles(repository, defaultBranch.headSha);
      const entryMap = new Map(entries.map((e) => [e.path, e]));
      const files = new Map<string, string>();
      const fetchIntoMap = (paths: readonly string[]) =>
        runBounded(paths, 8, async (p) => {
          const content = (await forge.getOptionalFile(repository, p, defaultBranch.headSha)) ?? "";
          if (content.length > 0) files.set(p, content);
        });
      await fetchIntoMap(
        entries
          .filter((entry) => isAgentsManifestPath(entry.path) && entry.size <= 150_000)
          .slice(0, 120)
          .map((e) => e.path),
      );

      const manifestRaw = files.get(".kabiro/agents.json");
      if (manifestRaw) {
        try {
          await fetchIntoMap(
            collectManifestPaths(
              manifestRaw,
              entries.map((e) => e.path),
            )
              .filter((p) => !files.has(p) && (entryMap.get(p)?.size ?? 0) <= 150_000)
              .slice(0, 80),
          );
        } catch {
          /* Malformed manifest falls back gracefully */
        }
      }

      const paths = entries.map((entry) => entry.path);
      setBounded(forgeCache, MAX_FORGE_CACHE, cacheKey, { paths, files: new Map(files) });
      return { paths: paths.slice(), files };
    } catch {
      return empty;
    }
  }

  async function readBoundedOverlay(
    projectID: string,
    userID: string | undefined,
    extraPaths: ReadonlySet<string>,
    requireFresh = false,
  ) {
    if (!userID || !runtimeHub) return null;
    if (requireFresh && !(await findAwakeWorkspace(database, runtimeHub, projectID, userID)))
      return null;
    const timeoutMs =
      overlayTimeoutMs ??
      (requireFresh ? DEFAULT_WRITE_OVERLAY_TIMEOUT_MS : DEFAULT_READ_OVERLAY_TIMEOUT_MS);
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeoutMs);
    const matchesTarget = (path: string, targets: ReadonlySet<string>) =>
      targets.has(path) || [...targets].some((dir) => dir.endsWith("/") && path.startsWith(dir));
    const overlayPromise = readPersonalWorkspaceOverlay(
      database,
      runtimeHub,
      userID,
      projectID,
      (path) => isAgentsManifestPath(path) || matchesTarget(path, extraPaths),
      (loaded, liveDirty) => {
        const updatedManifest = loaded.get(".kabiro/agents.json");
        if (!updatedManifest) return [];
        const nextTargets = extractManifestOverlayTargets(updatedManifest);
        return liveDirty.filter((p) => matchesTarget(p, nextTargets));
      },
    );
    void overlayPromise.catch(() => null);

    let onAbort: (() => void) | undefined;
    try {
      const result = await Promise.race([
        overlayPromise,
        new Promise<typeof OVERLAY_TIMEOUT>((resolve) => {
          onAbort = () => resolve(OVERLAY_TIMEOUT);
          abortController.signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (result === OVERLAY_TIMEOUT) {
        if (requireFresh)
          throw new CommandError(
            "unavailable",
            "Timed out reading uncommitted files from your active Workspace. Retry once the Workspace is responsive so local edits are not overwritten.",
          );
        return null;
      }
      if (result === null && requireFresh)
        throw new CommandError(
          "unavailable",
          "Could not read uncommitted files from your active Workspace. Retry once the Workspace is responsive so local edits are not overwritten.",
        );
      return result;
    } finally {
      clearTimeout(timer);
      if (onAbort) abortController.signal.removeEventListener("abort", onAbort);
    }
  }

  async function findOpenSuggestionPullRequest(
    repository: { owner: string; name: string },
    baseBranch: string,
    baseBranchName: string,
    cacheKey: string,
  ) {
    if (!forge) return { openPr: null, nextAvailableBranch: baseBranchName };
    const cachedBranch = activeSuggestionBranches.get(cacheKey);
    if (
      cachedBranch &&
      (cachedBranch === baseBranchName || cachedBranch.startsWith(`${baseBranchName}-`))
    ) {
      const cachedPr = await forge.getPullRequest(repository, baseBranch, cachedBranch);
      if (cachedPr?.state === "open")
        return { openPr: cachedPr, nextAvailableBranch: cachedBranch };
      activeSuggestionBranches.delete(cacheKey);
    }
    const basePr = await forge.getPullRequest(repository, baseBranch, baseBranchName);
    if (basePr?.state === "open") {
      setBounded(
        activeSuggestionBranches,
        MAX_ACTIVE_SUGGESTION_BRANCHES,
        cacheKey,
        baseBranchName,
      );
      return { openPr: basePr, nextAvailableBranch: baseBranchName };
    }
    if (!(await forge.getBranch(repository, baseBranchName)))
      return { openPr: null, nextAvailableBranch: baseBranchName };
    return {
      openPr: null,
      nextAvailableBranch: `${baseBranchName}-${crypto.randomUUID().slice(0, 6)}`,
    };
  }

  async function openSuggestionPullRequest(input: {
    projectID: string;
    agentSlug: string;
    commitMessage: string;
    prTitle: string;
    files: readonly ({ path: string; content: string } | { path: string; delete: true })[];
  }): Promise<ContentWriteOutcome> {
    if (!forge || !forgeOwner)
      throw new CommandError("conflict", "Git repository integration is unavailable.");
    const repository = await resolveProjectRepo(input.projectID);
    if (!repository)
      throw new CommandError("conflict", "Project repository is not initialized yet.");
    const defaultBranch = await forge.getDefaultBranch(repository);
    const cacheKey = `${input.projectID}::${slugifyAgentName(input.agentSlug)}`;
    const { openPr, nextAvailableBranch } = await findOpenSuggestionPullRequest(
      repository,
      defaultBranch.name,
      projectAgentSuggestionBranch(input.agentSlug),
      cacheKey,
    );
    const branchName = openPr?.state === "open" ? openPr.headBranch : nextAvailableBranch;
    if (openPr?.state !== "open")
      await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
    setBounded(activeSuggestionBranches, MAX_ACTIVE_SUGGESTION_BRANCHES, cacheKey, branchName);
    const commit = await forge.upsertFiles({
      repository,
      branch: branchName,
      message: input.commitMessage,
      files: input.files,
    });
    const pr = await forge.ensurePullRequest({
      repository,
      baseBranch: defaultBranch.name,
      headBranch: branchName,
      expectedHeadSha: commit.commitSha,
      title: input.prTitle,
      body: [
        `Proposed from Kabiro Agents Studio for **${input.agentSlug}**.`,
        "",
        "Files:",
        ...input.files.map((f) => `- \`${f.path}\`${"delete" in f ? " (deleted)" : ""}`),
      ].join("\n"),
    });
    await notifyInvalidation(database.db, [
      { projectId: input.projectID, scope: "agents" },
      { projectId: input.projectID, scope: "system" },
    ]);
    return {
      mode: "pull-request",
      filesWritten: input.files.map((f) => f.path),
      branch: branchName,
      prUrl: pr.url,
    };
  }

  const notifyWorkspaceWrite = (projectID: string, workspaceID: string) =>
    notifyInvalidation(database.db, [
      { projectId: projectID, scope: "agents" },
      { projectId: projectID, scope: "personal-coding", resourceId: workspaceID },
      { projectId: projectID, scope: "system" },
    ]);

  return {
    async inspectProjectRepository(
      projectID: string,
      userID?: string,
      options?: { fresh?: boolean; includeOverlay?: boolean; requireFreshOverlay?: boolean },
    ): Promise<RepoInspectionResult> {
      const forgeResult = await loadForgeFiles(projectID, options?.fresh ?? false);
      const overlay =
        options?.includeOverlay === false
          ? null
          : await readBoundedOverlay(
              projectID,
              userID,
              extractManifestOverlayTargets(forgeResult.files.get(".kabiro/agents.json")),
              options?.requireFreshOverlay ?? false,
            );
      const dirtyPaths = overlay?.dirtyPaths ?? [];
      const mainAgentSlugs =
        dirtyPaths.length > 0 && forgeResult.files.size > 0
          ? new Set(
              parseStudioRepoFiles(
                [...forgeResult.files.entries()].map(([path, content]) => ({ path, content })),
              ).repoAgents.map((a) => a.slug),
            )
          : null;
      const fileByPath = forgeResult.files;
      for (const del of overlay?.deletedPaths ?? []) fileByPath.delete(del);
      for (const f of overlay?.files ?? []) fileByPath.set(f.path, f.content);
      const deletedSet = new Set(overlay?.deletedPaths ?? []);
      const repoPaths = overlay
        ? [...new Set([...forgeResult.paths.filter((p) => !deletedSet.has(p)), ...dirtyPaths])]
        : forgeResult.paths;
      const systemContract = safeParseSystemContract(fileByPath.get(".kabiro/system.json"));
      const repoTargetFolders = discoverRepoTargetFolders(repoPaths);
      const loadedFiles = [...fileByPath.entries()].map(([path, content]) => ({ path, content }));
      if (loadedFiles.length === 0)
        return {
          hasAgentsManifest: false,
          manifestError: null,
          repoTargetFolders,
          systemContract,
          fileMap: fileByPath,
          repoAgents: [],
          repoWorkflows: [],
        };
      const parsed = parseStudioRepoFiles(loadedFiles, dirtyPaths);
      return {
        ...parsed,
        repoAgents: parsed.repoAgents.map((agent) => ({
          ...agent,
          existsOnMain: mainAgentSlugs ? mainAgentSlugs.has(agent.slug) : true,
        })),
        repoTargetFolders,
        systemContract,
        fileMap: fileByPath,
      };
    },

    findAgentBySlug(repoAgents: readonly StudioAgentSummary[], agentSlug: string) {
      const normalized = slugifyAgentName(agentSlug);
      return repoAgents.find((a) => a.slug === normalized || slugifyAgentName(a.id) === normalized);
    },

    async readSuggestionFile(projectID: string, agentSlug: string, filePath: string) {
      const repository = await resolveProjectRepo(projectID);
      if (!forge || !repository) return undefined;
      try {
        const defaultBranch = await forge.getDefaultBranchCached(repository);
        const { openPr } = await findOpenSuggestionPullRequest(
          repository,
          defaultBranch.name,
          projectAgentSuggestionBranch(agentSlug),
          `${projectID}::${slugifyAgentName(agentSlug)}`,
        );
        if (openPr?.state !== "open") return undefined;
        return (await forge.getOptionalFile(repository, filePath, openPr.headSha)) ?? undefined;
      } catch {
        return undefined;
      }
    },

    async writeAgentContentFiles(input: {
      userID: string;
      projectID: string;
      agentSlug: string;
      canDevelop: boolean;
      files: ReadonlyArray<{ path: string; content: string }>;
      commitMessage: string;
      prTitle: string;
    }): Promise<ContentWriteOutcome> {
      if (input.canDevelop && runtimeHub) {
        const ws = await writePersonalWorkspaceFiles(
          database,
          runtimeHub,
          input.userID,
          input.projectID,
          input.files,
        );
        if (ws.written) {
          await notifyWorkspaceWrite(input.projectID, ws.workspaceID);
          return { mode: "workspace", filesWritten: input.files.map((f) => f.path) };
        }
      }
      return openSuggestionPullRequest(input);
    },

    async deleteAgentContentFile(input: {
      userID: string;
      projectID: string;
      agentSlug: string;
      canDevelop: boolean;
      filePath: string;
      commitMessage: string;
      prTitle: string;
    }): Promise<ContentWriteOutcome> {
      if (input.canDevelop && runtimeHub) {
        const ws = await deletePersonalWorkspaceFile(
          database,
          runtimeHub,
          input.userID,
          input.projectID,
          input.filePath,
        );
        if (ws.deleted) {
          await notifyWorkspaceWrite(input.projectID, ws.workspaceID);
          return { mode: "workspace", filesWritten: [input.filePath] };
        }
      }
      return openSuggestionPullRequest({
        ...input,
        files: [{ path: input.filePath, delete: true }],
      });
    },
  };
}
