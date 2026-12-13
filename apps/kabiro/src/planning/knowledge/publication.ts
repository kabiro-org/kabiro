import { and, asc, eq, sql as expression, inArray, isNull, or } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type KnowledgeRevisionRecord, knowledgePage, project } from "#db/schema";
import {
  mergeGeneratedDocument,
  type WikiGenerationOutput,
  type WikiPageSnapshot,
} from "#domain/knowledge";
import {
  createModelConnections,
  type createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../../agents/models/api";
import { installationPlanningConnection } from "../../agents/models/resolver";
import { projectAuthorityIn } from "../../platform/access/authority";
import { readTextBlob, storeTextBlob } from "../../platform/storage/objects";
import { appendKnowledgeRevision, readKnowledgeRevisions, storeKnowledgeRevisions } from "./edit";
import { WikiHumanEditConflict } from "./generation-failure";
import {
  type KnowledgeDatabase,
  type KnowledgeGenerationRecord,
  parseKnowledgeState,
  pruneKnowledgeState,
  readProjectKnowledgeState,
  settleWikiSetupReadiness,
} from "./repository-source";

export type ModelSettingsController = ReturnType<typeof createModelSettingsController>;

export async function completedPublications(
  database: KnowledgeDatabase,
  generationID: string,
  attemptID: string,
  projectID: string,
  commitSha: string,
) {
  const db = database.db;
  const { generations } = await readProjectKnowledgeState(db, projectID);
  const currentIndex = generations.findIndex(
    (entry) =>
      entry.id === generationID &&
      entry.attemptId === attemptID &&
      entry.state === "running" &&
      entry.sourceCommitSha === commitSha,
  );
  const current = currentIndex >= 0 ? generations[currentIndex] : undefined;
  if (!current) throw new Error("Wiki execution no longer owns analysis");
  const currentTime = Date.parse(current.createdAt) || 0;
  let previous: KnowledgeGenerationRecord | undefined;
  let previousTime = -Infinity;
  for (let index = 0; index < generations.length; index++) {
    const candidate = generations[index];
    if (!candidate || candidate.id === generationID) continue;
    const candidateTime = Date.parse(candidate.createdAt) || 0;
    if (candidateTime > currentTime) continue;
    if (candidateTime === currentTime && index > currentIndex) continue;
    if (!previous || candidateTime >= previousTime) {
      previous = candidate;
      previousTime = candidateTime;
    }
  }
  if (
    !(current.pageCount ?? 0) &&
    !(
      previous?.state === "failed" &&
      previous.sourceCommitSha === commitSha &&
      Number(previous.pageCount) > 0
    )
  )
    return [];
  const candidates = await db
    .select({ id: knowledgePage.id, revisions: knowledgePage.revisions })
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, projectID),
        eq(knowledgePage.state, "active"),
        eq(knowledgePage.sourceCommitSha, commitSha),
      ),
    )
    .orderBy(asc(knowledgePage.id));
  const decoded = await Promise.all(
    candidates.map(async (page) => ({
      id: page.id,
      revisions: await readKnowledgeRevisions(page.revisions),
    })),
  );
  return decoded
    .filter((page) =>
      page.revisions.some((rev) => rev.kind === "generated" && rev.sourceCommitSha === commitSha),
    )
    .map((page) => page.id);
}

