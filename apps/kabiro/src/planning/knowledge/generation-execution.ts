import { and, asc, eq, sql as expression, isNull, or } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { DbExecutor } from "#db/client";
import { knowledgePage, project } from "#db/schema";
import {
  mergeGeneratedDocument,
  validateWikiGeneration,
  type WikiGenerationOutput,
  type WikiGenerationProgress,
  type WikiPageSnapshot,
} from "#domain/knowledge";
import {
  createDefaultModelConnections,
  type createModelConnections,
  type createModelSettingsController,
  installationPlanningConnection,
} from "../../agents/models/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { recordedModelUsage } from "../../platform/usage/api";
import type { WikiFailureCode } from "./contracts";
import {
  type generateWiki,
  WikiGenerationError,
  type WikiGenerationInput,
  wikiGenerationFailureCode,
} from "./generation-workflow";
import {
  type KnowledgeDatabase,
  type KnowledgeGenerationRecord,
  type KnowledgeRepository,
  mutateProjectKnowledgeState,
  readProjectKnowledgeState,
} from "./repository-source";

export type ModelSettingsController = ReturnType<typeof createModelSettingsController>;
export type ModelConnectionsController = Pick<
  ReturnType<typeof createModelConnections>,
  "reference" | "resolve"
>;
export type WikiGenerationDeps = {
  database: KnowledgeDatabase;
  repository: KnowledgeRepository;
  models: ModelSettingsController;
  modelConnections?: ModelConnectionsController;
  generationAgent: (input: WikiGenerationInput) => ReturnType<typeof generateWiki>;
  signal: AbortSignal;
};

type PublishInput = {
  generationID: string;
  attemptID: string;
  projectID: string;
  userID: string;
  commitSha: string;
  pages?: WikiPageSnapshot[];
  output: WikiGenerationOutput;
  complete: boolean;
};

const isRunningGen = (e: KnowledgeGenerationRecord, genID: string, attemptID: string) =>
  e.id === genID && e.attemptId === attemptID && e.state === "running";

const pageSnapshotsIn = (db: DbExecutor, projectID: string): Promise<WikiPageSnapshot[]> =>
  db
    .select({
      id: knowledgePage.id,
      slug: knowledgePage.slug,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      version: knowledgePage.version,
      revisionId: knowledgePage.currentRevisionId,
      parentId: knowledgePage.parentId,
      state: knowledgePage.state,
      citations: knowledgePage.citations,
    })
    .from(knowledgePage)
    .where(eq(knowledgePage.projectId, projectID))
    .orderBy(asc(knowledgePage.sortOrder), asc(knowledgePage.id));

const bindWikiAttachments = (db: DbExecutor, input: PublishInput, content: string) =>
  bindAttachmentReferencesIn(db, {
    projectId: input.projectID,
    actorId: input.userID,
    content,
    shared: true,
  });

async function resolveGenerationConnection(
  database: KnowledgeDatabase,
  models: ModelSettingsController,
  generationID: string,
  attemptId: string,
  generation: { projectID: string; userID: string; modelId: string | null },
  modelConnections: ModelConnectionsController = createDefaultModelConnections(database),
) {
  const settings = await models.getInherited(generation.projectID, generation.userID);
  const modelId = generation.modelId ?? settings.projectEffective.planning.modelId;
  if (!settings.system.models.includes(modelId))
    throw new Error("Wiki model is no longer approved");
  const ref = await mutateProjectKnowledgeState(
    database,
    generation.projectID,
    async (state, tx) => {
      const cur = state.generation;
      if (!cur || cur.id !== generationID || cur.attemptId !== attemptId)
        throw new Error("Wiki execution changed");
      const pinned =
        cur.modelConnectionId && cur.modelConnectionVersion
          ? { connectionID: cur.modelConnectionId, version: cur.modelConnectionVersion }
          : await modelConnections.reference("planning", tx);
      return {
        state: {
          ...state,
          generation: {
            ...cur,
            modelId,
            modelConnectionId: pinned?.connectionID ?? null,
            modelConnectionVersion: pinned?.version ?? null,
            updatedAt: new Date().toISOString(),
          },
        },
        result: pinned,
      };
    },
  );
  return {
    modelId,
    connection: ref
      ? await modelConnections.resolve(ref.connectionID, ref.version)
      : installationPlanningConnection(),
  };
}

