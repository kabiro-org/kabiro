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
export class WikiPublicationConflict extends Error {}
export type WikiPublicationSnapshot = WikiPageSnapshot & { generatedBody: string };

type PreparedPageBlobs =
  | { conflict: true; expectedVersion: number; expectedRevisionId: string | null }
  | { conflict: false; unchanged: true; expectedVersion: number; expectedRevisionId: string | null }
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

type LockedWikiPage = { id: string; version: number; revisionId: string | null; state: string };

const preparedPageKey = (page: Pick<WikiGenerationOutput["pages"][number], "id" | "slug">) =>
  page.id ? `id:${page.id}` : `slug:${page.slug}`;

const pageCitations = (sources: readonly string[], commitSha: string) =>
  sources.map((path) => ({ path, commitSha }));

export async function completedPublications(
  database: KnowledgeDatabase,
  generationID: string,
  attemptID: string,
  projectID: string,
  commitSha: string,
) {
  const { generations } = await readProjectKnowledgeState(database.db, projectID);
  const currentIndex = generations.findIndex(
    (e) =>
      e.id === generationID &&
      e.attemptId === attemptID &&
      e.state === "running" &&
      e.sourceCommitSha === commitSha,
  );
  const current = currentIndex >= 0 ? generations[currentIndex] : undefined;
  if (!current) throw new Error("Wiki execution no longer owns analysis");
  const currentTime = Date.parse(current.createdAt) || 0;
  let previous: KnowledgeGenerationRecord | undefined;
  let previousTime = -Infinity;
  generations.forEach((candidate, index) => {
    if (candidate.id === generationID) return;
    const t = Date.parse(candidate.createdAt) || 0;
    if (t > currentTime || (t === currentTime && index > currentIndex)) return;
    if (!previous || t >= previousTime) {
      previous = candidate;
      previousTime = t;
    }
  });
  if (
    !(current.pageCount ?? 0) &&
    !(
      previous?.state === "failed" &&
      previous.sourceCommitSha === commitSha &&
      Number(previous.pageCount) > 0
    )
  )
    return [];
  const candidates = await database.db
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
    candidates.map(async (p) => ({
      id: p.id,
      revisions: await readKnowledgeRevisions(p.revisions),
    })),
  );
  return decoded
    .filter((p) =>
      p.revisions.some((r) => r.kind === "generated" && r.sourceCommitSha === commitSha),
    )
    .map((p) => p.id);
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
      .map((s) => s.trim())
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
      (e) => e.id === generationID && e.attemptId === attemptId,
    );
    if (!current) throw new Error("Wiki execution changed");
    const pinned =
      current.modelConnectionId && current.modelConnectionVersion
        ? { connectionID: current.modelConnectionId, version: current.modelConnectionVersion }
        : await modelConnections.reference("planning", sql);
    const now = new Date().toISOString();
    await db
      .update(project)
      .set({
        knowledgeState: pruneKnowledgeState({
          ...state,
          generations: state.generations.map((e) =>
            e.id === generationID && e.attemptId === attemptId
              ? {
                  ...e,
                  modelId,
                  modelConnectionId: pinned?.connectionID ?? null,
                  modelConnectionVersion: pinned?.version ?? null,
                  updatedAt: now,
                }
              : e,
          ),
        }),
      })
      .where(eq(project.id, generation.projectID));
    await notifyInvalidation(db, { projectId: generation.projectID, scope: "knowledge" });
    return pinned;
  });
  return {
    modelId,
    connection: reference
      ? await modelConnections.resolve(reference.connectionID, reference.version)
      : installationPlanningConnection(),
  };
}

const selectRawPublicationSnapshotsIn = (
  db: Pick<ReturnType<typeof createDatabase>["db"], "select">,
  projectID: string,
): Promise<WikiPublicationSnapshot[]> =>
  db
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

const decodePublicationSnapshots = (
  rows: readonly WikiPublicationSnapshot[],
  read: (stored: string) => Promise<string> = readTextBlob,
): Promise<WikiPublicationSnapshot[]> =>
  Promise.all(rows.map(async (row) => ({ ...row, generatedBody: await read(row.generatedBody) })));

export async function wikiPublicationSnapshotsIn(
  db: Pick<ReturnType<typeof createDatabase>["db"], "select">,
  projectID: string,
): Promise<WikiPublicationSnapshot[]> {
  return decodePublicationSnapshots(await selectRawPublicationSnapshotsIn(db, projectID));
}

export function prepareWikiPublication(
  pages: readonly WikiPublicationSnapshot[],
  output: WikiGenerationOutput,
): WikiGenerationOutput {
  return {
    pages: output.pages.map((page) => {
      const prev = pages.find((c) => c.id === page.id);
      const merged = prev
        ? mergeGeneratedDocument(prev.generatedBody, prev.body, page.body)
        : { body: page.body, generatedBody: page.body, conflict: false };
      if (merged.conflict) throw new WikiHumanEditConflict();
      return { ...page, body: merged.body };
    }),
  };
}

