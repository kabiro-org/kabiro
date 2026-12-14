import { and, asc, eq, sql as expression, inArray, isNull, or } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage, type ProjectSetupReadinessEntry, project } from "#db/schema";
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
import { WikiHumanEditConflict } from "./generation-support";
import {
  type KnowledgeDatabase,
  type KnowledgeGenerationRecord,
  parseKnowledgeState,
  readProjectKnowledgeState,
  settleWikiSetupReadiness,
} from "./repository-source";

export type ModelSettingsController = ReturnType<typeof createModelSettingsController>;
export type ModelConnectionsController = Pick<
  ReturnType<typeof createModelConnections>,
  "reference" | "resolve"
>;
export class WikiPublicationConflict extends Error {}
export type WikiPublicationSnapshot = WikiPageSnapshot & { generatedBody: string };

const cachedModelConnections = new WeakMap<KnowledgeDatabase, ModelConnectionsController>();

function getOrCreateModelConnections(database: KnowledgeDatabase): ModelConnectionsController {
  let cached = cachedModelConnections.get(database);
  if (!cached) {
    cached = createModelConnections(
      database,
      createOpenBaoModelSecrets(),
      kabiroSigningSecret(),
      process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [],
    );
    cachedModelConnections.set(database, cached);
  }
  return cached;
}

type ExpectedPageVersion = { expectedVersion: number; expectedRevisionId: string | null };
type PreparedPageBlobs =
  | ({ conflict: true } & ExpectedPageVersion)
  | ({ conflict: false; unchanged: true } & ExpectedPageVersion)
  | ({
      conflict: false;
      unchanged: false;
      revisionID: string;
      mergedBody: string;
      storedGeneratedBody: string;
    } & Partial<ExpectedPageVersion>);

type PublishInput = {
  generationID: string;
  attemptID: string;
  projectID: string;
  userID: string;
  commitSha: string;
  pages: WikiPageSnapshot[];
  output: WikiGenerationOutput;
  complete: boolean;
  decodedBodies?: Map<string, string>;
};

type LockedWikiPage = { id: string; version: number; revisionId: string | null; state: string };

const preparedPageKey = (page: Pick<WikiGenerationOutput["pages"][number], "id" | "slug">) =>
  page.id ? `id:${page.id}` : `slug:${page.slug}`;
const pageCitations = (sources: readonly string[], commitSha: string) =>
  sources.map((path) => ({ path, commitSha }));
const isRunningGen = (e: KnowledgeGenerationRecord, genID: string, attemptID: string) =>
  e.id === genID && e.attemptId === attemptID && e.state === "running";

async function saveKnowledgeStateIn(
  db: ReturnType<typeof drizzleTransaction>,
  projectID: string,
  state: ReturnType<typeof parseKnowledgeState>,
  setupReadiness?: Record<string, ProjectSetupReadinessEntry> | null,
  settle = false,
) {
  const settled = settle
    ? settleWikiSetupReadiness(setupReadiness, state.generation, new Date().toISOString())
    : null;
  await db
    .update(project)
    .set({ knowledgeState: state, ...(settled ? { setupReadiness: settled } : {}) })
    .where(eq(project.id, projectID));
  await notifyInvalidation(
    db,
    settled
      ? [
          { projectId: projectID, scope: "knowledge" },
          { projectId: projectID, scope: "lifecycle" },
        ]
      : { projectId: projectID, scope: "knowledge" },
  );
}

export async function completedPublications(
  database: KnowledgeDatabase,
  generationID: string,
  attemptID: string,
  projectID: string,
  commitSha: string,
) {
  const { generation: current } = await readProjectKnowledgeState(database.db, projectID);
  if (
    !current ||
    !isRunningGen(current, generationID, attemptID) ||
    current.sourceCommitSha !== commitSha
  )
    throw new Error("Wiki execution no longer owns analysis");
  if (!(current.pageCount ?? 0)) return [];
  const candidates = await database.db
    .select({ id: knowledgePage.id })
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, projectID),
        eq(knowledgePage.state, "active"),
        eq(knowledgePage.sourceCommitSha, commitSha),
      ),
    )
    .orderBy(asc(knowledgePage.id));
  return candidates.map((p) => p.id);
}

