import { and, asc, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  accountAccess,
  projectMembership,
  project as projectTable,
  usageOperation,
} from "#db/schema";
import { knowledgeEditInput } from "#domain/knowledge";
import { createModelSettingsController } from "../../agents/models/api";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { assertInstallationAdmittingIn } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  knowledgeGenerationSchema,
  knowledgeHistorySchema,
  knowledgeSaveSchema,
  knowledgeSearchSchema,
  knowledgeSourcesSchema,
  openRepositoryDocumentSchema,
  repositoryDocumentsSchema,
} from "./contracts";
import { kabiroForgeSource } from "./forge-source";
import { generateWiki } from "./generation-agent";
import { executeWikiGeneration } from "./generation-execution";
import type { WikiGenerationInput } from "./generation-prompts";
import { createKnowledgePages } from "./page-operations";
import {
  createKnowledgeRepository,
  type ForgeOrigin,
  type KnowledgeDatabase,
  type KnowledgeGenerationRecord,
  latestKnowledgeGeneration,
  mutateProjectKnowledgeState,
  parseKnowledgeState,
  pruneKnowledgeState,
  type RepositoryReader,
  readProjectKnowledgeState,
} from "./repository-source";

export function createKnowledgeController(
  database: KnowledgeDatabase,
  repositoryReader: RepositoryReader,
  generationAgent: (input: WikiGenerationInput) => ReturnType<typeof generateWiki> = generateWiki,
  options?: {
    access?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment" | "canDevelop">;
    forgeOrigin?: ForgeOrigin;
  },
) {
  const apiURL = options?.forgeOrigin?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const publicURL = options?.forgeOrigin?.publicURL ?? process.env["KABIRO_FORGEJO_PUBLIC_URL"];
  const owner = options?.forgeOrigin?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  if (!apiURL || !owner) {
    throw new Error("Forgejo configuration is required");
  }
  const access = options?.access ?? createAccessController(database);
  const repository = createKnowledgeRepository(
    database,
    repositoryReader,
    { apiURL, publicURL, owner },
    access,
  );
  const pages = createKnowledgePages(database, repository, access);
  const models = createModelSettingsController(database);
  const running = new Set<string>();
  const executions = new Set<Promise<void>>();
  const lifetime = new AbortController();

  async function executeGeneration(generationID: string) {
    if (running.has(generationID) || running.size >= 2) return;
    running.add(generationID);
    try {
      await executeWikiGeneration(
        { database, repository, models, generationAgent, signal: lifetime.signal },
        generationID,
      );
    } finally {
      running.delete(generationID);
      const pendingProjects = await database.db
        .select({ knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(
          expression`EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(${projectTable.knowledgeState}->'generations', '[]'::jsonb)) AS gen
            WHERE gen->>'state' = 'pending'
          )`,
        );
      const pendingRows = pendingProjects
        .flatMap((row) => parseKnowledgeState(row.knowledgeState).generations)
        .filter((entry) => entry.state === "pending")
        .sort(
          (left, right) =>
            (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0) ||
            left.id.localeCompare(right.id),
        )
        .slice(0, 2);
      for (const pending of pendingRows) void runGeneration(pending.id);
    }
  }

  function runGeneration(generationID: string) {
    if (lifetime.signal.aborted) return Promise.resolve();
    const execution = executeGeneration(generationID);
    executions.add(execution);
    void execution
      .finally(() => executions.delete(execution))
      .catch(reportFailure("Wiki generation"));
    return execution;
  }

  async function resetRunningGenerations(
    runningIds: readonly string[],
    projectIDs: readonly string[],
  ) {
    const abandoned = await database.db
      .select({ id: usageOperation.id })
      .from(usageOperation)
      .where(
        and(
          eq(usageOperation.purpose, "wiki"),
          isNull(usageOperation.settledAt),
          inArray(expression<string>`split_part(${usageOperation.id},':',2)`, [...runningIds]),
        ),
      );
    for (const abandonedOp of abandoned) await createUsageJournal(database).abandon(abandonedOp.id);
    for (const projectID of projectIDs) {
      await mutateProjectKnowledgeState(database, projectID, (state) => {
        const now = new Date().toISOString();
        let changed = false;
        const generations = state.generations.map((entry) => {
          if (entry.state !== "running") return entry;
          changed = true;
          return { ...entry, state: "pending" as const, attemptId: null, updatedAt: now };
        });
        return changed
          ? { state: { ...state, generations }, result: undefined }
          : { skip: true, result: undefined };
      });
    }
  }

  const controller = {
    codePaths: repository.codePaths,
    code: repository.code,
    documents: repository.documents,
    document: repository.document,
    edit: pages.edit,
    archive: pages.archive,
    restore: pages.restore,
    sources: pages.sources,
    history: pages.history,
    search: pages.search,
    async settle() {
      while (executions.size) await Promise.allSettled([...executions]);
    },
    async close() {
      lifetime.abort(new Error("Kabiro is shutting down; Wiki work was cancelled."));
      while (executions.size) await Promise.allSettled([...executions]);
    },
    async recover() {
      const activeProjects = await database.db
        .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(
          expression`EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(${projectTable.knowledgeState}->'generations', '[]'::jsonb)) AS gen
            WHERE gen->>'state' IN ('pending', 'running')
          )`,
        );
      const runningIds: string[] = [];
      const projectsWithRunning: string[] = [];
      const generationIds: string[] = [];
      for (const row of activeProjects) {
        const active = parseKnowledgeState(row.knowledgeState).generations.filter(
          (entry) => entry.state === "pending" || entry.state === "running",
        );
        const projectRunning = active.filter((entry) => entry.state === "running");
        if (projectRunning.length > 0) {
          projectsWithRunning.push(row.id);
          runningIds.push(...projectRunning.map((entry) => entry.id));
        }
        generationIds.push(...active.map((entry) => entry.id));
      }
      if (runningIds.length > 0) await resetRunningGenerations(runningIds, projectsWithRunning);
      for (const generationID of generationIds) void runGeneration(generationID);
    },
    async generate(projectID: string, userID: string, automatic = false) {
      lifetime.signal.throwIfAborted();
      const settings = await models.getInherited(projectID, userID);
      if (!settings.projectEffective.planning.available)
        throw new CommandError("unavailable", "Project Wiki model is not approved.");
      const current = await repository.inventory(projectID);
      const id = await database.client.begin(async (sql) => {
        await projectAuthorityIn(sql, userID, projectID);
        const db = drizzleTransaction(sql);
        const [projectRow] = await db
          .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
          .from(projectTable)
          .where(eq(projectTable.id, projectID))
          .for("no key update");
        if (!projectRow) return undefined;
        const state = parseKnowledgeState(projectRow.knowledgeState);
        if (
          state.generations.some((entry) => entry.state === "pending" || entry.state === "running")
        )
          return undefined;
        if (automatic) {
          // Reconciliation observes an attempted source revision. It must not
          // keep commissioning paid generations after a definite failure.
          // A new source commit or an explicit human Retry can start new work.
          if (state.generations.some((entry) => entry.sourceCommitSha === current.commitSha))
            return undefined;
        }
        const id = crypto.randomUUID();
        await assertInstallationAdmittingIn(db);
        const now = new Date().toISOString();
        const nextEntry: KnowledgeGenerationRecord = {
          id,
          projectId: projectID,
          state: "pending",
          sourceCommitSha: current.commitSha,
          pageCount: null,
          conflictCount: null,
          failure: null,
          createdBy: userID,
          modelId: settings.projectEffective.planning.modelId,
          attemptId: null,
          modelConnectionId: null,
          modelConnectionVersion: null,
          progress: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        };
        await db
          .update(projectTable)
          .set({
            knowledgeState: pruneKnowledgeState({
              ...state,
              generations: [...state.generations, nextEntry],
            }),
          })
          .where(eq(projectTable.id, projectID));
        await notifyInvalidation(db, { projectId: projectID, scope: "knowledge" });
        return id;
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
        .select({ userId: accountAccess.userId })
        .from(accountAccess)
        .where(isNotNull(accountAccess.administratorSince))
        .orderBy(asc(accountAccess.userId))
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
            projectID === undefined || projectID === null
              ? undefined
              : eq(projectTable.id, projectID),
            expression`jsonb_array_length(COALESCE(${projectTable.knowledgeState}->'generations', '[]'::jsonb)) > 0`,
          ),
        )
        .orderBy(asc(projectTable.id));
      let worked = false;
      for (const project of projects) {
        if (!project.userId) continue;
        const state = parseKnowledgeState(project.knowledgeState);
        if (
          state.generations.some((entry) => entry.state === "pending" || entry.state === "running")
        ) {
          continue;
        }
        try {
          const forgeRepo = kabiroForgeSource(project.repositoryUrl, apiURL, owner, publicURL);
          const branch = await repositoryReader.getDefaultBranch(forgeRepo);
          if (branch.name !== project.defaultBranch) continue;
          if (state.generations.some((entry) => entry.sourceCommitSha === branch.headSha)) {
            continue;
          }
          const beforeId = latestKnowledgeGeneration(state.generations)?.id;
          const after = await this.generate(project.id, project.userId, true);
          if (after && after.id !== beforeId) worked = true;
        } catch {
          /* A repository/access failure is retried on the next bounded reconciliation. */
        }
      }
      return worked;
    },
    async generation(projectID: string) {
      const state = await readProjectKnowledgeState(database.db, projectID);
      const latest = latestKnowledgeGeneration(state.generations);
      if (!latest) return null;
      return {
        id: latest.id,
        state: latest.state,
        pageCount: latest.pageCount,
        conflictCount: latest.conflictCount,
        failure: latest.failure,
        createdAt: latest.createdAt,
        completedAt: latest.completedAt,
        progress: latest.progress,
      };
    },
  };
  return controller;
}

export function createKnowledgeService(options: {
  controller: Pick<
    ReturnType<typeof createKnowledgeController>,
    | "generation"
    | "generate"
    | "edit"
    | "archive"
    | "restore"
    | "sources"
    | "search"
    | "documents"
    | "document"
  > & {
    history(pageID: string, userID: string): Promise<Array<Record<string, unknown>>>;
  };
  access: Pick<ReturnType<typeof createAccessController>, "requireProject" | "requireDevelopment">;
  observeRetry(projectID: string, userID: string, generationID: string): Promise<unknown>;
}) {
  const { controller, access } = options;
  return {
    async generation(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return knowledgeGenerationSchema.nullable().parse(await controller.generation(projectID));
    },
    async generate(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      const result = knowledgeGenerationSchema
        .nullable()
        .parse(await controller.generate(projectID, userID));
      if (result) await options.observeRetry(projectID, userID, z.uuid().parse(result.id));
      return result;
    },
    async save(userID: string, pageID: string, input: z.input<typeof knowledgeEditInput>) {
      return knowledgeSaveSchema.parse(
        await controller.edit(pageID, knowledgeEditInput.parse(input), userID),
      );
    },
    async archive(userID: string, pageID: string, expectedVersion: number) {
      await controller.archive(pageID, expectedVersion, userID);
    },
    async restore(userID: string, pageID: string, revisionID: string, expectedVersion: number) {
      return knowledgeSaveSchema.parse(
        await controller.restore(pageID, revisionID, expectedVersion, userID),
      );
    },
    async sources(userID: string, pageID: string) {
      return knowledgeSourcesSchema.parse(await controller.sources(pageID, userID));
    },
    async history(userID: string, pageID: string) {
      const revisions = (await controller.history(pageID, userID)).map((revision) => ({
        ...revision,
        // The old JSON adapter represented SQL timestamps as ISO strings.
        // Native serialization retains Date objects, so keep this DTO explicit.
        createdAt:
          revision["createdAt"] instanceof Date
            ? revision["createdAt"].toISOString()
            : revision["createdAt"],
      }));
      return knowledgeHistorySchema.parse({ revisions });
    },
    async search(userID: string, projectID: string, query: string) {
      await access.requireProject(userID, projectID);
      return knowledgeSearchSchema.parse({
        results: await controller.search(projectID, query, userID),
      });
    },
    async documents(userID: string, projectID: string) {
      await access.requireDevelopment(userID, projectID);
      return repositoryDocumentsSchema.parse(await controller.documents(projectID));
    },
    async document(userID: string, projectID: string, path: string) {
      await access.requireDevelopment(userID, projectID);
      return openRepositoryDocumentSchema.parse(await controller.document(projectID, path));
    },
  };
}
