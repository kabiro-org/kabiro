import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project } from "#db/schema";
import { type AgentsContract, parseAgentsContract } from "#domain/agents-contract";
import {
  type ContentWriteOutcome,
  discoverRepoTargetFolders,
  isAgentStudioRepoPath,
  projectAgentSuggestionBranch,
  type StudioAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { parseStudioRepoFiles } from "#domain/project-agents-repo";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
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

async function resolveProjectRepoName(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
): Promise<string | null> {
  const [proj] = await database.db
    .select({ repositoryUrl: project.repositoryUrl })
    .from(project)
    .where(eq(project.id, projectID));
  const match = proj?.repositoryUrl
    ? /\/([\w.-]+?)(?:\.git)?$/i.exec(proj.repositoryUrl.trim())
    : null;
  return match?.[1] ?? null;
}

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

function safeParseSystemContract(raw: string | undefined): SystemContract | null {
  if (!raw) return null;
  try {
    return parseSystemContract(raw);
  } catch {
    return null;
  }
}

function collectManifestReferencedPaths(
  manifest: AgentsContract | null,
  allRepoPaths: readonly string[],
): string[] {
  if (!manifest) return [];
  const wanted = new Set<string>();
  for (const agent of manifest.agents) {
    if (agent.instructionsPath) wanted.add(agent.instructionsPath);
    if (agent.evalsPath) wanted.add(agent.evalsPath);
    if (agent.knowledgeDir) {
      const prefix = `${agent.knowledgeDir.replace(/\/+$/, "")}/`;
      for (const p of allRepoPaths) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) wanted.add(p);
      }
    }
  }
  for (const wf of manifest.workflows) wanted.add(wf.path);
  return [...wanted];
}

const OVERLAY_TIMEOUT = Symbol("overlay-timeout");
const DEFAULT_READ_OVERLAY_TIMEOUT_MS = 1_200;
const DEFAULT_WRITE_OVERLAY_TIMEOUT_MS = 5_000;
const MAX_SEQUENTIAL_SUGGESTION_BRANCHES = 20;

type OptionalPullRequestLister = {
  listPullRequests?: (
    repository: { owner: string; name: string },
    options?: { state?: "open" | "closed" | "all"; base?: string },
  ) => Promise<
    readonly {
      number: number;
      url: string;
      state: string;
      merged: boolean;
      baseBranch: string;
      baseSha: string;
      headBranch: string;
      headSha: string;
    }[]
  >;
};