export async function resolveGenerationConnection(
  database: KnowledgeDatabase,
  models: ModelSettingsController,
  generationID: string,
  attemptId: string,
  generation: { projectID: string; userID: string; modelId: string | null },
) {
  const modelConnections = createModelConnections(
    database,
    createOpenBaoModelSecrets(),
    kabiroSigningSecret(),
    process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
      ?.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean) ?? [],
  );
  const settings = await models.getInherited(generation.projectID, generation.userID);
  const modelId = generation.modelId ?? settings.projectEffective.planning.modelId;
  if (!settings.projectEffective.planning.models.includes(modelId))
    throw new Error("Wiki model is no longer approved");
  const reference = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [row] = await db
      .select({ knowledgeState: project.knowledgeState })
      .from(project)
      .where(eq(project.id, generation.projectID))
      .for("no key update");
    const state = parseKnowledgeState(row?.knowledgeState);
    const current = state.generations.find(
      (entry) => entry.id === generationID && entry.attemptId === attemptId,
    );
    if (!current) throw new Error("Wiki execution changed");
    const pinned =
      current.modelConnectionId && current.modelConnectionVersion
        ? { connectionID: current.modelConnectionId, version: current.modelConnectionVersion }
        : await modelConnections.reference("planning", sql);
    const now = new Date().toISOString();
    const nextState = {
      ...state,
      generations: state.generations.map((entry) =>
        entry.id === generationID && entry.attemptId === attemptId
          ? {
              ...entry,
              modelId,
              modelConnectionId: pinned?.connectionID ?? null,
              modelConnectionVersion: pinned?.version ?? null,
              updatedAt: now,
            }
          : entry,
      ),
    };
    await db
      .update(project)
      .set({ knowledgeState: pruneKnowledgeState(nextState) })
      .where(eq(project.id, generation.projectID));
    await notifyInvalidation(db, { projectId: generation.projectID, scope: "knowledge" });
    return pinned;
  });
  const connection = reference
    ? await modelConnections.resolve(reference.connectionID, reference.version)
    : installationPlanningConnection();
  return { modelId, connection };
}

export class WikiPublicationConflict extends Error {}

export type WikiPublicationSnapshot = WikiPageSnapshot & { generatedBody: string };

type PreparedPageBlobs =
  | {
      conflict: true;
      expectedVersion: number;
      expectedRevisionId: string | null;
    }
  | {
      conflict: false;
      unchanged: true;
      expectedVersion: number;
      expectedRevisionId: string | null;
    }
  | {
      conflict: false;
      unchanged: false;
      revisionID: string;
      mergedBody: string;
      storedGeneratedBody: string;
      storedRevisions: KnowledgeRevisionRecord[];
      expectedVersion?: number;
      expectedRevisionId?: string | null;
    };

function preparedPageKey(page: Pick<WikiGenerationOutput["pages"][number], "id" | "slug">) {
  return page.id ? `id:${page.id}` : `slug:${page.slug}`;
}

function selectRawPublicationSnapshotsIn(
  db: Pick<ReturnType<typeof createDatabase>["db"], "select">,
  projectID: string,
): Promise<WikiPublicationSnapshot[]> {
  return db
    .select({
      id: knowledgePage.id,
      slug: knowledgePage.slug,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      generatedBody: knowledgePage.generatedBody,
      version: knowledgePage.version,
      revisionId: knowledgePage.currentRevisionId,
      parentId: knowledgePage.parentId,
      state: knowledgePage.state,
      citations: knowledgePage.citations,
    })
    .from(knowledgePage)
    .where(eq(knowledgePage.projectId, projectID))
    .orderBy(asc(knowledgePage.sortOrder), asc(knowledgePage.id));
}

function decodePublicationSnapshots(
  rows: readonly WikiPublicationSnapshot[],
  read: (stored: string) => Promise<string> = readTextBlob,
): Promise<WikiPublicationSnapshot[]> {
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      generatedBody: await read(row.generatedBody),
    })),
  );
}

export async function wikiPublicationSnapshotsIn(
  db: Pick<ReturnType<typeof createDatabase>["db"], "select">,
  projectID: string,
): Promise<WikiPublicationSnapshot[]> {
  return decodePublicationSnapshots(await selectRawPublicationSnapshotsIn(db, projectID));
}

function mergePublicationPage(
  previous: Pick<WikiPublicationSnapshot, "body" | "generatedBody"> | undefined,
  body: string,
) {
  const merged = previous
    ? mergeGeneratedDocument(previous.generatedBody, previous.body, body)
    : { body, generatedBody: body, conflict: false };
  if (merged.conflict) throw new WikiHumanEditConflict();
  return merged;
}

export function prepareWikiPublication(
  pages: readonly WikiPublicationSnapshot[],
  output: WikiGenerationOutput,
): WikiGenerationOutput {
  return {
    pages: output.pages.map((page) => ({
      ...page,
      body: mergePublicationPage(
        pages.find((current) => current.id === page.id),
        page.body,
      ).body,
    })),
  };
}

type PublishInput = {
  generationID: string;
  attemptID: string;
  projectID: string;
  userID: string;
  commitSha: string;
  pages: WikiPageSnapshot[];
  output: WikiGenerationOutput;
  complete: boolean;
};

