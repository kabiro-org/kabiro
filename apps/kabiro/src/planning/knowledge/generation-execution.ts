import { and, asc, eq, sql as expression, inArray, isNull, or } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { DbExecutor } from "#db/client";
import { knowledgePage as KP, project as P } from "#db/schema";
import {
  mergeGeneratedDocument,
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
  readProjectKnowledgeState,
  writeWikiGenerationIn,
} from "./repository-source";

export type ModelConnectionsController = Pick<
  ReturnType<typeof createModelConnections>,
  "reference" | "resolve"
>;
export type WikiGenerationDeps = {
  database: KnowledgeDatabase;
  repository: KnowledgeRepository;
  models: ReturnType<typeof createModelSettingsController>;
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
  output: WikiGenerationOutput;
  complete: boolean;
};

const pageSnapshotsIn = (db: DbExecutor, projectID: string): Promise<WikiPageSnapshot[]> =>
  db
    .select({
      id: KP.id,
      slug: KP.slug,
      title: KP.title,
      body: KP.currentBody,
      version: KP.version,
      parentId: KP.parentId,
      state: KP.state,
      citations: KP.citations,
    })
    .from(KP)
    .where(eq(KP.projectId, projectID))
    .orderBy(asc(KP.sortOrder), asc(KP.id));

async function updatePublishedPageIn(
  db: DbExecutor,
  { commitSha, userID }: PublishInput,
  page: PublishInput["output"]["pages"][number],
  prev: { id: string; title: string; body: string; generatedBody: string },
  citations: Array<{ path: string; commitSha: string }>,
): Promise<string | undefined> {
  const merged = mergeGeneratedDocument(prev.generatedBody, prev.body, page.body);
  if (merged.conflict)
    throw new WikiGenerationError("conflict", "Wiki generation overlaps human text edits");
  const icon = page.icon && page.icon !== "knowledge" ? page.icon : null;
  if (prev.title === page.title && prev.body === merged.body) {
    if (icon) {
      const defaultIcon = or(isNull(KP.icon), eq(KP.icon, "knowledge"));
      await db
        .update(KP)
        .set({ icon })
        .where(and(eq(KP.id, prev.id), defaultIcon));
    }
    return undefined;
  }
  const iconSql = icon
    ? {
        icon: expression<
          typeof KP.$inferInsert.icon
        >`CASE WHEN ${KP.icon} IS NULL OR ${KP.icon} = 'knowledge' THEN ${icon} ELSE ${KP.icon} END`,
      }
    : {};
  await db
    .update(KP)
    .set({
      title: page.title,
      version: expression`${KP.version} + 1`,
      currentBody: merged.body,
      generatedBody: merged.generatedBody,
      sourceCommitSha: commitSha,
      citations,
      ...iconSql,
      updatedAt: new Date(),
      updatedBy: userID,
    })
    .where(eq(KP.id, prev.id));
  return merged.body;
}

async function upsertPublishedPagesIn(db: DbExecutor, input: PublishInput): Promise<number> {
  const { projectID, userID, commitSha, output } = input;
  const cols = {
    id: KP.id,
    slug: KP.slug,
    title: KP.title,
    body: KP.currentBody,
    generatedBody: KP.generatedBody,
  };
  const existing = await db
    .select(cols)
    .from(KP)
    .where(eq(KP.projectId, projectID))
    .orderBy(asc(KP.id));
  const byId = new Map(existing.map((r) => [r.id, r]));
  const pageIds = new Map(existing.map((r) => [r.slug, r.id]));
  for (const p of output.pages) if (!p.id) pageIds.set(p.slug, crypto.randomUUID());
  const idOf = (slug: string) => {
    const id = pageIds.get(slug);
    if (!id) throw new Error("Wiki page identity is missing");
    return id;
  };
  let published = 0;
  for (const [index, page] of output.pages.entries()) {
    const citations = page.sources.map((path) => ({ path, commitSha }));
    let writtenBody: string | undefined;
    if (page.id) {
      const prev = byId.get(page.id);
      if (!prev) throw new Error("Wiki page identity is missing");
      writtenBody = await updatePublishedPageIn(db, input, page, prev, citations);
      if (writtenBody === undefined) continue;
    } else {
      await db.insert(KP).values({
        id: idOf(page.slug),
        projectId: projectID,
        slug: page.slug,
        title: page.title,
        currentBody: page.body,
        generatedBody: page.body,
        sourceCommitSha: commitSha,
        citations,
        createdBy: userID,
        updatedBy: userID,
        sortOrder: existing.length + index,
        icon: page.icon ?? "knowledge",
      });
      writtenBody = page.body;
    }
    await bindAttachmentReferencesIn(db, {
      projectId: projectID,
      actorId: userID,
      content: writtenBody,
      shared: true,
    });
    published++;
  }
  for (const p of output.pages)
    if (!p.id && p.parentSlug)
      await db
        .update(KP)
        .set({ parentId: idOf(p.parentSlug) })
        .where(eq(KP.id, idOf(p.slug)));
  return published;
}