export function createProjectAgentRepoSync(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
  overlayTimeoutMs?: number | undefined;
}) {
  const { database, forge, forgeOwner, runtimeHub, overlayTimeoutMs } = dependencies;

  const forgeFileCache = new Map<
    string,
    { headSha: string; paths: string[]; files: Map<string, string> }
  >();
  const activeSuggestionBranches = new Map<string, string>();
  const FORGE_CACHE_MAX = 32;

  function invalidateRepoCache(projectID: string) {
    forgeFileCache.delete(projectID);
  }

  async function loadForgeFiles(
    projectID: string,
    fresh = false,
  ): Promise<{ paths: string[]; files: Map<string, string> }> {
    const empty = { paths: [] as string[], files: new Map<string, string>() };
    if (!forge || !forgeOwner) return empty;
    const repoName = await resolveProjectRepoName(database, projectID);
    if (!repoName) return empty;
    try {
      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = fresh
        ? await forge.getDefaultBranch(repository)
        : await forge.getDefaultBranchCached(repository);
      const cached = forgeFileCache.get(projectID);
      if (cached && cached.headSha === defaultBranch.headSha) {
        return { paths: cached.paths, files: new Map(cached.files) };
      }
      const entries = await forge.listFiles(repository, defaultBranch.headSha);
      const entryMap = new Map(entries.map((e) => [e.path, e]));
      const candidateEntries = entries
        .filter((entry) => isAgentStudioRepoPath(entry.path) && entry.size <= 150_000)
        .slice(0, 120);
      const files = new Map<string, string>();
      await runBounded(candidateEntries, 8, async (entry) => {
        const content =
          (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "";
        if (content.length > 0) files.set(entry.path, content);
      });

      const manifestRaw = files.get(".kabiro/agents.json");
      if (manifestRaw) {
        try {
          const parsedManifest = parseAgentsContract(manifestRaw);
          const extraPaths = collectManifestReferencedPaths(
            parsedManifest,
            entries.map((e) => e.path),
          )
            .filter((p) => !files.has(p) && (entryMap.get(p)?.size ?? 0) <= 150_000)
            .slice(0, 80);
          await runBounded(extraPaths, 8, async (p) => {
            const content =
              (await forge.getOptionalFile(repository, p, defaultBranch.headSha)) ?? "";
            if (content.length > 0) files.set(p, content);
          });
        } catch {
          /* Malformed manifest falls back gracefully */
        }
      }

      const paths = entries.map((entry) => entry.path);
      if (forgeFileCache.size >= FORGE_CACHE_MAX) {
        const oldest = forgeFileCache.keys().next().value;
        if (oldest !== undefined) forgeFileCache.delete(oldest);
      }
      forgeFileCache.set(projectID, { headSha: defaultBranch.headSha, paths, files });
      return { paths, files: new Map(files) };
    } catch {
      /* Repository may be initializing or unreachable; never block Studio. */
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
    if (requireFresh) {
      const awake = await findAwakeWorkspace(database, runtimeHub, projectID, userID);
      if (!awake) return null;
    }
    const timeoutMs =
      overlayTimeoutMs ??
      (requireFresh ? DEFAULT_WRITE_OVERLAY_TIMEOUT_MS : DEFAULT_READ_OVERLAY_TIMEOUT_MS);
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeoutMs);
    const matchesTarget = (path: string, targets: ReadonlySet<string>) =>
      targets.has(path) || [...targets].some((dir) => dir.endsWith("/") && path.startsWith(dir));
    const shouldInclude = (path: string) =>
      isAgentStudioRepoPath(path) || matchesTarget(path, extraPaths);
    const expandPaths = (loaded: ReadonlyMap<string, string>, liveDirty: readonly string[]) => {
      const updatedManifest = loaded.get(".kabiro/agents.json");
      if (!updatedManifest) return [];
      const nextTargets = extractManifestOverlayTargets(updatedManifest);
      return liveDirty.filter((p) => matchesTarget(p, nextTargets));
    };

    const overlayPromise = readPersonalWorkspaceOverlay(
      database,
      runtimeHub,
      userID,
      projectID,
      shouldInclude,
      expandPaths,
    );
    // Attach rejection sink so late rejections after timeout/abort never go unhandled.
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
        if (requireFresh) {
          throw new CommandError(
            "unavailable",
            "Timed out reading uncommitted files from your active Workspace. Retry once the Workspace is responsive so local edits are not overwritten.",
          );
        }
        return null;
      }
      if (result === null && requireFresh) {
        throw new CommandError(
          "unavailable",
          "Could not read uncommitted files from your active Workspace. Retry once the Workspace is responsive so local edits are not overwritten.",
        );
      }
      return result;
    } finally {
      clearTimeout(timer);
      if (onAbort) abortController.signal.removeEventListener("abort", onAbort);
    }
  }

  async function inspectProjectRepository(
    projectID: string,
    userID?: string,
    options?: { fresh?: boolean; includeOverlay?: boolean; requireFreshOverlay?: boolean },
  ): Promise<RepoInspectionResult> {
    const forgeResult = await loadForgeFiles(projectID, options?.fresh ?? false);
    const extraOverlayTargets = extractManifestOverlayTargets(
      forgeResult.files.get(".kabiro/agents.json"),
    );
    const overlay =
      options?.includeOverlay === false
        ? null
        : await readBoundedOverlay(
            projectID,
            userID,
            extraOverlayTargets,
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
    if (loadedFiles.length === 0) {
      return {
        hasAgentsManifest: false,
        manifestError: null,
        mastraRoots: [],
        installedMastraPackages: [],
        repoTargetFolders,
        systemContract,
        fileMap: fileByPath,
        repoAgents: [],
        repoWorkflows: [],
        repoTools: [],
        repoProcessors: [],
        repoScorers: [],
      };
    }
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
  }

  async function findListedOpenPr(
    repository: { owner: string; name: string },
    baseBranch: string,
    baseBranchName: string,
  ) {
    const maybeList = (forge as unknown as OptionalPullRequestLister | undefined)?.listPullRequests;
    if (typeof maybeList !== "function") return null;
    try {
      const listed = await maybeList(repository, { state: "open", base: baseBranch });
      return (
        listed.find(
          (pr) =>
            pr.state === "open" &&
            pr.baseBranch === baseBranch &&
            (pr.headBranch === baseBranchName || pr.headBranch.startsWith(`${baseBranchName}-`)),
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  async function probeSequentialSuggestionBranches(
    repository: { owner: string; name: string },
    baseBranch: string,
    baseBranchName: string,
    cacheKey: string,
  ) {
    if (!forge) return { openPr: null, nextAvailableBranch: baseBranchName };
    for (let suffix = 2; suffix <= MAX_SEQUENTIAL_SUGGESTION_BRANCHES; suffix += 1) {
      const candidate = `${baseBranchName}-${suffix}`;
      const candidatePr = await forge.getPullRequest(repository, baseBranch, candidate);
      if (candidatePr?.state === "open") {
        activeSuggestionBranches.set(cacheKey, candidate);
        return { openPr: candidatePr, nextAvailableBranch: candidate };
      }
      if (!(await forge.getBranch(repository, candidate))) {
        return { openPr: null, nextAvailableBranch: candidate };
      }
    }
    return {
      openPr: null,
      nextAvailableBranch: `${baseBranchName}-${crypto.randomUUID().slice(0, 6)}`,
    };
  }

  async function findOpenSuggestionPullRequest(
    repository: { owner: string; name: string },
    baseBranch: string,
    baseBranchName: string,
    cacheKey: string,
  ): Promise<{
    openPr: Awaited<ReturnType<NonNullable<typeof forge>["getPullRequest"]>>;
    nextAvailableBranch: string;
  }> {
    if (!forge) return { openPr: null, nextAvailableBranch: baseBranchName };
    const listedMatch = await findListedOpenPr(repository, baseBranch, baseBranchName);
    if (listedMatch) {
      activeSuggestionBranches.set(cacheKey, listedMatch.headBranch);
      return { openPr: listedMatch, nextAvailableBranch: listedMatch.headBranch };
    }
    const cachedBranch = activeSuggestionBranches.get(cacheKey);
    if (
      cachedBranch &&
      (cachedBranch === baseBranchName || cachedBranch.startsWith(`${baseBranchName}-`))
    ) {
      const cachedPr = await forge.getPullRequest(repository, baseBranch, cachedBranch);
      if (cachedPr?.state === "open") {
        return { openPr: cachedPr, nextAvailableBranch: cachedBranch };
      }
      activeSuggestionBranches.delete(cacheKey);
    }
    const basePr = await forge.getPullRequest(repository, baseBranch, baseBranchName);
    if (basePr?.state === "open") {
      activeSuggestionBranches.set(cacheKey, baseBranchName);
      return { openPr: basePr, nextAvailableBranch: baseBranchName };
    }
    if (!(await forge.getBranch(repository, baseBranchName))) {
      return { openPr: null, nextAvailableBranch: baseBranchName };
    }
    return probeSequentialSuggestionBranches(repository, baseBranch, baseBranchName, cacheKey);
  }

  async function readSuggestionFile(
    projectID: string,
    agentSlug: string,
    filePath: string,
  ): Promise<string | undefined> {
    if (!forge || !forgeOwner) return undefined;
    const repoName = await resolveProjectRepoName(database, projectID);
    if (!repoName) return undefined;
    try {
      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = await forge.getDefaultBranchCached(repository);
      const baseBranchName = projectAgentSuggestionBranch(agentSlug);
      const cacheKey = `${projectID}::${slugifyAgentName(agentSlug)}`;
      const { openPr } = await findOpenSuggestionPullRequest(
        repository,
        defaultBranch.name,
        baseBranchName,
        cacheKey,
      );
      if (openPr?.state !== "open") return undefined;
      return (await forge.getOptionalFile(repository, filePath, openPr.headSha)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  function findAgentBySlug(
    repoAgents: readonly StudioAgentSummary[],
    agentSlug: string,
  ): StudioAgentSummary | undefined {
    const normalized = slugifyAgentName(agentSlug);
    return repoAgents.find((a) => a.slug === normalized || slugifyAgentName(a.id) === normalized);
  }

  async function openSuggestionPullRequest(input: {
    projectID: string;
    agentSlug: string;
    commitMessage: string;
    prTitle: string;
    files: readonly ({ path: string; content: string } | { path: string; delete: true })[];
  }): Promise<ContentWriteOutcome> {
    if (!forge || !forgeOwner) {
      throw new CommandError("conflict", "Git repository integration is unavailable.");
    }
    const repoName = await resolveProjectRepoName(database, input.projectID);
    if (!repoName) {
      throw new CommandError("conflict", "Project repository is not initialized yet.");
    }
    const repository = { owner: forgeOwner, name: repoName };
    const defaultBranch = await forge.getDefaultBranch(repository);
    const baseBranchName = projectAgentSuggestionBranch(input.agentSlug);
    const cacheKey = `${input.projectID}::${slugifyAgentName(input.agentSlug)}`;
    const { openPr, nextAvailableBranch } = await findOpenSuggestionPullRequest(
      repository,
      defaultBranch.name,
      baseBranchName,
      cacheKey,
    );
    const branchName = openPr?.state === "open" ? openPr.headBranch : nextAvailableBranch;
    if (openPr?.state !== "open") {
      await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
    }
    activeSuggestionBranches.set(cacheKey, branchName);
    const commit = await forge.upsertFiles({
      repository,
      branch: branchName,
      message: input.commitMessage,
      files: input.files,
    });
    invalidateRepoCache(input.projectID);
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

  async function writeAgentContentFiles(input: {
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
        invalidateRepoCache(input.projectID);
        await notifyInvalidation(database.db, [
          { projectId: input.projectID, scope: "agents" },
          { projectId: input.projectID, scope: "personal-coding", resourceId: ws.workspaceID },
          { projectId: input.projectID, scope: "system" },
        ]);
        return { mode: "workspace", filesWritten: input.files.map((f) => f.path) };
      }
    }
    return openSuggestionPullRequest({
      projectID: input.projectID,
      agentSlug: input.agentSlug,
      commitMessage: input.commitMessage,
      prTitle: input.prTitle,
      files: input.files,
    });
  }

  async function deleteAgentContentFile(input: {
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
        invalidateRepoCache(input.projectID);
        await notifyInvalidation(database.db, [
          { projectId: input.projectID, scope: "agents" },
          { projectId: input.projectID, scope: "personal-coding", resourceId: ws.workspaceID },
          { projectId: input.projectID, scope: "system" },
        ]);
        return { mode: "workspace", filesWritten: [input.filePath] };
      }
    }
    return openSuggestionPullRequest({
      projectID: input.projectID,
      agentSlug: input.agentSlug,
      commitMessage: input.commitMessage,
      prTitle: input.prTitle,
      files: [{ path: input.filePath, delete: true }],
    });
  }

  return {
    inspectProjectRepository,
    findAgentBySlug,
    invalidateRepoCache,
    readSuggestionFile,
    writeAgentContentFiles,
    deleteAgentContentFile,
  };
}