type LockedWikiPage = {
  id: string;
  version: number;
  revisionId: string | null;
  state: string;
};

function hasLockedSnapshotMismatch(
  locked: readonly LockedWikiPage[],
  expected: readonly WikiPageSnapshot[],
): boolean {
  if (locked.length !== expected.length) return true;
  return locked.some(
    (page) =>
      !expected.some(
        (before) =>
          before.id === page.id &&
          before.version === page.version &&
          before.revisionId === page.revisionId &&
          before.state === page.state,
      ),
  );
}

async function preparePageBlobs(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
): Promise<{
  prepared: Map<string, PreparedPageBlobs>;
  decodedBodies: Map<string, string>;
}> {
  const referencedIds = [
    ...new Set(input.output.pages.map((page) => page.id).filter((id): id is string => Boolean(id))),
  ];
  const existing = await database.client.begin(async (transaction) => {
    await projectAuthorityIn(transaction, input.userID, input.projectID);
    if (!referencedIds.length) return [];
    return drizzleTransaction(transaction)
      .select({
        id: knowledgePage.id,
        version: knowledgePage.version,
        revisionId: knowledgePage.currentRevisionId,
        body: knowledgePage.currentBody,
        generatedBody: knowledgePage.generatedBody,
        revisions: knowledgePage.revisions,
      })
      .from(knowledgePage)
      .where(
        and(eq(knowledgePage.projectId, input.projectID), inArray(knowledgePage.id, referencedIds)),
      );
  });
  const byId = new Map(existing.map((row) => [row.id, row]));
  const snapshotById = new Map(input.pages.map((page) => [page.id, page]));
  const prepared = new Map<string, PreparedPageBlobs>();
  const decodedBodies = new Map<string, string>();
  const createdAt = new Date().toISOString();

  await Promise.all(
    input.output.pages.map(async (page) => {
      const key = preparedPageKey(page);
      const citations = page.sources.map((path) => ({ path, commitSha: input.commitSha }));
      const revisionID = crypto.randomUUID();
      if (!page.id) {
        const { revisions: nextRevisions } = appendKnowledgeRevision([], {
          id: revisionID,
          kind: "generated",
          title: page.title,
          body: page.body,
          sourceCommitSha: input.commitSha,
          citations,
          generationId: input.generationID,
          createdBy: input.userID,
          createdAt,
        });
        const [storedGeneratedBody, storedRevisions] = await Promise.all([
          storeTextBlob("wiki-generated", page.body),
          storeKnowledgeRevisions(nextRevisions),
        ]);
        decodedBodies.set(storedGeneratedBody, page.body);
        prepared.set(key, {
          conflict: false,
          unchanged: false,
          revisionID,
          mergedBody: page.body,
          storedGeneratedBody,
          storedRevisions,
        });
        return;
      }
      const previous = byId.get(page.id);
      if (!previous) return;
      const [previousGenerated, previousRevisions] = await Promise.all([
        readTextBlob(previous.generatedBody),
        readKnowledgeRevisions(previous.revisions),
      ]);
      decodedBodies.set(previous.generatedBody, previousGenerated);
      const merged = mergeGeneratedDocument(previousGenerated, previous.body, page.body);
      if (merged.conflict) {
        prepared.set(key, {
          conflict: true,
          expectedVersion: previous.version,
          expectedRevisionId: previous.revisionId,
        });
        return;
      }
      const snapshot = snapshotById.get(page.id);
      if (snapshot && snapshot.title === page.title && snapshot.body === merged.body) {
        prepared.set(key, {
          conflict: false,
          unchanged: true,
          expectedVersion: previous.version,
          expectedRevisionId: previous.revisionId,
        });
        return;
      }
      const { revisions: nextRevisions } = appendKnowledgeRevision(previousRevisions, {
        id: revisionID,
        kind: "generated",
        title: page.title,
        body: merged.body,
        sourceCommitSha: input.commitSha,
        citations,
        generationId: input.generationID,
        createdBy: input.userID,
        createdAt,
      });
      const [storedGeneratedBody, storedRevisions] = await Promise.all([
        storeTextBlob("wiki-generated", merged.generatedBody),
        storeKnowledgeRevisions(nextRevisions),
      ]);
      decodedBodies.set(storedGeneratedBody, merged.generatedBody);
      prepared.set(key, {
        conflict: false,
        unchanged: false,
        revisionID,
        mergedBody: merged.body,
        storedGeneratedBody,
        storedRevisions,
        expectedVersion: previous.version,
        expectedRevisionId: previous.revisionId,
      });
    }),
  );

  return { prepared, decodedBodies };
}

