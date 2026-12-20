import { and, asc, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { authUser, projectMembership, project as projectTable, usageOperation } from "#db/schema";
import { createModelSettingsController } from "../../agents/models/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/api";
import { assertInstallationAdmittingIn } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { KnowledgeGeneration } from "./contracts";
import { kabiroForgeSource } from "./forge-source";
import { executeWikiGeneration, type ModelConnectionsController } from "./generation-execution";
import { generateWiki, type WikiGenerationInput } from "./generation-workflow";
import { createKnowledgePages } from "./page-operations";
import {
  createKnowledgeRepository,
  type KnowledgeDatabase,
  type KnowledgeGenerationRecord,
  mutateProjectKnowledgeState,
  parseKnowledgeState,
  type RepositoryReader,
  readProjectKnowledgeState,
} from "./repository-source";

export function createKnowledgeController(
  database: KnowledgeDatabase,
  repositoryReader: RepositoryReader,
  generationAgent: (input: WikiGenerationInput) => ReturnType<typeof generateWiki> = generateWiki,
  options?: { modelConnections?: ModelConnectionsController },
) {
  const repository = createKnowledgeRepository(database, repositoryReader);
  const pages = createKnowledgePages(database, repository);
  const models = createModelSettingsController(database);
  const running = new Set<string>();
  const executions = new Set<Promise<void>>();
  const lifetime = new AbortController();

  async function executeGeneration(generationID: string) {
    if (running.has(generationID) || running.size >= 2) return;
    running.add(generationID);
    try {
      await executeWikiGeneration(
        {
          database,
          repository,
          models,
          ...(options?.modelConnections ? { modelConnections: options.modelConnections } : {}),
          generationAgent,
          signal: lifetime.signal,
        },
        generationID,
      );
    } finally {
      running.delete(generationID);
      const pendingRows = await database.db
        .select({ knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(expression`${projectTable.knowledgeState}->'generation'->>'state' = 'pending'`);
      const next = pendingRows
        .map((row) => parseKnowledgeState(row.knowledgeState).generation)
        .filter((gen): gen is KnowledgeGenerationRecord => gen?.state === "pending")
        .sort(
          (l, r) =>
            (Date.parse(l.createdAt) || 0) - (Date.parse(r.createdAt) || 0) ||
            l.id.localeCompare(r.id),
        )
        .slice(0, 2);
      for (const p of next) void runGeneration(p.id);
    }
  }

  function runGeneration(generationID: string) {
    if (lifetime.signal.aborted) return Promise.resolve();
    const exec = executeGeneration(generationID);
    executions.add(exec);
    void exec.finally(() => executions.delete(exec)).catch(reportFailure("Wiki generation"));
    return exec;
  }

  return {
    codePaths: repository.codePaths,
    code: repository.code,
    documents: repository.documents,
    document: repository.document,
    ...pages,
    async settle() {
      while (executions.size) await Promise.allSettled([...executions]);
    },
    async close() {
      lifetime.abort(new Error("Kabiro is shutting down; Wiki work was cancelled."));
      while (executions.size) await Promise.allSettled([...executions]);
    },
    async recover() {
      const rows = await database.db
        .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(
          expression`${projectTable.knowledgeState}->'generation'->>'state' IN ('pending', 'running')`,
        );
      const [runningIds, runningProjects, allIds] = [
        [] as string[],
        [] as string[],
        [] as string[],
      ];
      for (const row of rows) {
        const gen = parseKnowledgeState(row.knowledgeState).generation;
        if (!gen || (gen.state !== "pending" && gen.state !== "running")) continue;
        if (gen.state === "running") {
          runningProjects.push(row.id);
          runningIds.push(gen.id);
        }
        allIds.push(gen.id);
      }
      if (runningIds.length) {
        const abandoned = await database.db
          .select({ id: usageOperation.id })
          .from(usageOperation)
          .where(
            and(
              eq(usageOperation.purpose, "wiki"),
              isNull(usageOperation.settledAt),
              inArray(expression<string>`split_part(${usageOperation.id},':',2)`, runningIds),
            ),
          );
        for (const op of abandoned) await createUsageJournal(database).settle(op.id);
        for (const projectID of runningProjects)
          await mutateProjectKnowledgeState(database, projectID, (state) =>
            state.generation?.state !== "running"
              ? { skip: true, result: undefined }
              : {
                  state: {
                    ...state,
                    generation: {
                      ...state.generation,
                      state: "pending",
                      attemptId: null,
                      updatedAt: new Date().toISOString(),
                    },
                  },
                  result: undefined,
                },
          );
      }
      for (const id of allIds) void runGeneration(id);
    },
    async generate(projectID: string, userID: string, automatic = false, commitSha?: string) {
      lifetime.signal.throwIfAborted();
      const settings = await models.getInherited(projectID, userID);
      if (!settings.projectEffective.planning.available)
        throw new CommandError("unavailable", "Project Wiki model is not approved.");
      const current = await repository.inventory(projectID, commitSha);
      const id = await database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return mutateProjectKnowledgeState(
          database,
          projectID,
          async (state, db) => {
            const prev = state.generation;
            if (
              prev?.state === "pending" ||
              prev?.state === "running" ||
              (automatic &&
                (prev?.sourceCommitSha === current.commitSha ||
                  state.lastSucceededCommitSha === current.commitSha))
            )
              return { skip: true, result: undefined };
            await assertInstallationAdmittingIn(db);
            const [nextId, now] = [crypto.randomUUID(), new Date().toISOString()];
            const resumable =
              prev?.state === "failed" && prev.sourceCommitSha === current.commitSha
                ? (prev.pageCount ?? 0)
                : 0;
            return {
              state: {
                ...state,
                generation: {
                  id: nextId,
                  projectId: projectID,
                  state: "pending",
                  sourceCommitSha: current.commitSha,
                  pageCount: resumable > 0 ? resumable : null,
                  failure: null,
                  createdBy: userID,
                  ...(automatic ? { automatic: true } : {}),
                  modelId: settings.projectEffective.planning.modelId,
                  attemptId: null,
                  modelConnectionId: null,
                  modelConnectionVersion: null,
                  progress: null,
                  createdAt: now,
                  updatedAt: now,
                  completedAt: null,
                },
              },
              result: nextId,
            };
          },
          { tx },
        );
      });
      if (id) void runGeneration(id);
      return this.generation(projectID);
    },
    async reconcile(projectID?: string): Promise<boolean> {
      const db = database.db;
      const member = db
        .select({ userId: projectMembership.userId })
        .from(projectMembership)
        .where(eq(projectMembership.projectId, projectTable.id))
        .orderBy(asc(projectMembership.userId))
        .limit(1);
      const admin = db
        .select({ userId: authUser.id })
        .from(authUser)
        .where(isNotNull(authUser.administratorSince))
        .orderBy(asc(authUser.id))
        .limit(1);
      const projects = await db
        .select({
          id: projectTable.id,
          repositoryUrl: projectTable.repositoryUrl,
          defaultBranch: projectTable.defaultBranch,
          knowledgeState: projectTable.knowledgeState,
          userId: expression<string | null>`coalesce((${member}),(${admin}))`,
        })
        .from(projectTable)
        .where(
          and(
            projectID == null ? undefined : eq(projectTable.id, projectID),
            expression`${projectTable.knowledgeState}->'generation' IS NOT NULL`,
          ),
        )
        .orderBy(asc(projectTable.id));
      let worked = false;
      await runBounded(projects, 6, async (proj) => {
        if (!proj.userId) return;
        const state = parseKnowledgeState(proj.knowledgeState);
        if (state.generation?.state === "pending" || state.generation?.state === "running") return;
        try {
          const branch = await repositoryReader.getDefaultBranch(
            kabiroForgeSource(proj.repositoryUrl),
          );
          if (
            branch.name !== proj.defaultBranch ||
            state.generation?.sourceCommitSha === branch.headSha ||
            state.lastSucceededCommitSha === branch.headSha
          )
            return;
          const after = await this.generate(proj.id, proj.userId, true, branch.headSha);
          if (after && after.id !== state.generation?.id) worked = true;
        } catch {
          /* Retried on next bounded reconciliation. */
        }
      });
      return worked;
    },
    async generation(projectID: string, userID?: string): Promise<KnowledgeGeneration | null> {
      if (userID) await projectAuthorityIn(database.db, userID, projectID);
      const latest = (await readProjectKnowledgeState(database.db, projectID)).generation;
      return latest
        ? {
            id: latest.id,
            state: latest.state,
            pageCount: latest.pageCount ?? undefined,
            failure: latest.failure ?? undefined,
            progress: latest.progress ?? undefined,
          }
        : null;
    },
    async searchForUser(userID: string, projectID: string, query: string) {
      await projectAuthorityIn(database.db, userID, projectID);
      return { results: await pages.search(projectID, query, userID) };
    },
    async documentsForUser(userID: string, projectID: string) {
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return repository.documents(projectID);
    },
    async documentForUser(userID: string, projectID: string, path: string) {
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return repository.document(projectID, path);
    },
  };
}
