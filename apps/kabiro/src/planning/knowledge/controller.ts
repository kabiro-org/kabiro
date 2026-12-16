import { and, asc, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { authUser, projectMembership, project as projectTable, usageOperation } from "#db/schema";
import { knowledgeEditInput } from "#domain/knowledge";
import { createModelSettingsController } from "../../agents/models/api";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { assertInstallationAdmittingIn } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  knowledgeGenerationSchema,
  knowledgeSaveSchema,
  knowledgeSearchSchema,
  knowledgeSourcesSchema,
  openRepositoryDocumentSchema,
  repositoryDocumentsSchema,
} from "./contracts";
import { kabiroForgeSource, recordObservedBranch } from "./forge-source";
import { executeWikiGeneration } from "./generation-execution";
import { generateWiki, type WikiGenerationInput } from "./generation-workflow";
import { createKnowledgePages } from "./page-operations";
import type { ModelConnectionsController } from "./publication";
import {
  createKnowledgeRepository,
  type ForgeOrigin,
  type KnowledgeDatabase,
  type KnowledgeGenerationRecord,
  mutateProjectKnowledgeState,
  parseKnowledgeState,
  type RepositoryReader,
  readProjectKnowledgeState,
} from "./repository-source";

function shouldSkipGeneration(
  state: ReturnType<typeof parseKnowledgeState>,
  commitSha: string,
  automatic: boolean,
): boolean {
  const cur = state.generation;
  if (cur && (cur.state === "pending" || cur.state === "running")) return true;
  return (
    automatic && (cur?.sourceCommitSha === commitSha || state.lastSucceededCommitSha === commitSha)
  );
}