async function updateGenerationIn<T = void>(
  tx: DbExecutor,
  projectID: string,
  generationID: string,
  opts: {
    states: readonly ("pending" | "running")[];
    attemptId?: string | undefined;
    beforeWrite?: (cur: KnowledgeGenerationRecord) => Promise<T>;
    patch: (
      cur: KnowledgeGenerationRecord,
      now: string,
      extra: T,
    ) => Partial<KnowledgeGenerationRecord>;
    lastSucceededCommitSha?: ((cur: KnowledgeGenerationRecord) => string | undefined) | undefined;
  },
) {
  const { generation: cur } = await readProjectKnowledgeState(tx, projectID);
  if (
    !cur ||
    cur.id !== generationID ||
    !opts.states.includes(cur.state as "pending" | "running") ||
    (opts.attemptId !== undefined && cur.attemptId !== opts.attemptId)
  )
    return undefined;
  const extra = opts.beforeWrite ? await opts.beforeWrite(cur) : (undefined as T);
  const now = new Date().toISOString();
  const next: KnowledgeGenerationRecord = {
    ...cur,
    ...opts.patch(cur, now, extra),
    updatedAt: now,
  };
  const lastSha = opts.lastSucceededCommitSha?.(cur);
  const ok = await writeWikiGenerationIn(tx, projectID, next, {
    where: and(
      eq(P.wikiGenerationId, generationID),
      inArray(P.wikiGenerationState, [...opts.states]),
    ),
    ...(lastSha !== undefined && { lastSucceededCommitSha: lastSha }),
    notifyLifecycle: next.state === "failed" || next.state === "succeeded",
  });
  return ok ? next : undefined;
}

export async function publishWikiPackage(database: KnowledgeDatabase, input: PublishInput) {
  return database.db.transaction(async (tx) => {
    await projectAuthorityIn(tx, input.userID, input.projectID);
    const updated = await updateGenerationIn(tx, input.projectID, input.generationID, {
      states: ["running"],
      attemptId: input.attemptID,
      beforeWrite: () => upsertPublishedPagesIn(tx, input),
      patch: (cur, now, count) => ({
        pageCount: (cur.pageCount ?? 0) + count,
        progress:
          input.complete && cur.progress
            ? {
                ...cur.progress,
                phase: "done",
                topicsDone: cur.progress.topicsTotal,
                currentTopic: null,
              }
            : cur.progress,
        state: input.complete ? "succeeded" : cur.state,
        completedAt: input.complete ? now : cur.completedAt,
      }),
      lastSucceededCommitSha: input.complete ? (cur) => cur.sourceCommitSha : undefined,
    });
    if (!updated) throw new Error("Wiki execution no longer owns publication");
    return pageSnapshotsIn(tx, input.projectID);
  });
}

