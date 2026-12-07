import { and, asc, eq } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { project, projectAgent, projectAgentEval } from "#db/schema";
import {
  discoverRepoTargetFolders,
  generateMastraAgentFiles,
  isMastraCandidatePath,
  isMastraPackageManifestPath,
  normalizeProjectAgentCapabilities,
  type ProjectAgentView,
  parseMastraRepoFiles,
  projectAgentPublishBranch,
  slugifyAgentName,
} from "#domain/project/agents";
import type { createForgejoClient } from "#forge/forge";
import { CommandError } from "../command-error";
import type { RuntimeHub } from "../runtime/api";
import { readPersonalWorkspaceOverlay } from "../workspace/api";

export type RepoInspectionResult = ReturnType<typeof parseMastraRepoFiles> & {
  repoTargetFolders: string[];
};

function repositoryNameFromURL(rawUrl: string): string | null {
  const match = /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim());
  return match?.[1] ?? null;
}

async function loadForgeRepositoryFiles(params: {
  database: ReturnType<typeof createDatabase>;
  forge: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner: string | undefined;
  projectID: string;
}): Promise<{ repoPaths: string[]; fileByPath: Map<string, string> }> {
  const { database, forge, forgeOwner, projectID } = params;
  const fileByPath = new Map<string, string>();
  if (!forge || !forgeOwner) return { repoPaths: [], fileByPath };

  const [proj] = await database.db
    .select({ repositoryUrl: project.repositoryUrl })
    .from(project)
    .where(eq(project.id, projectID));
  const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
  if (!repoName) return { repoPaths: [], fileByPath };

  try {
    const repository = { owner: forgeOwner, name: repoName };
    const defaultBranch = await forge.getDefaultBranch(repository);
    const entries = await forge.listFiles(repository, defaultBranch.headSha);
    const repoPaths = entries.map((entry) => entry.path);
    const candidateFiles = entries
      .filter(
        (entry) =>
          (isMastraCandidatePath(entry.path) || isMastraPackageManifestPath(entry.path)) &&
          entry.size <= 128_000,
      )
      .slice(0, 115);
    const loaded = await Promise.all(
      candidateFiles.map(async (entry) => ({
        path: entry.path,
        content: (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "",
      })),
    );
    for (const f of loaded) {
      if (f.content.length > 0) fileByPath.set(f.path, f.content);
    }
    return { repoPaths, fileByPath };
  } catch {
    /* Repository may be initializing or unreachable; never block Studio. */
    return { repoPaths: [], fileByPath };
  }
}

async function applyPersonalWorkspaceOverlay(params: {
  database: ReturnType<typeof createDatabase>;
  runtimeHub: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
  userID: string | undefined;
  projectID: string;
  repoPaths: string[];
  fileByPath: Map<string, string>;
}): Promise<string[]> {
  const { database, runtimeHub, userID, projectID, repoPaths, fileByPath } = params;
  if (!userID || !runtimeHub) return repoPaths;
  const overlay = await readPersonalWorkspaceOverlay(
    database,
    runtimeHub,
    userID,
    projectID,
    (path) => isMastraCandidatePath(path) || isMastraPackageManifestPath(path),
  );
  if (!overlay) return repoPaths;
  const pathSet = new Set(repoPaths);
  for (const p of overlay.dirtyPaths) pathSet.add(p);
  for (const f of overlay.files) {
    fileByPath.set(f.path, f.content);
  }
  return [...pathSet];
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

  async function inspectProjectRepository(
    projectID: string,
    userID?: string,
  ): Promise<RepoInspectionResult> {
    const empty: RepoInspectionResult = {
      mastraRoots: [],
      installedMastraPackages: [],
      repoTargetFolders: [],
      repoAgents: [],
      repoWorkflows: [],
      repoTools: [],
      repoProcessors: [],
      repoScorers: [],
    };
    const { repoPaths: initialPaths, fileByPath } = await loadForgeRepositoryFiles({
      database,
      forge,
      forgeOwner,
      projectID,
    });
    // Live Personal Workspace overlay for awake Developer workspaces (zero cold wakes)
    const repoPaths = await applyPersonalWorkspaceOverlay({
      database,
      runtimeHub,
      userID,
      projectID,
      repoPaths: initialPaths,
      fileByPath,
    });

    const repoTargetFolders = discoverRepoTargetFolders(repoPaths);
    const loadedFiles = [...fileByPath.entries()].map(([path, content]) => ({ path, content }));
    if (loadedFiles.length === 0) {
      return { ...empty, repoTargetFolders };
    }
    const parsed = parseMastraRepoFiles(loadedFiles);
    return { ...parsed, repoTargetFolders };
  }

  async function importRepoAgent(
    userID: string,
    projectID: string,
    repoAgentId: string,
  ): Promise<ProjectAgentView> {
    const repoInfo = await inspectProjectRepository(projectID);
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
    if (existing) return toAgentView(existing);

    const now = new Date();
    const baseSlug = slugifyAgentName(target.id || target.name);
    const existingSlugs = new Set(existingRows.map((r) => r.slug));
    let slug = baseSlug;
    let suffix = 2;
    while (existingSlugs.has(slug)) {
      slug = `${baseSlug.slice(0, 52)}-${suffix}`;
      suffix += 1;
    }

    const rawModel = target.model?.includes("/")
      ? target.model.split("/").slice(1).join("/")
      : target.model;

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
          instructions: target.instructions || target.instructionsPreview,
          modelId: rawModel ?? null,
          temperature: target.temperature ?? null,
          memoryEnabled: true,
          mcpConnectionIds: [],
          subAgentIds: [],
          skills: target.skills.map((s) => ({ ...s, id: crypto.randomUUID() })),
          knowledgeDocs: target.knowledgeDocs.map((d) => ({
            ...d,
            id: crypto.randomUUID(),
            addedAt: now.toISOString(),
          })),
          capabilities: normalizeProjectAgentCapabilities(target.capabilities),
          revisions: [
            {
              version: 1,
              savedAt: now.toISOString(),
              instructions: target.instructions || target.instructionsPreview,
              modelId: rawModel ?? null,
            },
          ],
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) throw new CommandError("conflict", "Failed to import repository agent.");

      for (const evalDef of target.evals) {
        await db.insert(projectAgentEval).values({
          id: crypto.randomUUID(),
          projectId: projectID,
          agentId: inserted.id,
          name: evalDef.name,
          prompt: evalDef.prompt,
          expected: evalDef.expected,
          lastStatus: "pending",
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
        });
      }
      return inserted;
    });

    return toAgentView(created);
  }

  async function syncFromRepo(projectID: string, agentID: string): Promise<ProjectAgentView> {
    const [existing] = await database.db
      .select()
      .from(projectAgent)
      .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
    if (!existing) throw new CommandError("not-found", "Agent not found.");

    const repoInfo = await inspectProjectRepository(projectID);
    const match = repoInfo.repoAgents.find(
      (candidate) =>
        slugifyAgentName(candidate.id) === existing.slug || candidate.name === existing.name,
    );
    if (!match) {
      throw new CommandError("not-found", "Matching repository agent not found on default branch.");
    }

    const now = new Date();
    const rawModel = match.model?.includes("/")
      ? match.model.split("/").slice(1).join("/")
      : match.model;
    const nextInstructions = match.instructions || match.instructionsPreview;
    const existingRevisions = existing.revisions ?? [];
    const nextVersion = existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
    const nextRevisions = [
      ...existingRevisions,
      {
        version: nextVersion,
        savedAt: now.toISOString(),
        instructions: nextInstructions,
        modelId: rawModel ?? existing.modelId,
      },
    ].slice(-20);

    const [updated] = await database.db
      .update(projectAgent)
      .set({
        name: match.name || existing.name,
        description: match.description || existing.description,
        instructions: nextInstructions,
        modelId: rawModel ?? existing.modelId,
        temperature: match.temperature ?? existing.temperature,
        skills: match.skills.map((s) => ({ ...s, id: crypto.randomUUID() })),
        knowledgeDocs: match.knowledgeDocs.map((d) => ({
          ...d,
          id: crypto.randomUUID(),
          addedAt: now.toISOString(),
        })),
        capabilities: normalizeProjectAgentCapabilities(match.capabilities),
        revisions: nextRevisions,
        updatedAt: now,
      })
      .where(eq(projectAgent.id, existing.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to sync agent from repository.");
    return toAgentView(updated);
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

    const [proj] = await database.db
      .select({ repositoryUrl: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID));
    const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
    if (!repoName) {
      throw new CommandError("conflict", "Project repository is not initialized yet.");
    }

    const [agentRow] = await database.db
      .select()
      .from(projectAgent)
      .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
    if (!agentRow) throw new CommandError("not-found", "Agent not found.");

    const evalRows = await database.db
      .select()
      .from(projectAgentEval)
      .where(eq(projectAgentEval.agentId, agentRow.id))
      .orderBy(asc(projectAgentEval.createdAt));

    const repoInfo = await inspectProjectRepository(projectID);
    const matchingRepoAgent = repoInfo.repoAgents.find(
      (candidate) =>
        slugifyAgentName(candidate.id) === agentRow.slug || candidate.name === agentRow.name,
    );
    const resolvedMastraRoot =
      targetMastraRoot?.trim() ||
      matchingRepoAgent?.mastraRoot ||
      repoInfo.mastraRoots[0] ||
      "src/mastra";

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
    const nextVersionNumber =
      (agentRow.revisions ?? []).reduce((max, rev) => Math.max(max, rev.version), 0) + 1;

    const { defaultModelId } = await listAvailableModels(projectID, userID);
    const files = generateMastraAgentFiles({
      mastraRoot: resolvedMastraRoot,
      slug: agentRow.slug,
      name: agentRow.name,
      description: agentRow.description,
      instructions: agentRow.instructions,
      modelId: agentRow.modelId,
      defaultModelId,
      temperature: agentRow.temperature,
      memoryEnabled: agentRow.memoryEnabled,
      skills: agentRow.skills ?? [],
      knowledgeDocs: agentRow.knowledgeDocs ?? [],
      capabilities: normalizeProjectAgentCapabilities(agentRow.capabilities),
      evals: evalRows.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
      bootstrap: {
        includeTelemetry: !existingTelemetry,
        includeIndex: !existingIndex,
        promptVersion: `v${Math.max(1, (agentRow.revisions ?? []).at(-1)?.version ?? nextVersionNumber)}`,
      },
    });

    const branchName = projectAgentPublishBranch(agentRow.slug);
    const existingBranch = await forge.getBranch(repository, branchName);
    if (!existingBranch) {
      await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
    }

    const commit = await forge.upsertFiles({
      repository,
      branch: branchName,
      message: `Add/update project agent: ${agentRow.name}`,
      files,
    });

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
    const existingRevisions = agentRow.revisions ?? [];
    const latestRev = existingRevisions.at(-1);
    const nextVersion = existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
    const nextRevisions =
      !latestRev ||
      latestRev.instructions !== agentRow.instructions ||
      latestRev.modelId !== agentRow.modelId
        ? [
            ...existingRevisions,
            {
              version: nextVersion,
              savedAt: now.toISOString(),
              instructions: agentRow.instructions,
              modelId: agentRow.modelId,
            },
          ].slice(-20)
        : existingRevisions;

    const [updated] = await database.db
      .update(projectAgent)
      .set({
        publishedBranch: branchName,
        publishedPrUrl: pr.url,
        publishedAt: now,
        revisions: nextRevisions,
        updatedAt: now,
      })
      .where(eq(projectAgent.id, agentRow.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to record published agent state.");

    return {
      agent: toAgentView(updated),
      branch: branchName,
      prUrl: pr.url,
      filesWritten: files.map((f) => f.path),
    };
  }

  return {
    inspectProjectRepository,
    importRepoAgent,
    syncFromRepo,
    publishToRepo,
  };
}