async function updatePublishedPageIn(
  db: DbExecutor,
  input: PublishInput,
  page: PublishInput["output"]["pages"][number],
  prev: { id: string; title: string; body: string; generatedBody: string },
  citations: Array<{ path: string; commitSha: string }>,
) {
  const merged = mergeGeneratedDocument(prev.generatedBody, prev.body, page.body);
  if (merged.conflict)
    throw new WikiGenerationError("conflict", "Wiki generation overlaps human text edits");
  const icon = page.icon && page.icon !== "knowledge" ? page.icon : null;
  if (prev.title === page.title && prev.body === merged.body) {
    if (icon)
      await db
        .update(knowledgePage)
        .set({ icon })
        .where(
          and(
            eq(knowledgePage.id, prev.id),
            or(isNull(knowledgePage.icon), eq(knowledgePage.icon, "knowledge")),
          ),
        );
    return undefined;
  }
  const revisionID = crypto.randomUUID();
  await db
    .update(knowledgePage)
    .set({
      title: page.title,
      version: expression`${knowledgePage.version} + 1`,
      currentRevisionId: revisionID,
      currentBody: merged.body,
      generatedBody: merged.generatedBody,
      sourceCommitSha: input.commitSha,
      citations,
      ...(icon
        ? {
            icon: expression<
              typeof knowledgePage.$inferInsert.icon
            >`CASE WHEN ${knowledgePage.icon} IS NULL OR ${knowledgePage.icon} = 'knowledge' THEN ${icon} ELSE ${knowledgePage.icon} END`,
          }
        : {}),
      updatedAt: new Date(),
      updatedBy: input.userID,
    })
    .where(eq(knowledgePage.id, prev.id));
  await bindWikiAttachments(db, input, merged.body);
  return revisionID;
}

async function upsertPublishedPagesIn(db: DbExecutor, input: PublishInput): Promise<string[]> {
  const existing = await db
    .select({
      id: knowledgePage.id,
      slug: knowledgePage.slug,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      generatedBody: knowledgePage.generatedBody,
    })
    .from(knowledgePage)
    .where(eq(knowledgePage.projectId, input.projectID))
    .orderBy(asc(knowledgePage.id));
  const byId = new Map(existing.map((r) => [r.id, r]));
  const pageIds = new Map(existing.map((r) => [r.slug, r.id]));
  for (const p of input.output.pages) if (!p.id) pageIds.set(p.slug, crypto.randomUUID());
  const identity = (slug: string) => {
    const id = pageIds.get(slug);
    if (!id) throw new Error("Wiki page identity is missing");
    return id;
  };
  const revIds: string[] = [];
  for (const [index, page] of input.output.pages.entries()) {
    const citations = page.sources.map((path) => ({ path, commitSha: input.commitSha }));
    if (page.id) {
      const prev = byId.get(page.id);
      if (!prev) throw new Error("Wiki page identity is missing");
      const revId = await updatePublishedPageIn(db, input, page, prev, citations);
      if (revId) revIds.push(revId);
      continue;
    }
    const revisionID = crypto.randomUUID();
    await db.insert(knowledgePage).values({
      id: identity(page.slug),
      projectId: input.projectID,
      slug: page.slug,
      title: page.title,
      currentRevisionId: revisionID,
      currentBody: page.body,
      generatedBody: page.body,
      sourceCommitSha: input.commitSha,
      citations,
      createdBy: input.userID,
      updatedBy: input.userID,
      sortOrder: existing.length + index,
      icon: page.icon ?? "knowledge",
    });
    await bindWikiAttachments(db, input, page.body);
    revIds.push(revisionID);
  }
  for (const page of input.output.pages)
    if (!page.id && page.parentSlug)
      await db
        .update(knowledgePage)
        .set({ parentId: identity(page.parentSlug) })
        .where(eq(knowledgePage.id, identity(page.slug)));
  return revIds;
}

