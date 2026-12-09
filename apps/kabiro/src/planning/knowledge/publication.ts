import {
  and,
  asc,
  desc,
  eq,
  exists,
  sql as expression,
  isNotNull,
  lte,
  ne,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { knowledgePage, knowledgeRevision, operation, project } from "#db/schema";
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
import { WikiHumanEditConflict } from "./generation-failure";
import { type KnowledgeDatabase, projectGenerationWhere } from "./repository-source";

export type ModelSettingsController = ReturnType<typeof createModelSettingsController>;

export function attemptWhere(
  generationID: string,
  attemptId: string,
  ...extra: Array<SQL | undefined>
) {
  return and(
    eq(operation.id, generationID),
    eq(operation.kind, "knowledge.generation"),
    eq(expression<string>`${operation.payload}->>'attemptId'`, attemptId),
    ...extra,
  );
}

export async function completedPublications(
  database: KnowledgeDatabase,
  generationID: string,
  attemptID: string,
  projectID: string,
  commitSha: string,
) {
  const db = database.db;
  const candidate = alias(operation, "candidate");
  const previous = db
    .select({
      state: candidate.state,
      pageCount: expression<number | null>`(${candidate.payload}->>'pageCount')::int`.as(
        "page_count",
      ),
      sourceCommitSha: expression<string>`${candidate.payload}->>'sourceCommitSha'`.as(
        "source_commit_sha",
      ),
    })
    .from(candidate)
    .where(
      and(
        eq(candidate.kind, "knowledge.generation"),
        eq(candidate.scopeType, "project"),
        eq(candidate.scopeId, operation.scopeId),
        ne(candidate.id, operation.id),
        lte(candidate.createdAt, operation.createdAt),
      ),
    )
    .orderBy(desc(candidate.createdAt), desc(candidate.id))
    .limit(1)
    .as("previous");
  const [progress] = await db
    .select({
      pageCount: expression<number>`coalesce((${operation.payload}->>'pageCount')::int,0)`,
      previousState: previous.state,
      previousCount: previous.pageCount,
      previousCommit: previous.sourceCommitSha,
    })
    .from(operation)
    .leftJoinLateral(previous, expression`true`)
    .where(
      attemptWhere(
        generationID,
        attemptID,
        projectGenerationWhere(projectID),
        eq(operation.state, "running"),
        eq(expression<string>`${operation.payload}->>'sourceCommitSha'`, commitSha),
      ),
    );
  if (!progress) throw new Error("Wiki execution no longer owns analysis");
  if (
    !progress.pageCount &&
    !(
      progress.previousState === "failed" &&
      progress.previousCommit === commitSha &&
      Number(progress.previousCount) > 0
    )
  )
    return [];
  const checked = await db
    .select({ id: knowledgePage.id })
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, projectID),
        eq(knowledgePage.state, "active"),
        eq(knowledgePage.sourceCommitSha, commitSha),
        exists(
          db
            .select({ id: knowledgeRevision.id })
            .from(knowledgeRevision)
            .where(
              and(
                eq(knowledgeRevision.pageId, knowledgePage.id),
                eq(knowledgeRevision.kind, "generated"),
                isNotNull(knowledgeRevision.generationId),
                eq(knowledgeRevision.sourceCommitSha, commitSha),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(knowledgePage.id));
  return checked.map((page) => page.id);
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
    const [current] = await db
      .select({
        connectionID: expression<string | null>`${operation.payload}->>'modelConnectionId'`,
        version: expression<
          number | null
        >`(${operation.payload}->>'modelConnectionVersion')::bigint::float8`,
      })
      .from(operation)
      .where(attemptWhere(generationID, attemptId))
      .for("update");
    if (!current) throw new Error("Wiki execution changed");
    const pinned =
      current.connectionID && current.version
        ? { connectionID: current.connectionID, version: current.version }
        : await modelConnections.reference("planning", sql);
    await db
      .update(operation)
      .set({
        payload: expression`${operation.payload} || ${JSON.stringify({
          modelId,
          modelConnectionId: pinned?.connectionID ?? null,
          modelConnectionVersion: pinned?.version ?? null,
        })}::jsonb`,
        updatedAt: expression`now()`,
      })
      .where(attemptWhere(generationID, attemptId));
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
};

function createGeneratedBodyCache(): GeneratedBodyCache {
  const encoded = new Map<string, string>();
  const decoded = new Map<string, string>();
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

async function prepareGeneratedBlobs(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
  cache: GeneratedBodyCache,
) {
  const existing = await database.client.begin(async (transaction) => {
    await projectAuthorityIn(transaction, input.userID, input.projectID);
    return drizzleTransaction(transaction)
      .select({
        id: knowledgePage.id,
        body: knowledgePage.currentBody,
        generatedBody: knowledgePage.generatedBody,
      })
      .from(knowledgePage)
      .where(eq(knowledgePage.projectId, input.projectID));
  });
  const byId = new Map(existing.map((row) => [row.id, row]));
  await Promise.all(
    input.output.pages.map(async (page) => {
      if (!page.id) {
        await cache.store(page.body);
        return;
      }
      const previous = byId.get(page.id);
      if (!previous) return;
      const previousGenerated = await cache.read(previous.generatedBody);
      const merged = mergeGeneratedDocument(previousGenerated, previous.body, page.body);
      if (!merged.conflict) await cache.store(merged.generatedBody);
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
}): Promise<boolean> {
  const { db, input, generated, locked, identity, cache } = params;
  const page = input.pages.find((entry) => entry.id === generated.id);
  const previous = locked.find((entry) => entry.id === generated.id);
  const merged = mergePublicationPage(previous, generated.body);
  if (page && page.title === generated.title && page.body === merged.body) return false;
  const pageID = page?.id ?? identity(generated.slug);
  const revisionID = crypto.randomUUID();
  const citations = generated.sources.map((path) => ({ path, commitSha: input.commitSha }));
  const storedGeneratedBody = await cache.store(merged.generatedBody);
  await db.insert(knowledgeRevision).select(
    db
      .select({
        id: expression<string>`${revisionID}::uuid`.as("id"),
        pageId: expression<string>`${pageID}::uuid`.as("page_id"),
        ordinal: expression<number>`coalesce(max(${knowledgeRevision.ordinal}),0)+1`.as("ordinal"),
        kind: expression<"generated">`'generated'::kabiro.knowledge_revision_kind`.as("kind"),
        title: expression<string>`${generated.title}`.as("title"),
        body: expression<string>`${merged.body}`.as("body"),
        sourceCommitSha: expression<string>`${input.commitSha}`.as("source_commit_sha"),
        citations: expression<unknown>`${JSON.stringify(citations)}::jsonb`.as("citations"),
        generationId: expression<string>`${input.generationID}::uuid`.as("generation_id"),
        createdBy: expression<string>`${input.userID}::uuid`.as("created_by"),
        createdAt: expression<Date>`now()`.as("created_at"),
      })
      .from(knowledgeRevision)
      .where(eq(knowledgeRevision.pageId, pageID)),
  );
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
      ...(!page ? { parentId: generated.parentSlug ? identity(generated.parentSlug) : null } : {}),
      updatedAt: expression`now()`,
    })
    .where(eq(knowledgePage.id, pageID));
  return true;
}

export async function publishWikiPackage(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
) {
  const cache = createGeneratedBodyCache();
  await prepareGeneratedBlobs(database, input, cache);
  const rawSnapshots = await database.client.begin(async (transaction) => {
    await projectAuthorityIn(transaction, input.userID, input.projectID);
    const db = drizzleTransaction(transaction);
    await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.id, input.projectID))
      .for("update");
    const runningAttempt = attemptWhere(
      input.generationID,
      input.attemptID,
      eq(operation.state, "running"),
    );
    const [intent] = await db
      .select({ id: operation.id })
      .from(operation)
      .where(runningAttempt)
      .for("update");
    if (!intent) throw new WikiPublicationConflict("Wiki execution no longer owns publication");
    const rawLocked = await db
      .select({
        id: knowledgePage.id,
        version: knowledgePage.version,
        revisionId: knowledgePage.currentRevisionId,
        state: knowledgePage.state,
        body: knowledgePage.currentBody,
        generatedBody: knowledgePage.generatedBody,
      })
      .from(knowledgePage)
      .where(eq(knowledgePage.projectId, input.projectID))
      .orderBy(asc(knowledgePage.id))
      .for("update");
    if (hasLockedSnapshotMismatch(rawLocked, input.pages)) return false as const;
    const locked = await Promise.all(
      rawLocked.map(async (row) => ({
        ...row,
        generatedBody: await cache.read(row.generatedBody),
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
    let count = 0;
    for (const generated of input.output.pages) {
      if (await publishGeneratedPage({ db, input, generated, locked, identity, cache })) count++;
    }
    await db
      .update(operation)
      .set({
        payload: input.complete
          ? expression`${operation.payload} || jsonb_build_object(
              'pageCount', coalesce((${operation.payload}->>'pageCount')::int, 0) + ${count}::int,
              'conflictCount', 0,
              'progress', CASE WHEN NULLIF(${operation.payload}->'progress', 'null'::jsonb) IS NOT NULL
                THEN (${operation.payload}->'progress') || jsonb_build_object(
                  'phase', 'done',
                  'topicsDone', ${operation.payload}->'progress'->'topicsTotal',
                  'currentTopic', NULL
                )
                ELSE ${operation.payload}->'progress' END
            )`
          : expression`${operation.payload} || jsonb_build_object(
              'pageCount', coalesce((${operation.payload}->>'pageCount')::int, 0) + ${count}::int,
              'conflictCount', 0
            )`,
        updatedAt: expression`now()`,
        state: input.complete ? "succeeded" : operation.state,
        activeKey: input.complete ? null : operation.activeKey,
        completedAt: input.complete ? expression`now()` : operation.completedAt,
      })
      .where(runningAttempt);
    return selectRawPublicationSnapshotsIn(db, input.projectID);
  });
  if (!rawSnapshots) return false;
  return decodePublicationSnapshots(rawSnapshots, cache.read);
}