export async function resolveGenerationConnection(
  database: KnowledgeDatabase,
  models: ModelSettingsController,
  generationID: string,
  attemptId: string,
  generation: { projectID: string; userID: string; modelId: string | null },
  modelConnections: ModelConnectionsController = getOrCreateModelConnections(database),
) {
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
    const current = state.generation;
    if (!current || current.id !== generationID || current.attemptId !== attemptId)
      throw new Error("Wiki execution changed");
    const pinned =
      current.modelConnectionId && current.modelConnectionVersion
        ? { connectionID: current.modelConnectionId, version: current.modelConnectionVersion }
        : await modelConnections.reference("planning", sql);
    await saveKnowledgeStateIn(db, generation.projectID, {
      ...state,
      generation: {
        ...current,
        modelId,
        modelConnectionId: pinned?.connectionID ?? null,
        modelConnectionVersion: pinned?.version ?? null,
        updatedAt: new Date().toISOString(),
      },
    });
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

const decodeWithCache = (stored: string, cache?: Map<string, string>): Promise<string> => {
  const cached = cache?.get(stored);
  if (cached !== undefined) return Promise.resolve(cached);
  return readTextBlob(stored).then((decoded) => {
    cache?.set(stored, decoded);
    return decoded;
  });
};

const decodePublicationSnapshots = (
  rows: readonly WikiPublicationSnapshot[],
  read: (stored: string) => Promise<string> = readTextBlob,
) => Promise.all(rows.map(async (r) => ({ ...r, generatedBody: await read(r.generatedBody) })));

export const wikiPublicationSnapshotsIn = async (
  db: Pick<ReturnType<typeof createDatabase>["db"], "select">,
  projectID: string,
  decodedBodies?: Map<string, string>,
) =>
  decodePublicationSnapshots(await selectRawPublicationSnapshotsIn(db, projectID), (stored) =>
    decodeWithCache(stored, decodedBodies),
  );

export function prepareWikiPublication(
  pages: readonly WikiPublicationSnapshot[],
  output: WikiGenerationOutput,
): WikiGenerationOutput {
  return {
    pages: output.pages.map((page) => {
      const prev = pages.find((c) => c.id === page.id);
      if (!prev) return page;
      const merged = mergeGeneratedDocument(prev.generatedBody, prev.body, page.body);
      if (merged.conflict) throw new WikiHumanEditConflict();
      return { ...page, body: merged.body };
    }),
  };
}

async function preparePageBlobs(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
  decodedBodies: Map<string, string>,
): Promise<Map<string, PreparedPageBlobs>> {
  const referencedIds = [
    ...new Set(input.output.pages.map((p) => p.id).filter((id): id is string => Boolean(id))),
  ];
  const existing = referencedIds.length
    ? await database.db
        .select({
          id: knowledgePage.id,
          version: knowledgePage.version,
          revisionId: knowledgePage.currentRevisionId,
          body: knowledgePage.currentBody,
          generatedBody: knowledgePage.generatedBody,
        })
        .from(knowledgePage)
        .where(
          and(
            eq(knowledgePage.projectId, input.projectID),
            inArray(knowledgePage.id, referencedIds),
          ),
        )
    : [];
  const byId = new Map(existing.map((row) => [row.id, row]));
  const snapshotById = new Map(input.pages.map((page) => [page.id, page]));
  const prepared = new Map<string, PreparedPageBlobs>();

  await Promise.all(
    input.output.pages.map(async (page) => {
      const key = preparedPageKey(page);
      let mergedBody = page.body;
      let generatedBody = page.body;
      let expected: ExpectedPageVersion | undefined;

      if (page.id) {
        const prev = byId.get(page.id);
        if (!prev) return;
        expected = { expectedVersion: prev.version, expectedRevisionId: prev.revisionId };
        const prevGenerated = await decodeWithCache(prev.generatedBody, decodedBodies);
        const merged = mergeGeneratedDocument(prevGenerated, prev.body, page.body);
        if (merged.conflict) return void prepared.set(key, { conflict: true, ...expected });
        const snap = snapshotById.get(page.id);
        if (snap && snap.title === page.title && snap.body === merged.body)
          return void prepared.set(key, { conflict: false, unchanged: true, ...expected });
        mergedBody = merged.body;
        generatedBody = merged.generatedBody;
      }

      const revisionID = crypto.randomUUID();
      const storedGeneratedBody = await storeTextBlob("wiki-generated", generatedBody);
      decodedBodies.set(storedGeneratedBody, generatedBody);
      prepared.set(key, {
        conflict: false,
        unchanged: false,
        revisionID,
        mergedBody,
        storedGeneratedBody,
        ...expected,
      });
    }),
  );
  return prepared;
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
  const customIcon = generated.icon && generated.icon !== "knowledge" ? generated.icon : undefined;
  if (blobs.unchanged) {
    if (customIcon)
      await db
        .update(knowledgePage)
        .set({ icon: customIcon })
        .where(
          and(
            eq(knowledgePage.id, pageID),
            or(isNull(knowledgePage.icon), eq(knowledgePage.icon, "knowledge")),
          ),
        );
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
      ...(customIcon
        ? {
            icon: expression<string>`CASE WHEN ${knowledgePage.icon} IS NULL OR ${knowledgePage.icon} = 'knowledge' THEN ${customIcon} ELSE ${knowledgePage.icon} END`,
          }
        : {}),
      ...(!page ? { parentId: generated.parentSlug ? identity(generated.parentSlug) : null } : {}),
      updatedAt: expression`now()`,
      updatedBy: input.userID,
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
  const expectedById = new Map(expected.map((b) => [b.id, b]));
  return (
    locked.every((p) => {
      const b = expectedById.get(p.id);
      return Boolean(
        b && b.version === p.version && b.revisionId === p.revisionId && b.state === p.state,
      );
    }) &&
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

function createPageIdentityResolver(
  existingPages: readonly WikiPageSnapshot[],
  outputPages: readonly WikiGenerationOutput["pages"][number][],
) {
  const pageIds = new Map(existingPages.map((p) => [p.slug, p.id]));
  for (const p of outputPages) if (!p.id) pageIds.set(p.slug, crypto.randomUUID());
  return (slug: string) => {
    const id = pageIds.get(slug);
    if (!id) throw new Error("Wiki page identity is missing");
    return id;
  };
}

async function publishAllGeneratedPages(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  identity: (slug: string) => string,
  prepared: ReadonlyMap<string, PreparedPageBlobs>,
): Promise<string[] | null> {
  const publishedRevisionIds: string[] = [];
  for (const generated of input.output.pages) {
    const blobs = prepared.get(preparedPageKey(generated));
    if (!blobs) return null;
    const revID = await publishGeneratedPage(db, input, generated, identity, blobs);
    if (revID) publishedRevisionIds.push(revID);
  }
  return publishedRevisionIds;
}

function buildUpdatedKnowledgeState(
  knowledgeState: ReturnType<typeof parseKnowledgeState>,
  activeGen: KnowledgeGenerationRecord,
  publishedRevisionIds: readonly string[],
  complete: boolean,
  now: string,
): ReturnType<typeof parseKnowledgeState> {
  return {
    ...knowledgeState,
    lastSucceededCommitSha: complete
      ? activeGen.sourceCommitSha
      : knowledgeState.lastSucceededCommitSha,
    generation: {
      ...activeGen,
      pageCount: (activeGen.pageCount ?? 0) + publishedRevisionIds.length,
      progress:
        complete && activeGen.progress
          ? {
              ...activeGen.progress,
              phase: "done",
              topicsDone: activeGen.progress["topicsTotal"],
              currentTopic: null,
            }
          : activeGen.progress,
      revisionIds: [...(activeGen.revisionIds ?? []), ...publishedRevisionIds],
      updatedAt: now,
      state: complete ? ("succeeded" as const) : activeGen.state,
      completedAt: complete ? now : activeGen.completedAt,
    },
  };
}

export async function publishWikiPackage(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
) {
  const decodedBodies = input.decodedBodies ?? new Map<string, string>();
  const prepared = await preparePageBlobs(database, input, decodedBodies);
  const rawSnapshots = await database.client.begin(async (tx) => {
    await projectAuthorityIn(tx, input.userID, input.projectID);
    const db = drizzleTransaction(tx);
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
    const activeGen = knowledgeState.generation;
    if (!activeGen || !isRunningGen(activeGen, input.generationID, input.attemptID))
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

    const identity = createPageIdentityResolver(input.pages, input.output.pages);
    await insertNewWikiPages(db, input, identity, prepared);
    const publishedRevisionIds = await publishAllGeneratedPages(db, input, identity, prepared);
    if (!publishedRevisionIds) return false as const;
    const nextState = buildUpdatedKnowledgeState(
      knowledgeState,
      activeGen,
      publishedRevisionIds,
      input.complete,
      new Date().toISOString(),
    );
    await saveKnowledgeStateIn(
      db,
      input.projectID,
      nextState,
      projectRow?.setupReadiness,
      input.complete,
    );
    return selectRawPublicationSnapshotsIn(db, input.projectID);
  });
  if (!rawSnapshots) return false;
  return decodePublicationSnapshots(rawSnapshots, (stored) =>
    decodeWithCache(stored, decodedBodies),
  );
}