export async function publishWikiPackage(database: KnowledgeDatabase, input: PublishInput) {
  return database.db.transaction(async (tx) => {
    await projectAuthorityIn(tx, input.userID, input.projectID);
    const published = await mutateProjectKnowledgeState(
      database,
      input.projectID,
      async (state, db) => {
        const activeGen = state.generation;
        if (!activeGen || !isRunningGen(activeGen, input.generationID, input.attemptID))
          throw new Error("Wiki execution no longer owns publication");
        const revIds = await upsertPublishedPagesIn(db, input);
        const now = new Date().toISOString();
        return {
          state: {
            ...state,
            lastSucceededCommitSha: input.complete
              ? activeGen.sourceCommitSha
              : state.lastSucceededCommitSha,
            generation: {
              ...activeGen,
              pageCount: (activeGen.pageCount ?? 0) + revIds.length,
              progress:
                input.complete && activeGen.progress
                  ? {
                      ...activeGen.progress,
                      phase: "done",
                      topicsDone: activeGen.progress.topicsTotal,
                      currentTopic: null,
                    }
                  : activeGen.progress,
              updatedAt: now,
              state: input.complete ? ("succeeded" as const) : activeGen.state,
              completedAt: input.complete ? now : activeGen.completedAt,
            },
          },
          result: true,
        };
      },
      { tx },
    );
    if (!published) throw new Error("Wiki execution no longer owns publication");
    return pageSnapshotsIn(tx, input.projectID);
  });
}

function updateCurrentGeneration<T = undefined>(
  database: KnowledgeDatabase,
  projectID: string,
  generationID: string,
  match: { states: readonly string[]; attemptId?: string },
  patch: (
    now: string,
  ) => Partial<
    Pick<KnowledgeGenerationRecord, "state" | "failure" | "attemptId" | "progress" | "completedAt">
  >,
  extract?: (entry: KnowledgeGenerationRecord) => T,
) {
  return mutateProjectKnowledgeState(database, projectID, (state) => {
    const target = state.generation;
    if (
      !target ||
      target.id !== generationID ||
      !match.states.includes(target.state) ||
      (match.attemptId !== undefined && target.attemptId !== match.attemptId)
    )
      return { skip: true, result: undefined as T };
    const now = new Date().toISOString();
    return {
      state: { ...state, generation: { ...target, ...patch(now), updatedAt: now } },
      result: (extract ? extract(target) : undefined) as T,
    };
  });
}