function buildPendingGeneration(params: {
  id: string;
  projectID: string;
  userID: string;
  commitSha: string;
  modelId: string;
  automatic: boolean;
  previous: KnowledgeGenerationRecord | null | undefined;
}): KnowledgeGenerationRecord {
  const now = new Date().toISOString();
  const resumableCount =
    params.previous?.state === "failed" && params.previous.sourceCommitSha === params.commitSha
      ? (params.previous.pageCount ?? 0)
      : 0;
  return {
    id: params.id,
    projectId: params.projectID,
    state: "pending",
    sourceCommitSha: params.commitSha,
    pageCount: resumableCount > 0 ? resumableCount : null,
    failure: null,
    createdBy: params.userID,
    ...(params.automatic ? { automatic: true } : {}),
    modelId: params.modelId,
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

export function createKnowledgeController(
  database: KnowledgeDatabase,
  repositoryReader: RepositoryReader,
  generationAgent: (input: WikiGenerationInput) => ReturnType<typeof generateWiki> = generateWiki,
  options?: {
    access?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment" | "canDevelop">;
    forgeOrigin?: ForgeOrigin;
    modelConnections?: ModelConnectionsController;
  },
) {
  const apiURL = options?.forgeOrigin?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const publicURL = options?.forgeOrigin?.publicURL ?? process.env["KABIRO_FORGEJO_PUBLIC_URL"];
  const owner = options?.forgeOrigin?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  if (!apiURL || !owner) throw new Error("Forgejo configuration is required");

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
      for (const pending of next) void runGeneration(pending.id);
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
        if (state.generation?.state !== "running") return { skip: true, result: undefined };
        return {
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
        };
      });
    }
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
      const activeProjects = await database.db
        .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
        .from(projectTable)
        .where(
          expression`${projectTable.knowledgeState}->'generation'->>'state' IN ('pending', 'running')`,
        );
      const runningIds: string[] = [];
      const projectsWithRunning: string[] = [];
      const generationIds: string[] = [];
      for (const row of activeProjects) {
        const gen = parseKnowledgeState(row.knowledgeState).generation;
        if (!gen || (gen.state !== "pending" && gen.state !== "running")) continue;
        if (gen.state === "running") {
          projectsWithRunning.push(row.id);
          runningIds.push(gen.id);
        }
        generationIds.push(gen.id);
      }
      if (runningIds.length > 0) await resetRunningGenerations(runningIds, projectsWithRunning);
      for (const generationID of generationIds) void runGeneration(generationID);
    },
    async generate(projectID: string, userID: string, automatic = false, commitSha?: string) {
      lifetime.signal.throwIfAborted();
      const settings = await models.getInherited(projectID, userID);
      if (!settings.projectEffective.planning.available)
        throw new CommandError("unavailable", "Project Wiki model is not approved.");
      const current = await repository.inventory(projectID, commitSha);
      const id = await database.client.begin(async (sql) => {
        await projectAuthorityIn(sql, userID, projectID);
        const db = drizzleTransaction(sql);
        const [projectRow] = await db
          .select({ id: projectTable.id, knowledgeState: projectTable.knowledgeState })
          .from(projectTable)
          .where(eq(projectTable.id, projectID));
        if (!projectRow) return undefined;
        const state = parseKnowledgeState(projectRow.knowledgeState);
        if (shouldSkipGeneration(state, current.commitSha, automatic)) return undefined;

        const id = crypto.randomUUID();
        await assertInstallationAdmittingIn(db);
        const nextEntry = buildPendingGeneration({
          id,
          projectID,
          userID,
          commitSha: current.commitSha,
          modelId: settings.projectEffective.planning.modelId,
          automatic,
          previous: state.generation,
        });
        const [saved] = await db
          .update(projectTable)
          .set({
            knowledgeState: expression`jsonb_set(COALESCE(${projectTable.knowledgeState}, '{}'::jsonb), ARRAY['generation'], ${JSON.stringify(nextEntry)}::text::jsonb, true)`,
          })
          .where(
            and(
              eq(projectTable.id, projectID),
              expression`(${projectTable.knowledgeState}->'generation'->>'id') IS NOT DISTINCT FROM ${state.generation?.id ?? null}`,
            ),
          )
          .returning({ id: projectTable.id });
        if (!saved) return undefined;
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
            projectID === undefined || projectID === null
              ? undefined
              : eq(projectTable.id, projectID),
            expression`${projectTable.knowledgeState}->'generation' IS NOT NULL`,
          ),
        )
        .orderBy(asc(projectTable.id));
      let worked = false;
      await runBounded(projects, 6, async (project) => {
        if (!project.userId) return;
        const state = parseKnowledgeState(project.knowledgeState);
        if (state.generation?.state === "pending" || state.generation?.state === "running") return;
        try {
          const forgeRepo = kabiroForgeSource(project.repositoryUrl, apiURL, owner, publicURL);
          const branch = await repositoryReader.getDefaultBranch(forgeRepo);
          recordObservedBranch(repositoryReader, forgeRepo, branch);
          if (branch.name !== project.defaultBranch) return;
          if (
            state.generation?.sourceCommitSha === branch.headSha ||
            state.lastSucceededCommitSha === branch.headSha
          )
            return;
          const beforeId = state.generation?.id;
          const after = await this.generate(project.id, project.userId, true, branch.headSha);
          if (after && after.id !== beforeId) worked = true;
        } catch {
          /* A repository/access failure is retried on the next bounded reconciliation. */
        }
      });
      return worked;
    },
    async generation(projectID: string) {
      const latest = (await readProjectKnowledgeState(database.db, projectID)).generation;
      if (!latest) return null;
      return {
        id: latest.id,
        state: latest.state,
        pageCount: latest.pageCount,
        failure: latest.failure,
        createdAt: latest.createdAt,
        completedAt: latest.completedAt,
        progress: latest.progress,
      };
    },
  };
}

export function createKnowledgeService(options: {
  controller: Pick<
    ReturnType<typeof createKnowledgeController>,
    "generation" | "generate" | "edit" | "archive" | "sources" | "search" | "documents" | "document"
  >;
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
    save: async (userID: string, pageID: string, input: z.input<typeof knowledgeEditInput>) =>
      knowledgeSaveSchema.parse(
        await controller.edit(pageID, knowledgeEditInput.parse(input), userID),
      ),
    archive: async (userID: string, pageID: string, expectedVersion: number) => {
      await controller.archive(pageID, expectedVersion, userID);
    },
    sources: async (userID: string, pageID: string) =>
      knowledgeSourcesSchema.parse(await controller.sources(pageID, userID)),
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