export async function executeWikiGeneration(deps: WikiGenerationDeps, generationID: string) {
  const { database, repository, models, generationAgent, signal } = deps;
  const modelConnections = deps.modelConnections ?? createDefaultModelConnections(database);
  const attemptId = crypto.randomUUID();
  let failureCode: WikiFailureCode = "auth-or-model";
  let projectID: string | undefined;

  const patch = (
    fn: (cur: KnowledgeGenerationRecord, now: string) => Partial<KnowledgeGenerationRecord>,
    states: readonly ("pending" | "running")[] = ["running"],
    requireAttempt = true,
  ) =>
    projectID
      ? database.db.transaction((tx) =>
          updateGenerationIn(tx, projectID as string, generationID, {
            states,
            ...(requireAttempt && { attemptId }),
            patch: fn,
          }),
        )
      : Promise.resolve(undefined);

  try {
    const [owner] = await database.db
      .select({ id: P.id })
      .from(P)
      .where(
        and(
          eq(P.wikiGenerationId, generationID),
          inArray(P.wikiGenerationState, ["pending", "running"]),
        ),
      )
      .limit(1);
    if (!owner) return;
    projectID = owner.id;
    const initProgress = {
      phase: "planning" as const,
      topicsTotal: 0,
      topicsDone: 0,
      currentTopic: null,
    };
    const claimed = await patch(
      () => ({ state: "running", failure: null, attemptId, progress: initProgress }),
      ["pending", "running"],
      false,
    );
    if (!claimed) return;
    signal.throwIfAborted();
    await database.db.transaction((tx) => projectAuthorityIn(tx, claimed.createdBy, owner.id));
    const settings = await models.getInherited(owner.id, claimed.createdBy);
    const modelId = claimed.modelId ?? settings.projectEffective.planning.modelId;
    if (!settings.system.models.includes(modelId))
      throw new Error("Wiki model is no longer approved");
    const ref =
      claimed.modelConnectionId && claimed.modelConnectionVersion
        ? { connectionID: claimed.modelConnectionId, version: claimed.modelConnectionVersion }
        : await modelConnections.reference("planning", database.db);
    const owned = await patch(() => ({ modelId, modelConnectionId: ref?.connectionID ?? null }));
    if (!owned || owned.sourceCommitSha !== claimed.sourceCommitSha)
      throw new Error("Wiki execution no longer owns analysis");
    const connection = ref
      ? await modelConnections.resolve(ref.connectionID)
      : installationPlanningConnection();
    signal.throwIfAborted();
    failureCode = "source";
    const pages = await pageSnapshotsIn(database.db, owner.id);
    const bundle = await repository.sourceBundle(owner.id, claimed.sourceCommitSha, pages);
    const basePkg = {
      generationID,
      attemptID: attemptId,
      projectID: owner.id,
      userID: claimed.createdBy,
      commitSha: claimed.sourceCommitSha,
    };
    const publishPkg = (output: WikiGenerationOutput, complete: boolean) =>
      publishWikiPackage(database, { ...basePkg, output, complete });
    failureCode = "failed";
    const output = await generationAgent({
      runId: `wiki:${generationID}:${attemptId}`,
      name: bundle.project.name,
      actorTemplatePath: bundle.project.actorTemplatePath,
      commit: claimed.sourceCommitSha,
      modelId,
      connection,
      pages,
      inventory: bundle.candidates,
      changedPaths: bundle.changedPaths,
      sources: bundle.sources,
      readFiles: bundle.readFiles,
      signal,
      progress: async (progress: WikiGenerationProgress) => {
        try {
          await patch(() => ({ progress }));
        } catch {
          console.error("[kabiro] Wiki progress could not be recorded");
        }
      },
      usageSink: (callID) =>
        recordedModelUsage(database, {
          id: `wiki:${generationID}:${attemptId}:${callID}`,
          projectID: owner.id,
          userID: claimed.automatic ? null : claimed.createdBy,
          purpose: "wiki",
          provider: connection.provider ?? "openai",
          model: modelId,
        }),
      publish: async (out) => {
        signal.throwIfAborted();
        pages.splice(0, pages.length, ...(await publishPkg(out, false)));
        return pages;
      },
    });
    failureCode = "source";
    await repository.verifyHead(
      bundle.project.repository,
      claimed.sourceCommitSha,
      "Default branch changed during Wiki update. A fresh update will follow.",
    );
    failureCode = "failed";
    await publishPkg(output, true);
  } catch (cause) {
    console.error("[kabiro] Wiki generation failed", {
      projectID,
      generationID,
      failureCode,
      error: cause instanceof Error ? cause.message : String(cause),
    });
    failureCode = wikiGenerationFailureCode(cause, failureCode);
    await patch(
      (_cur, now) => ({ state: "failed", failure: failureCode, completedAt: now }),
      ["pending", "running"],
    );
  }
}