export async function executeWikiGeneration(deps: WikiGenerationDeps, generationID: string) {
  const { database, repository, models, modelConnections, generationAgent, signal } = deps;
  const attemptId = crypto.randomUUID();
  let failureCode: WikiFailureCode = "auth-or-model";
  let claimedProjectID: string | undefined;
  try {
    const [owner] = await database.db
      .select({ id: project.id })
      .from(project)
      .where(
        expression`${project.knowledgeState}->'generation'->>'id' = ${generationID} AND ${project.knowledgeState}->'generation'->>'state' IN ('pending', 'running')`,
      )
      .limit(1);
    if (!owner) return;
    claimedProjectID = owner.id;
    const generation = await updateCurrentGeneration(
      database,
      owner.id,
      generationID,
      { states: ["pending", "running"] },
      () => ({
        state: "running",
        failure: null,
        attemptId,
        progress: { phase: "planning", topicsTotal: 0, topicsDone: 0, currentTopic: null },
      }),
      (target) => ({
        projectID: owner.id,
        commitSha: target.sourceCommitSha,
        userID: target.createdBy,
        automatic: Boolean(target.automatic),
        modelId: target.modelId,
      }),
    );
    if (!generation) return;
    signal.throwIfAborted();
    await database.db.transaction((tx) =>
      projectAuthorityIn(tx, generation.userID, generation.projectID),
    );
    const { modelId, connection } = await resolveGenerationConnection(
      database,
      models,
      generationID,
      attemptId,
      generation,
      modelConnections,
    );
    signal.throwIfAborted();
    failureCode = "source";
    const pages = await pageSnapshotsIn(database.db, generation.projectID);
    const { generation: curGen } = await readProjectKnowledgeState(
      database.db,
      generation.projectID,
    );
    if (
      !curGen ||
      !isRunningGen(curGen, generationID, attemptId) ||
      curGen.sourceCommitSha !== generation.commitSha
    )
      throw new Error("Wiki execution no longer owns analysis");
    const completedPageIDs = curGen.pageCount
      ? (
          await database.db
            .select({ id: knowledgePage.id })
            .from(knowledgePage)
            .where(
              and(
                eq(knowledgePage.projectId, generation.projectID),
                eq(knowledgePage.state, "active"),
                eq(knowledgePage.sourceCommitSha, generation.commitSha),
              ),
            )
            .orderBy(asc(knowledgePage.id))
        ).map((p) => p.id)
      : [];
    const bundle = await repository.sourceBundle(generation.projectID, generation.commitSha, pages);
    const publishPkg = (out: WikiGenerationOutput, complete: boolean) =>
      publishWikiPackage(database, {
        generationID,
        attemptID: attemptId,
        ...generation,
        pages,
        output: out,
        complete,
      });
    failureCode = "failed";
    const output = await generationAgent({
      runId: `wiki:${generationID}:${attemptId}`,
      name: bundle.project.name,
      actorTemplatePath: bundle.project.actorTemplatePath,
      commit: generation.commitSha,
      modelId,
      connection,
      pages,
      completedPageIDs,
      inventory: bundle.candidates,
      changedPaths: bundle.changedPaths,
      sources: bundle.sources,
      readFiles: bundle.readFiles,
      signal,
      progress: async (progress: WikiGenerationProgress) => {
        try {
          await updateCurrentGeneration(
            database,
            generation.projectID,
            generationID,
            { states: ["running"], attemptId },
            () => ({ progress }),
          );
        } catch {
          console.error("[kabiro] Wiki progress could not be recorded");
        }
      },
      usageSink: (callID) =>
        recordedModelUsage(database, {
          id: `wiki:${generationID}:${attemptId}:${callID}`,
          projectID: generation.projectID,
          userID: generation.automatic ? null : generation.userID,
          purpose: "wiki",
          provider: connection.provider ?? "openai",
          model: modelId,
        }),
      publish: async (out) => {
        signal.throwIfAborted();
        validateWikiGeneration(out, pages, bundle.readPaths());
        pages.splice(0, pages.length, ...(await publishPkg(out, false)));
        return pages;
      },
    });
    if (output.pages.length > 0) validateWikiGeneration(output, pages, bundle.readPaths());
    failureCode = "source";
    await repository.verifyHead(
      bundle.project.repository,
      generation.commitSha,
      "Default branch changed during Wiki update. A fresh update will follow.",
    );
    failureCode = "failed";
    await publishPkg(output, true);
  } catch (cause) {
    failureCode = wikiGenerationFailureCode(cause, failureCode);
    if (!claimedProjectID) return;
    await updateCurrentGeneration(
      database,
      claimedProjectID,
      generationID,
      { states: ["pending", "running"], attemptId },
      (now) => ({ state: "failed", failure: failureCode, completedAt: now }),
    );
  }
}
