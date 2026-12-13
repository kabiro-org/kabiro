import { and, asc, eq, sql as expression, inArray } from "drizzle-orm";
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

type GeneratedBodyCache = {
  store: (text: string) => Promise<string>;
  read: (stored: string) => Promise<string>;
  storeRevisions: (revisions: KnowledgeRevisionRecord[]) => Promise<KnowledgeRevisionRecord[]>;
  readRevisions: (
    stored: KnowledgeRevisionRecord[] | null | undefined,
  ) => Promise<KnowledgeRevisionRecord[]>;
};

function createGeneratedBodyCache(): GeneratedBodyCache {
  const encoded = new Map<string, string>();
  const decoded = new Map<string, string>();
  const encodedRevisions = new Map<string, KnowledgeRevisionRecord[]>();
  const decodedRevisions = new Map<string, KnowledgeRevisionRecord[]>();
  return {
    async store(text) {
      const cached = encoded.get(text);
      if (cached !== undefined) return cached;
      const stored = await storeTextBlob("wiki-generated", text);
      encoded.set(text, stored);
      decoded.set(stored, text);
      return stored;
    },
    async read(stored) {
      const cached = decoded.get(stored);
      if (cached !== undefined) return cached;
      const plain = await readTextBlob(stored);
      decoded.set(stored, plain);
      return plain;
    },
    async storeRevisions(revisions) {
      const key = JSON.stringify(revisions);
      const cached = encodedRevisions.get(key);
      if (cached !== undefined) return cached;
      const stored = await storeKnowledgeRevisions(revisions);
      encodedRevisions.set(key, stored);
      decodedRevisions.set(JSON.stringify(stored), revisions);
      return stored;
    },
    async readRevisions(stored) {
      if (stored === null || stored === undefined) return [];
      const key = JSON.stringify(stored);
      const cached = decodedRevisions.get(key);
      if (cached !== undefined) return cached;
      const plain = await readKnowledgeRevisions(stored);
      decodedRevisions.set(key, plain);
      return plain;
    },
  };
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
  body: string;
  generatedBody: string;
  revisions: KnowledgeRevisionRecord[];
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

type PreparedRevision = {
  revisionID: string;
  createdAt: string;
};

async function prepareGeneratedBlobs(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
  cache: GeneratedBodyCache,
  preparedRevisions: readonly PreparedRevision[],
) {
  const referencedIds = [
    ...new Set(input.output.pages.map((page) => page.id).filter((id): id is string => Boolean(id))),
  ];
  const existing = await database.client.begin(async (transaction) => {
    await projectAuthorityIn(transaction, input.userID, input.projectID);
    if (!referencedIds.length) return [];
    return drizzleTransaction(transaction)
      .select({
        id: knowledgePage.id,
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
  await Promise.all(
    input.output.pages.map(async (page, index) => {
      const prepared = preparedRevisions[index];
      const citations = page.sources.map((path) => ({ path, commitSha: input.commitSha }));
      if (!page.id) {
        await cache.store(page.body);
        if (prepared) {
          const { revisions: nextRevisions } = appendKnowledgeRevision([], {
            id: prepared.revisionID,
            kind: "generated",
            title: page.title,
            body: page.body,
            sourceCommitSha: input.commitSha,
            citations,
            generationId: input.generationID,
            createdBy: input.userID,
            createdAt: prepared.createdAt,
          });
          await cache.storeRevisions(nextRevisions);
        }
        return;
      }
      const previous = byId.get(page.id);
      if (!previous) return;
      const [previousGenerated, previousRevisions] = await Promise.all([
        cache.read(previous.generatedBody),
        cache.readRevisions(previous.revisions),
      ]);
      const merged = mergeGeneratedDocument(previousGenerated, previous.body, page.body);
      if (merged.conflict) return;
      await cache.store(merged.generatedBody);
      if (prepared) {
        const { revisions: nextRevisions } = appendKnowledgeRevision(previousRevisions, {
          id: prepared.revisionID,
          kind: "generated",
          title: page.title,
          body: merged.body,
          sourceCommitSha: input.commitSha,
          citations,
          generationId: input.generationID,
          createdBy: input.userID,
          createdAt: prepared.createdAt,
        });
        await cache.storeRevisions(nextRevisions);
      }
    }),
  );
}

async function insertNewWikiPages(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  identity: (slug: string) => string,
  cache: GeneratedBodyCache,
) {
  for (const page of input.output.pages) {
    if (page.id) continue;
    await db.insert(knowledgePage).values({
      id: identity(page.slug),
      projectId: input.projectID,
      slug: page.slug,
      title: page.title,
      currentBody: page.body,
      generatedBody: await cache.store(page.body),
      sourceCommitSha: input.commitSha,
      citations: page.sources.map((path) => ({ path, commitSha: input.commitSha })),
      createdBy: input.userID,
      sortOrder: input.pages.length + input.output.pages.indexOf(page),
    });
  }
}

async function publishGeneratedPage(params: {
  db: ReturnType<typeof drizzleTransaction>;
  input: PublishInput;
  generated: WikiGenerationOutput["pages"][number];
  locked: readonly LockedWikiPage[];
  identity: (slug: string) => string;
  cache: GeneratedBodyCache;
  prepared: PreparedRevision;
}): Promise<string | null> {
  const { db, input, generated, locked, identity, cache, prepared } = params;
  const page = input.pages.find((entry) => entry.id === generated.id);
  const previous = locked.find((entry) => entry.id === generated.id);
  const merged = mergePublicationPage(previous, generated.body);
  if (page && page.title === generated.title && page.body === merged.body) return null;
  const pageID = page?.id ?? identity(generated.slug);
  const revisionID = prepared.revisionID;
  const citations = generated.sources.map((path) => ({ path, commitSha: input.commitSha }));
  const storedGeneratedBody = await cache.store(merged.generatedBody);
  const { revisions: nextRevisions } = appendKnowledgeRevision(previous?.revisions, {
    id: revisionID,
    kind: "generated",
    title: generated.title,
    body: merged.body,
    sourceCommitSha: input.commitSha,
    citations,
    generationId: input.generationID,
    createdBy: input.userID,
    createdAt: prepared.createdAt,
  });
  const storedRevisions = await cache.storeRevisions(nextRevisions);
  await bindAttachmentReferencesIn(db, {
    projectId: input.projectID,
    actorId: input.userID,
    kind: "knowledge",
    referenceId: revisionID,
    content: merged.body,
    shared: true,
  });
  await db
    .update(knowledgePage)
    .set({
      title: generated.title,
      version: expression`${knowledgePage.version}+${page ? 1 : 0}`,
      currentRevisionId: revisionID,
      currentBody: merged.body,
      generatedBody: storedGeneratedBody,
      sourceCommitSha: input.commitSha,
      citations,
      revisions: storedRevisions,
      ...(!page ? { parentId: generated.parentSlug ? identity(generated.parentSlug) : null } : {}),
      updatedAt: expression`now()`,
    })
    .where(eq(knowledgePage.id, pageID));
  return revisionID;
}

export async function publishWikiPackage(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
) {
  const cache = createGeneratedBodyCache();
  const preparedAt = new Date().toISOString();
  const preparedRevisions: PreparedRevision[] = input.output.pages.map(() => ({
    revisionID: crypto.randomUUID(),
    createdAt: preparedAt,
  }));
  await prepareGeneratedBlobs(database, input, cache, preparedRevisions);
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
        body: knowledgePage.currentBody,
        generatedBody: knowledgePage.generatedBody,
        revisions: knowledgePage.revisions,
      })
      .from(knowledgePage)
      .where(eq(knowledgePage.projectId, input.projectID))
      .orderBy(asc(knowledgePage.id))
      .for("update");
    if (hasLockedSnapshotMismatch(rawLocked, input.pages)) return false as const;
    const referencedIds = new Set(
      input.output.pages.map((page) => page.id).filter((id): id is string => Boolean(id)),
    );
    const locked = await Promise.all(
      rawLocked
        .filter((row) => referencedIds.has(row.id))
        .map(async (row) => ({
          ...row,
          generatedBody: await cache.read(row.generatedBody),
          revisions: await cache.readRevisions(row.revisions),
        })),
    );
    const pageIds = new Map(input.pages.map((page) => [page.slug, page.id]));
    for (const page of input.output.pages)
      if (!page.id) pageIds.set(page.slug, crypto.randomUUID());
    const identity = (slug: string) => {
      const id = pageIds.get(slug);
      if (!id) throw new Error("Wiki page identity is missing");
      return id;
    };
    await insertNewWikiPages(db, input, identity, cache);
    const publishedRevisionIds: string[] = [];
    for (const [index, generated] of input.output.pages.entries()) {
      const prepared = preparedRevisions[index] ?? {
        revisionID: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      const revisionID = await publishGeneratedPage({
        db,
        input,
        generated,
        locked,
        identity,
        cache,
        prepared,
      });
      if (revisionID) publishedRevisionIds.push(revisionID);
    }
    const count = publishedRevisionIds.length;
    const now = new Date().toISOString();
    const nextState = {
      ...knowledgeState,
      generations: knowledgeState.generations.map((entry) => {
        if (
          entry.id !== input.generationID ||
          entry.attemptId !== input.attemptID ||
          entry.state !== "running"
        )
          return entry;
        const nextProgress =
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
          pageCount: (entry.pageCount ?? 0) + count,
          conflictCount: 0,
          progress: nextProgress,
          revisionIds: [...(entry.revisionIds ?? []), ...publishedRevisionIds],
          updatedAt: now,
          state: input.complete ? ("succeeded" as const) : entry.state,
          completedAt: input.complete ? now : entry.completedAt,
        };
      }),
    };
    const pruned = pruneKnowledgeState(nextState);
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
  return decodePublicationSnapshots(rawSnapshots, cache.read);
}
