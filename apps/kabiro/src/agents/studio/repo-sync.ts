import { asc, eq } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project, projectAgent, projectAgentEval } from "#db/schema";
import {
  discoverRepoTargetFolders,
  isMastraCandidatePath,
  isMastraPackageManifestPath,
  normalizeProjectAgentCapabilities,
  type ProjectAgentView,
  projectAgentPublishBranch,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { generateMastraAgentFiles, validateMastraRoot } from "#domain/project-agents-files";
import { parseMastraRepoFiles } from "#domain/project-agents-repo";
import type { createForgejoClient } from "#forge/forge";
import type { RuntimeHub } from "../../coding/runtime/api";
import { readPersonalWorkspaceOverlay } from "../../coding/workspace/api";
import { CommandError } from "../../shared/command-error";
import {
  appendAgentRevision,
  findRepoAgentMatch,
  hydrateAgentRow,
  requireProjectAgent,
  storeAgentKnowledgeDocs,
  storeAgentRevisions,
  storeAgentSkills,
  stripModelProvider,
  uniqueAgentSlug,
} from "./controller-views";

export type RepoInspectionResult = ReturnType<typeof parseMastraRepoFiles> & {
  repoTargetFolders: string[];
};

const isMastraPath = (path: string) =>
  isMastraCandidatePath(path) || isMastraPackageManifestPath(path);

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

function mapRepoAssets(target: RepoAgentSummary, now: Date) {
  return {
    skills: target.skills.map((s) => ({ ...s, id: crypto.randomUUID() })),
    knowledgeDocs: target.knowledgeDocs.map((d) => ({
      ...d,
      id: crypto.randomUUID(),
      addedAt: now.toISOString(),
    })),
    capabilities: normalizeProjectAgentCapabilities(target.capabilities),
  };
}

export function createProjectAgentRepoSync(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
  toAgentView: (row: typeof projectAgent.$inferSelect) => ProjectAgentView;
  listAvailableModels: (
    projectID: string,
    userID: string,
  ) => Promise<{ defaultModelId: string | null; availableModels: string[] }>;
}) {
  const { database, forge, forgeOwner, runtimeHub, toAgentView, listAvailableModels } =
    dependencies;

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
      const loaded = await Promise.all(
        entries
          .filter((entry) => isMastraPath(entry.path) && entry.size <= 128_000)
          .slice(0, 115)
          .map(async (entry) => ({
            path: entry.path,
            content:
              (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "",
          })),
      );
      const files = new Map<string, string>();
      for (const f of loaded) {
        if (f.content.length > 0) {
          files.set(f.path, f.content);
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

  async function readBoundedOverlay(projectID: string, userID: string | undefined) {
    if (!userID || !runtimeHub) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readPersonalWorkspaceOverlay(database, runtimeHub, userID, projectID, isMastraPath),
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
    options?: { fresh?: boolean },
  ): Promise<RepoInspectionResult> {
    const [forgeResult, overlay] = await Promise.all([
      loadForgeFiles(projectID, options?.fresh ?? false),
      readBoundedOverlay(projectID, userID),
    ]);
    const fileByPath = forgeResult.files;
    let repoPaths = forgeResult.paths;

    if (overlay) {
      repoPaths = [...new Set([...repoPaths, ...overlay.dirtyPaths])];
      for (const f of overlay.files) fileByPath.set(f.path, f.content);
    }

    const repoTargetFolders = discoverRepoTargetFolders(repoPaths);
    const loadedFiles = [...fileByPath.entries()].map(([path, content]) => ({ path, content }));
    if (loadedFiles.length === 0) {
      return {
        mastraRoots: [],
        installedMastraPackages: [],
        repoTargetFolders,
        repoAgents: [],
        repoWorkflows: [],
        repoTools: [],
        repoProcessors: [],
        repoScorers: [],
      };
    }
    return { ...parseMastraRepoFiles(loadedFiles), repoTargetFolders };
  }

  async function importRepoAgent(
    userID: string,
    projectID: string,
    repoAgentId: string,
  ): Promise<ProjectAgentView> {
    const repoInfo = await inspectProjectRepository(projectID, userID);
    const target = repoInfo.repoAgents.find(
      (candidate) => candidate.id === repoAgentId || candidate.name === repoAgentId,
    );
    if (!target) throw new CommandError("not-found", "Repository agent not found.");

    const existingRows = await database.db
      .select()
      .from(projectAgent)
      .where(eq(projectAgent.projectId, projectID));
    const existing = existingRows.find(
      (row) => row.slug === slugifyAgentName(target.id) || row.name === target.name,
    );
    if (existing) return toAgentView(await hydrateAgentRow(existing));

    const now = new Date();
    const slug = uniqueAgentSlug(
      slugifyAgentName(target.id || target.name),
      new Set(existingRows.map((r) => r.slug)),
    );
    const modelId = stripModelProvider(target.model);
    const instructions = target.instructions || target.instructionsPreview;
    const assets = mapRepoAssets(target, now);
    const initialRevisions = appendAgentRevision([], instructions, modelId, { now });
    const [storedSkills, storedKnowledgeDocs, storedRevisions] = await Promise.all([
      storeAgentSkills(assets.skills),
      storeAgentKnowledgeDocs(assets.knowledgeDocs),
      storeAgentRevisions(initialRevisions),
    ]);

    const created = await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [inserted] = await db
        .insert(projectAgent)
        .values({
          id: crypto.randomUUID(),
          projectId: projectID,
          slug,
          name: target.name,
          description: target.description || `Imported from ${target.path}`,
          instructions,
          modelId,
          reasoningEffort: target.reasoningEffort ?? null,
          memoryEnabled: true,
          subAgentIds: [],
          ...assets,
          skills: storedSkills,
          knowledgeDocs: storedKnowledgeDocs,
          revisions: storedRevisions,
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) throw new CommandError("conflict", "Failed to import repository agent.");

      if (target.evals.length > 0) {
        await db.insert(projectAgentEval).values(
          target.evals.map((evalDef) => ({
            id: crypto.randomUUID(),
            projectId: projectID,
            agentId: inserted.id,
            name: evalDef.name,
            prompt: evalDef.prompt,
            expected: evalDef.expected,
            lastStatus: "pending" as const,
            createdBy: userID,
            createdAt: now,
            updatedAt: now,
          })),
        );
      }
      await notifyInvalidation(sql, [
        { projectId: projectID, scope: "agents" },
        { projectId: projectID, scope: "system" },
      ]);
      return inserted;
    });

    return toAgentView({
      ...created,
      skills: assets.skills,
      knowledgeDocs: assets.knowledgeDocs,
      revisions: initialRevisions,
    });
  }

  async function syncFromRepo(projectID: string, agentID: string): Promise<ProjectAgentView> {
    invalidateRepoCache(projectID);
    const [existing, repoInfo] = await Promise.all([
      requireProjectAgent(database.db, projectID, agentID),
      inspectProjectRepository(projectID, undefined, { fresh: true }),
    ]);
    const match = findRepoAgentMatch(repoInfo.repoAgents, existing.slug, existing.name);
    if (!match) {
      throw new CommandError("not-found", "Matching repository agent not found on default branch.");
    }

    const now = new Date();
    const nextModelId = stripModelProvider(match.model) ?? existing.modelId;
    const nextInstructions = match.instructions || match.instructionsPreview;
    const assets = mapRepoAssets(match, now);
    const nextRevisions = appendAgentRevision(
      existing.revisions ?? [],
      nextInstructions,
      nextModelId,
      { force: true, now },
    );
    const [storedSkills, storedKnowledgeDocs, storedRevisions] = await Promise.all([
      storeAgentSkills(assets.skills),
      storeAgentKnowledgeDocs(assets.knowledgeDocs),
      storeAgentRevisions(nextRevisions),
    ]);
    const [updated] = await database.db
      .update(projectAgent)
      .set({
        name: match.name || existing.name,
        description: match.description || existing.description,
        instructions: nextInstructions,
        modelId: nextModelId,
        reasoningEffort: match.reasoningEffort ?? existing.reasoningEffort,
        ...assets,
        skills: storedSkills,
        knowledgeDocs: storedKnowledgeDocs,
        revisions: storedRevisions,
        updatedAt: now,
      })
      .where(eq(projectAgent.id, existing.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to sync agent from repository.");
    await notifyInvalidation(database.db, [
      { projectId: projectID, scope: "agents" },
      { projectId: projectID, scope: "system" },
    ]);
    return toAgentView({
      ...updated,
      skills: assets.skills,
      knowledgeDocs: assets.knowledgeDocs,
      revisions: nextRevisions,
    });
  }

  async function publishToRepo(
    userID: string,
    projectID: string,
    agentID: string,
    targetMastraRoot?: string | undefined,
  ): Promise<{ agent: ProjectAgentView; branch: string; prUrl: string; filesWritten: string[] }> {
    if (!forge || !forgeOwner) {
      throw new CommandError("conflict", "Git repository integration is unavailable.");
    }
    const repoName = await resolveProjectRepoName(database, projectID);
    if (!repoName) throw new CommandError("conflict", "Project repository is not initialized yet.");
    invalidateRepoCache(projectID);

    const [agentRow, repoInfo] = await Promise.all([
      requireProjectAgent(database.db, projectID, agentID),
      inspectProjectRepository(projectID, undefined, { fresh: true }),
    ]);
    const evalRows = await database.db
      .select()
      .from(projectAgentEval)
      .where(eq(projectAgentEval.agentId, agentRow.id))
      .orderBy(asc(projectAgentEval.createdAt));

    const matchingRepoAgent = findRepoAgentMatch(repoInfo.repoAgents, agentRow.slug, agentRow.name);
    const rawMastraRoot =
      targetMastraRoot !== undefined && targetMastraRoot.trim().length > 0
        ? targetMastraRoot
        : matchingRepoAgent?.mastraRoot || repoInfo.mastraRoots[0] || "src/mastra";
    let resolvedMastraRoot: string;
    try {
      resolvedMastraRoot = validateMastraRoot(rawMastraRoot);
    } catch (cause) {
      throw new CommandError(
        "invalid",
        cause instanceof Error ? cause.message : "Invalid target Mastra root path.",
      );
    }

    const repository = { owner: forgeOwner, name: repoName };
    const defaultBranch = await forge.getDefaultBranch(repository);
    const [existingTelemetry, existingIndex] = await Promise.all([
      forge.getOptionalFile(
        repository,
        `${resolvedMastraRoot}/telemetry.ts`,
        defaultBranch.headSha,
      ),
      forge.getOptionalFile(repository, `${resolvedMastraRoot}/index.ts`, defaultBranch.headSha),
    ]);
    const existingRevisions = agentRow.revisions ?? [];
    const nextVersionNumber =
      existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;

    const { defaultModelId } = await listAvailableModels(projectID, userID);
    const files = generateMastraAgentFiles({
      mastraRoot: resolvedMastraRoot,
      slug: agentRow.slug,
      name: agentRow.name,
      description: agentRow.description,
      instructions: agentRow.instructions,
      modelId: agentRow.modelId,
      defaultModelId,
      reasoningEffort: agentRow.reasoningEffort,
      memoryEnabled: agentRow.memoryEnabled,
      skills: agentRow.skills ?? [],
      knowledgeDocs: agentRow.knowledgeDocs ?? [],
      capabilities: normalizeProjectAgentCapabilities(agentRow.capabilities),
      evals: evalRows.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
      bootstrap: {
        includeTelemetry: !existingTelemetry,
        includeIndex: !existingIndex,
        promptVersion: `v${Math.max(1, existingRevisions.at(-1)?.version ?? nextVersionNumber)}`,
      },
    });

    const branchName = projectAgentPublishBranch(agentRow.slug);
    if (!(await forge.getBranch(repository, branchName))) {
      await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
    }
    const commit = await forge.upsertFiles({
      repository,
      branch: branchName,
      message: `Add/update project agent: ${agentRow.name}`,
      files,
    });
    invalidateRepoCache(projectID);
    const pr = await forge.ensurePullRequest({
      repository,
      baseBranch: defaultBranch.name,
      headBranch: branchName,
      expectedHeadSha: commit.commitSha,
      title: `Agent: ${agentRow.name}`,
      body: [
        `Published from Kabiro Agents Studio for **${agentRow.name}** (\`${agentRow.slug}\`).`,
        "",
        ...(!existingTelemetry
          ? [
              "Observability: auto-scaffolded OTLP trace exporter (`telemetry.ts`). Set `KABIRO_OTEL_ENDPOINT` in your environment to stream live production traces straight into Kabiro Tests & Traces.",
              "",
            ]
          : []),
        "Files:",
        ...files.map((f) => `- \`${f.path}\``),
      ].join("\n"),
    });

    const now = new Date();
    const nextRevisions = appendAgentRevision(
      existingRevisions,
      agentRow.instructions,
      agentRow.modelId,
      { now },
    );
    const storedRevisions = await storeAgentRevisions(nextRevisions);
    const [updated] = await database.db
      .update(projectAgent)
      .set({
        publishedBranch: branchName,
        publishedPrUrl: pr.url,
        publishedAt: now,
        revisions: storedRevisions,
        updatedAt: now,
      })
      .where(eq(projectAgent.id, agentRow.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to record published agent state.");
    await notifyInvalidation(database.db, [
      { projectId: agentRow.projectId, scope: "agents" },
      { projectId: agentRow.projectId, scope: "system" },
    ]);

    return {
      agent: toAgentView({
        ...updated,
        skills: agentRow.skills,
        knowledgeDocs: agentRow.knowledgeDocs,
        revisions: nextRevisions,
      }),
      branch: branchName,
      prUrl: pr.url,
      filesWritten: files.map((f) => f.path),
    };
  }

  return { inspectProjectRepository, importRepoAgent, syncFromRepo, publishToRepo };
}