async function insertNewWikiPages(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  identity: (slug: string) => string,
  prepared: ReadonlyMap<string, PreparedPageBlobs>,
) {
  for (const [index, page] of input.output.pages.entries()) {
    if (page.id) continue;
    const blobs = prepared.get(preparedPageKey(page));
    if (!blobs || blobs.conflict || blobs.unchanged)
      throw new Error("Prepared Wiki page blobs are missing");
    await db.insert(knowledgePage).values({
      id: identity(page.slug),
      projectId: input.projectID,
      slug: page.slug,
      title: page.title,
      currentBody: page.body,
      generatedBody: blobs.storedGeneratedBody,
      sourceCommitSha: input.commitSha,
      citations: page.sources.map((path) => ({ path, commitSha: input.commitSha })),
      createdBy: input.userID,
      sortOrder: input.pages.length + index,
      ...(page.icon ? { icon: page.icon } : {}),
    });
  }
}

async function publishGeneratedPage(params: {
  db: ReturnType<typeof drizzleTransaction>;
  input: PublishInput;
  generated: WikiGenerationOutput["pages"][number];
  identity: (slug: string) => string;
  blobs: PreparedPageBlobs;
}): Promise<string | null> {
  const { db, input, generated, identity, blobs } = params;
  if (blobs.conflict) throw new WikiHumanEditConflict();
  const page = input.pages.find((entry) => entry.id === generated.id);
  const pageID = page?.id ?? identity(generated.slug);
  if (blobs.unchanged) {
    if (generated.icon && generated.icon !== "knowledge") {
      await db
        .update(knowledgePage)
        .set({ icon: generated.icon })
        .where(
          and(
            eq(knowledgePage.id, pageID),
            or(isNull(knowledgePage.icon), eq(knowledgePage.icon, "knowledge")),
          ),
        );
    }
    return null;
  }
  const citations = generated.sources.map((path) => ({ path, commitSha: input.commitSha }));
  await bindAttachmentReferencesIn(db, {
    projectId: input.projectID,
    actorId: input.userID,
    kind: "knowledge",
    referenceId: blobs.revisionID,
    content: blobs.mergedBody,
    shared: true,
  });
  await db
    .update(knowledgePage)
    .set({
      title: generated.title,
      version: expression`${knowledgePage.version}+${page ? 1 : 0}`,
      currentRevisionId: blobs.revisionID,
      currentBody: blobs.mergedBody,
      generatedBody: blobs.storedGeneratedBody,
      sourceCommitSha: input.commitSha,
      citations,
      revisions: blobs.storedRevisions,
      ...(generated.icon && generated.icon !== "knowledge"
        ? {
            icon: expression<string>`CASE WHEN ${knowledgePage.icon} IS NULL OR ${knowledgePage.icon} = 'knowledge' THEN ${generated.icon} ELSE ${knowledgePage.icon} END`,
          }
        : {}),
      ...(!page ? { parentId: generated.parentSlug ? identity(generated.parentSlug) : null } : {}),
      updatedAt: expression`now()`,
    })
    .where(eq(knowledgePage.id, pageID));
  return blobs.revisionID;
}

function preparedMatchesLocked(
  outputPages: readonly WikiGenerationOutput["pages"][number][],
  rawLocked: readonly LockedWikiPage[],
  prepared: ReadonlyMap<string, PreparedPageBlobs>,
): boolean {
  const lockedById = new Map(rawLocked.map((row) => [row.id, row]));
  return outputPages.every((generated) => {
    if (!generated.id) return true;
    const locked = lockedById.get(generated.id);
    const blobs = prepared.get(preparedPageKey(generated));
    return Boolean(
      locked &&
        blobs &&
        blobs.expectedVersion === locked.version &&
        blobs.expectedRevisionId === locked.revisionId,
    );
  });
}