async function preparePageBlobs(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
): Promise<{ prepared: Map<string, PreparedPageBlobs>; decodedBodies: Map<string, string> }> {
  const referencedIds = [
    ...new Set(input.output.pages.map((p) => p.id).filter((id): id is string => Boolean(id))),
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
      let prevRevisions: KnowledgeRevisionRecord[] = [];
      let mergedBody = page.body;
      let generatedBody = page.body;
      let expected: { expectedVersion: number; expectedRevisionId: string | null } | undefined;

      if (page.id) {
        const prev = byId.get(page.id);
        if (!prev) return;
        expected = { expectedVersion: prev.version, expectedRevisionId: prev.revisionId };
        const [prevGenerated, loadedRevisions] = await Promise.all([
          readTextBlob(prev.generatedBody),
          readKnowledgeRevisions(prev.revisions),
        ]);
        decodedBodies.set(prev.generatedBody, prevGenerated);
        const merged = mergeGeneratedDocument(prevGenerated, prev.body, page.body);
        if (merged.conflict) return void prepared.set(key, { conflict: true, ...expected });
        const snap = snapshotById.get(page.id);
        if (snap && snap.title === page.title && snap.body === merged.body)
          return void prepared.set(key, { conflict: false, unchanged: true, ...expected });
        prevRevisions = loadedRevisions;
        mergedBody = merged.body;
        generatedBody = merged.generatedBody;
      }

      const revisionID = crypto.randomUUID();
      const { revisions: nextRevisions } = appendKnowledgeRevision(prevRevisions, {
        id: revisionID,
        kind: "generated",
        title: page.title,
        body: mergedBody,
        sourceCommitSha: input.commitSha,
        citations: pageCitations(page.sources, input.commitSha),
        generationId: input.generationID,
        createdBy: input.userID,
        createdAt,
      });
      const [storedGeneratedBody, storedRevisions] = await Promise.all([
        storeTextBlob("wiki-generated", generatedBody),
        storeKnowledgeRevisions(nextRevisions),
      ]);
      decodedBodies.set(storedGeneratedBody, generatedBody);
      prepared.set(key, {
        conflict: false,
        unchanged: false,
        revisionID,
        mergedBody,
        storedGeneratedBody,
        storedRevisions,
        ...expected,
      });
    }),
  );

  return { prepared, decodedBodies };
}

async function publishGeneratedPage(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  generated: WikiGenerationOutput["pages"][number],
  identity: (slug: string) => string,
  blobs: PreparedPageBlobs,
): Promise<string | null> {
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
      citations: pageCitations(generated.sources, input.commitSha),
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

function lockedMatches(
  locked: readonly LockedWikiPage[],
  expected: readonly WikiPageSnapshot[],
  outputPages: readonly WikiGenerationOutput["pages"][number][],
  prepared: ReadonlyMap<string, PreparedPageBlobs>,
): boolean {
  if (locked.length !== expected.length) return false;
  const lockedById = new Map(locked.map((r) => [r.id, r]));
  const snapOk = locked.every((p) =>
    expected.some(
      (b) =>
        b.id === p.id &&
        b.version === p.version &&
        b.revisionId === p.revisionId &&
        b.state === p.state,
    ),
  );
  return (
    snapOk &&
    outputPages.every((g) => {
      if (!g.id) return true;
      const row = lockedById.get(g.id);
      const blobs = prepared.get(preparedPageKey(g));
      return Boolean(
        row &&
          blobs &&
          blobs.expectedVersion === row.version &&
          blobs.expectedRevisionId === row.revisionId,
      );
    })
  );
}

function advanceGenerations(
  generations: readonly KnowledgeGenerationRecord[],
  input: Pick<PublishInput, "generationID" | "attemptID" | "complete">,
  publishedRevisionIds: readonly string[],
  now: string,
): KnowledgeGenerationRecord[] {
  return generations.map((e) => {
    if (e.id !== input.generationID || e.attemptId !== input.attemptID || e.state !== "running")
      return e;
    return {
      ...e,
      pageCount: (e.pageCount ?? 0) + publishedRevisionIds.length,
      progress:
        input.complete && e.progress
          ? {
              ...e.progress,
              phase: "done",
              topicsDone: e.progress["topicsTotal"],
              currentTopic: null,
            }
          : e.progress,
      revisionIds: [...(e.revisionIds ?? []), ...publishedRevisionIds],
      updatedAt: now,
      state: input.complete ? ("succeeded" as const) : e.state,
      completedAt: input.complete ? now : e.completedAt,
    };
  });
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
      citations: pageCitations(page.sources, input.commitSha),
      createdBy: input.userID,
      sortOrder: input.pages.length + index,
      ...(page.icon ? { icon: page.icon } : {}),
    });
  }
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
    if (
      !knowledgeState.generations.some(
        (e) =>
          e.id === input.generationID && e.attemptId === input.attemptID && e.state === "running",
      )
    )
      throw new WikiPublicationConflict("Wiki execution no longer owns publication");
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
    if (!lockedMatches(rawLocked, input.pages, input.output.pages, prepared)) return false as const;

    const pageIds = new Map(input.pages.map((p) => [p.slug, p.id]));
    for (const p of input.output.pages) if (!p.id) pageIds.set(p.slug, crypto.randomUUID());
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
      const revID = await publishGeneratedPage(db, input, generated, identity, blobs);
      if (revID) publishedRevisionIds.push(revID);
    }
    const now = new Date().toISOString();
    const pruned = pruneKnowledgeState({
      ...knowledgeState,
      generations: advanceGenerations(knowledgeState.generations, input, publishedRevisionIds, now),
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
