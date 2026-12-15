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

export function createProjectAgentRepoSync(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
}) {
  const { database, forge, forgeOwner, runtimeHub } = dependencies;

  const forgeFileCache = new Map<
    string,
    { headSha: string; paths: string[]; files: Map<string, string> }
  >();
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
  ) {
    if (!userID || !runtimeHub) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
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
    try {
      return await Promise.race([
        readPersonalWorkspaceOverlay(
          database,
          runtimeHub,
          userID,
          projectID,
          shouldInclude,
          expandPaths,
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1_200);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function inspectProjectRepository(
    projectID: string,
    userID?: string,
    options?: { fresh?: boolean; includeOverlay?: boolean },
  ): Promise<RepoInspectionResult> {
    const forgeResult = await loadForgeFiles(projectID, options?.fresh ?? false);
    const extraOverlayTargets = extractManifestOverlayTargets(
      forgeResult.files.get(".kabiro/agents.json"),
    );
    const overlay =
      options?.includeOverlay === false
        ? null
        : await readBoundedOverlay(projectID, userID, extraOverlayTargets);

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
      const branchName = projectAgentSuggestionBranch(agentSlug);
      const existingPr = await forge.getPullRequest(repository, defaultBranch.name, branchName);
      if (existingPr?.state !== "open") return undefined;
      return (await forge.getOptionalFile(repository, filePath, existingPr.headSha)) ?? undefined;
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
    const existingPr = await forge.getPullRequest(repository, defaultBranch.name, baseBranchName);
    let branchName = baseBranchName;
    if (existingPr?.state === "open") {
      branchName = baseBranchName;
    } else if (await forge.getBranch(repository, baseBranchName)) {
      branchName = `${baseBranchName}-${crypto.randomUUID().slice(0, 6)}`;
      await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
    } else {
      await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
    }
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