function advancePublishedGenerations(
  generations: readonly KnowledgeGenerationRecord[],
  input: Pick<PublishInput, "generationID" | "attemptID" | "complete">,
  publishedRevisionIds: readonly string[],
  now: string,
): KnowledgeGenerationRecord[] {
  return generations.map((entry) => {
    if (
      entry.id !== input.generationID ||
      entry.attemptId !== input.attemptID ||
      entry.state !== "running"
    )
      return entry;
    const progress =
      input.complete && entry.progress
        ? {
            ...entry.progress,
            phase: "done",
            topicsDone: entry.progress["topicsTotal"],
            currentTopic: null,
          }
        : entry.progress;
    return {
      ...entry,
      pageCount: (entry.pageCount ?? 0) + publishedRevisionIds.length,
      progress,
      revisionIds: [...(entry.revisionIds ?? []), ...publishedRevisionIds],
      updatedAt: now,
      state: input.complete ? ("succeeded" as const) : entry.state,
      completedAt: input.complete ? now : entry.completedAt,
    };
  });
}

export async function publishWikiPackage(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
) {
  const { prepared, decodedBodies } = await preparePageBlobs(database, input);
  const rawSnapshots = await database.client.begin(async (transaction) => {
    await projectAuthorityIn(transaction, input.userID, input.projectID);
    const db = drizzleTransaction(transaction);
    const [projectRow] = await db
      .select({
        id: project.id,
        knowledgeState: project.knowledgeState,
        setupReadiness: project.setupReadiness,
      })
      .from(project)
      .where(eq(project.id, input.projectID))
      .for("no key update");
    const knowledgeState = parseKnowledgeState(projectRow?.knowledgeState);
    const intent = knowledgeState.generations.find(
      (entry) =>
        entry.id === input.generationID &&
        entry.attemptId === input.attemptID &&
        entry.state === "running",
    );
    if (!intent) throw new WikiPublicationConflict("Wiki execution no longer owns publication");
    const rawLocked = await db
      .select({
        id: knowledgePage.id,
        version: knowledgePage.version,
        revisionId: knowledgePage.currentRevisionId,
        state: knowledgePage.state,
      })
      .from(knowledgePage)
      .where(eq(knowledgePage.projectId, input.projectID))
      .orderBy(asc(knowledgePage.id))
      .for("update");
    if (
      hasLockedSnapshotMismatch(rawLocked, input.pages) ||
      !preparedMatchesLocked(input.output.pages, rawLocked, prepared)
    ) {
      return false as const;
    }
    const pageIds = new Map(input.pages.map((page) => [page.slug, page.id]));
    for (const page of input.output.pages)
      if (!page.id) pageIds.set(page.slug, crypto.randomUUID());
    const identity = (slug: string) => {
      const id = pageIds.get(slug);
      if (!id) throw new Error("Wiki page identity is missing");
      return id;
    };
    await insertNewWikiPages(db, input, identity, prepared);
    const publishedRevisionIds: string[] = [];
    for (const generated of input.output.pages) {
      const blobs = prepared.get(preparedPageKey(generated));
      if (!blobs) return false as const;
      const revisionID = await publishGeneratedPage({ db, input, generated, identity, blobs });
      if (revisionID) publishedRevisionIds.push(revisionID);
    }
    const now = new Date().toISOString();
    const pruned = pruneKnowledgeState({
      ...knowledgeState,
      generations: advancePublishedGenerations(
        knowledgeState.generations,
        input,
        publishedRevisionIds,
        now,
      ),
    });
    const settledReadiness = input.complete
      ? settleWikiSetupReadiness(projectRow?.setupReadiness, pruned.generations, now)
      : null;
    await db
      .update(project)
      .set({
        knowledgeState: pruned,
        ...(settledReadiness ? { setupReadiness: settledReadiness } : {}),
      })
      .where(eq(project.id, input.projectID));
    await notifyInvalidation(
      db,
      settledReadiness
        ? [
            { projectId: input.projectID, scope: "knowledge" },
            { projectId: input.projectID, scope: "lifecycle" },
          ]
        : { projectId: input.projectID, scope: "knowledge" },
    );
    return selectRawPublicationSnapshotsIn(db, input.projectID);
  });
  if (!rawSnapshots) return false;
  return decodePublicationSnapshots(rawSnapshots, (stored) => {
    const cached = decodedBodies.get(stored);
    return cached !== undefined ? Promise.resolve(cached) : readTextBlob(stored);
  });
}
