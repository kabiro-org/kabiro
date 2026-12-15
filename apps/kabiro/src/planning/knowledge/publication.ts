import { sql as query } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import type { ProjectSetupReadinessEntry } from "#db/schema";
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
import { WikiGenerationError } from "./generation-support";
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

const cachedConnections = new WeakMap<KnowledgeDatabase, ModelConnectionsController>();
function getModelConnections(database: KnowledgeDatabase): ModelConnectionsController {
  let cached = cachedConnections.get(database);
  if (!cached) {
    cached = createModelConnections(
      database,
      createOpenBaoModelSecrets(),
      kabiroSigningSecret(),
      (process.env["KABIRO_MODEL_ALLOWED_ORIGINS"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    cachedConnections.set(database, cached);
  }
  return cached;
}

type ExpectedVer = { expectedVersion: number; expectedRevisionId: string | null };
type PreparedBlobs =
  | ({ conflict: true } & ExpectedVer)
  | ({ conflict: false; unchanged: true } & ExpectedVer)
  | ({
      conflict: false;
      unchanged: false;
      revisionID: string;
      mergedBody: string;
      storedGeneratedBody: string;
    } & Partial<ExpectedVer>);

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

const pageKey = (p: Pick<WikiGenerationOutput["pages"][number], "id" | "slug">) =>
  p.id ? `id:${p.id}` : `slug:${p.slug}`;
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
  await db.execute(query`
    UPDATE kabiro.project SET knowledge_state=${JSON.stringify(state)}::jsonb,
      setup_readiness=COALESCE(${settled ? JSON.stringify(settled) : null}::jsonb, setup_readiness)
    WHERE id=${projectID}`);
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
  const { generation: cur } = await readProjectKnowledgeState(database.db, projectID);
  if (!cur || !isRunningGen(cur, generationID, attemptID) || cur.sourceCommitSha !== commitSha)
    throw new Error("Wiki execution no longer owns analysis");
  if (!(cur.pageCount ?? 0)) return [];
  const rows = await database.client<{ id: string }[]>`
    SELECT id FROM kabiro.knowledge_page WHERE project_id=${projectID} AND state='active' AND source_commit_sha=${commitSha} ORDER BY id ASC`;
  return rows.map((p) => p.id);
}

export async function resolveGenerationConnection(
  database: KnowledgeDatabase,
  models: ModelSettingsController,
  generationID: string,
  attemptId: string,
  generation: { projectID: string; userID: string; modelId: string | null },
  modelConnections: ModelConnectionsController = getModelConnections(database),
) {
  const settings = await models.getInherited(generation.projectID, generation.userID);
  const modelId = generation.modelId ?? settings.projectEffective.planning.modelId;
  if (!settings.projectEffective.planning.models.includes(modelId))
    throw new Error("Wiki model is no longer approved");
  const ref = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [row] = await sql<{ knowledgeState: unknown }[]>`
      SELECT knowledge_state AS "knowledgeState" FROM kabiro.project WHERE id=${generation.projectID} FOR NO KEY UPDATE`;
    const state = parseKnowledgeState(row?.knowledgeState);
    const cur = state.generation;
    if (!cur || cur.id !== generationID || cur.attemptId !== attemptId)
      throw new Error("Wiki execution changed");
    const pinned =
      cur.modelConnectionId && cur.modelConnectionVersion
        ? { connectionID: cur.modelConnectionId, version: cur.modelConnectionVersion }
        : await modelConnections.reference("planning", sql);
    await saveKnowledgeStateIn(db, generation.projectID, {
      ...state,
      generation: {
        ...cur,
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
    connection: ref
      ? await modelConnections.resolve(ref.connectionID, ref.version)
      : installationPlanningConnection(),
  };
}

const selectRawSnapshotsIn = (
  db: Pick<ReturnType<typeof createDatabase>["db"], "execute">,
  projectID: string,
): Promise<WikiPublicationSnapshot[]> =>
  db.execute<WikiPublicationSnapshot>(query`
    SELECT id, slug, title, current_body AS body, generated_body AS "generatedBody", version::int AS version,
      current_revision_id AS "revisionId", parent_id AS "parentId", state, citations
    FROM kabiro.knowledge_page WHERE project_id=${projectID} ORDER BY sort_order ASC, id ASC`);

const decodeSnapshots = (
  rows: readonly WikiPublicationSnapshot[],
  cache = new Map<string, string>(),
) =>
  Promise.all(
    rows.map(async (r) => {
      const body = cache.get(r.generatedBody) ?? (await readTextBlob(r.generatedBody));
      cache.set(r.generatedBody, body);
      return { ...r, generatedBody: body };
    }),
  );

export const wikiPublicationSnapshotsIn = async (
  db: Pick<ReturnType<typeof createDatabase>["db"], "execute">,
  projectID: string,
  decodedBodies?: Map<string, string>,
) => decodeSnapshots(await selectRawSnapshotsIn(db, projectID), decodedBodies);

export function prepareWikiPublication(
  pages: readonly WikiPublicationSnapshot[],
  output: WikiGenerationOutput,
): WikiGenerationOutput {
  return {
    pages: output.pages.map((page) => {
      const prev = pages.find((c) => c.id === page.id);
      if (!prev) return page;
      const merged = mergeGeneratedDocument(prev.generatedBody, prev.body, page.body);
      if (merged.conflict)
        throw new WikiGenerationError("conflict", "Wiki generation overlaps human text edits");
      return { ...page, body: merged.body };
    }),
  };
}

async function preparePageBlobs(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
  decodedBodies: Map<string, string>,
) {
  const ids = [
    ...new Set(input.output.pages.map((p) => p.id).filter((id): id is string => Boolean(id))),
  ];
  const existing = ids.length
    ? await database.client<
        {
          id: string;
          version: number;
          revisionId: string | null;
          body: string;
          generatedBody: string;
        }[]
      >`
        SELECT id, version::int AS version, current_revision_id AS "revisionId",
          current_body AS body, generated_body AS "generatedBody"
        FROM kabiro.knowledge_page WHERE project_id=${input.projectID} AND id=ANY(${ids}::uuid[])`
    : [];
  const byId = new Map(existing.map((r) => [r.id, r]));
  const snapById = new Map(input.pages.map((p) => [p.id, p]));
  const prepared = new Map<string, PreparedBlobs>();
  await Promise.all(
    input.output.pages.map(async (page) => {
      const key = pageKey(page);
      let [mergedBody, generatedBody] = [page.body, page.body];
      let expected: ExpectedVer | undefined;
      if (page.id) {
        const prev = byId.get(page.id);
        if (!prev) return;
        expected = { expectedVersion: prev.version, expectedRevisionId: prev.revisionId };
        const cachedGen =
          decodedBodies.get(prev.generatedBody) ?? (await readTextBlob(prev.generatedBody));
        decodedBodies.set(prev.generatedBody, cachedGen);
        const merged = mergeGeneratedDocument(cachedGen, prev.body, page.body);
        if (merged.conflict) return void prepared.set(key, { conflict: true, ...expected });
        const snap = snapById.get(page.id);
        if (snap && snap.title === page.title && snap.body === merged.body)
          return void prepared.set(key, { conflict: false, unchanged: true, ...expected });
        [mergedBody, generatedBody] = [merged.body, merged.generatedBody];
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

const bindWikiAttachments = (
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  referenceId: string,
  content: string,
) =>
  bindAttachmentReferencesIn(db, {
    projectId: input.projectID,
    actorId: input.userID,
    kind: "knowledge",
    referenceId,
    content,
    shared: true,
  });

async function updateExistingPage(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  page: WikiGenerationOutput["pages"][number] & { id: string },
  blobs: Exclude<PreparedBlobs, { conflict: true }>,
) {
  const icon = page.icon && page.icon !== "knowledge" ? page.icon : null;
  if (blobs.unchanged) {
    if (icon)
      await db.execute(query`
        UPDATE kabiro.knowledge_page SET icon=${icon}
        WHERE id=${page.id} AND (icon IS NULL OR icon='knowledge')`);
    return null;
  }
  await bindWikiAttachments(db, input, blobs.revisionID, blobs.mergedBody);
  const citations = JSON.stringify(pageCitations(page.sources, input.commitSha));
  await db.execute(query`
    UPDATE kabiro.knowledge_page
    SET title=${page.title}, version=version+1, current_revision_id=${blobs.revisionID},
      current_body=${blobs.mergedBody}, generated_body=${blobs.storedGeneratedBody},
      source_commit_sha=${input.commitSha}, citations=${citations}::jsonb,
      icon=CASE WHEN ${icon}::text IS NOT NULL AND (icon IS NULL OR icon='knowledge') THEN ${icon}::text ELSE icon END,
      updated_at=now(), updated_by=${input.userID}
    WHERE id=${page.id}`);
  return blobs.revisionID;
}

async function writePublishedPagesIn(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  prepared: ReadonlyMap<string, PreparedBlobs>,
): Promise<string[] | null> {
  const pageIds = new Map(input.pages.map((p) => [p.slug, p.id]));
  for (const p of input.output.pages) if (!p.id) pageIds.set(p.slug, crypto.randomUUID());
  const identity = (slug: string) => {
    const id = pageIds.get(slug);
    if (!id) throw new Error("Wiki page identity is missing");
    return id;
  };
  const revIds: string[] = [];
  for (const [index, page] of input.output.pages.entries()) {
    const blobs = prepared.get(pageKey(page));
    if (!blobs) return null;
    if (blobs.conflict)
      throw new WikiGenerationError("conflict", "Wiki generation overlaps human text edits");
    if (page.id) {
      const rev = await updateExistingPage(db, input, { ...page, id: page.id }, blobs);
      if (rev) revIds.push(rev);
      continue;
    }
    if (blobs.unchanged) throw new Error("Prepared Wiki page blobs are missing");
    const citations = JSON.stringify(pageCitations(page.sources, input.commitSha));
    await db.execute(query`
      INSERT INTO kabiro.knowledge_page (id, project_id, slug, title, current_revision_id, current_body, generated_body, source_commit_sha, citations, created_by, updated_by, sort_order, icon)
      VALUES (${identity(page.slug)}, ${input.projectID}, ${page.slug}, ${page.title}, ${blobs.revisionID}, ${blobs.mergedBody}, ${blobs.storedGeneratedBody}, ${input.commitSha}, ${citations}::jsonb, ${input.userID}, ${input.userID}, ${input.pages.length + index}, ${page.icon ?? "knowledge"})`);
    await bindWikiAttachments(db, input, blobs.revisionID, blobs.mergedBody);
    revIds.push(blobs.revisionID);
  }
  for (const page of input.output.pages)
    if (!page.id && page.parentSlug)
      await db.execute(query`
        UPDATE kabiro.knowledge_page SET parent_id=${identity(page.parentSlug)}
        WHERE id=${identity(page.slug)}`);
  return revIds;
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
    const [projectRow] = await tx<
      {
        knowledgeState: unknown;
        setupReadiness: Record<string, ProjectSetupReadinessEntry> | null;
      }[]
    >`SELECT knowledge_state AS "knowledgeState", setup_readiness AS "setupReadiness" FROM kabiro.project WHERE id=${input.projectID} FOR NO KEY UPDATE`;
    const knowledgeState = parseKnowledgeState(projectRow?.knowledgeState);
    const activeGen = knowledgeState.generation;
    if (!activeGen || !isRunningGen(activeGen, input.generationID, input.attemptID))
      throw new WikiPublicationConflict("Wiki execution no longer owns publication");
    const locked = await tx<
      { id: string; version: number; revisionId: string | null; state: string }[]
    >`SELECT id, version::int AS version, current_revision_id AS "revisionId", state FROM kabiro.knowledge_page WHERE project_id=${input.projectID} ORDER BY id ASC FOR UPDATE`;
    const lockedById = new Map(locked.map((r) => [r.id, r]));
    const expectedById = new Map(input.pages.map((b) => [b.id, b]));
    const matches =
      locked.length === input.pages.length &&
      locked.every((p) => {
        const b = expectedById.get(p.id);
        return Boolean(
          b && b.version === p.version && b.revisionId === p.revisionId && b.state === p.state,
        );
      }) &&
      input.output.pages.every((g) => {
        if (!g.id) return true;
        const row = lockedById.get(g.id);
        const blobs = prepared.get(pageKey(g));
        return Boolean(
          row &&
            blobs?.expectedVersion === row.version &&
            blobs.expectedRevisionId === row.revisionId,
        );
      });
    if (!matches) return false as const;

    const revIds = await writePublishedPagesIn(db, input, prepared);
    if (!revIds) return false as const;
    const now = new Date().toISOString();
    await saveKnowledgeStateIn(
      db,
      input.projectID,
      {
        ...knowledgeState,
        lastSucceededCommitSha: input.complete
          ? activeGen.sourceCommitSha
          : knowledgeState.lastSucceededCommitSha,
        generation: {
          ...activeGen,
          pageCount: (activeGen.pageCount ?? 0) + revIds.length,
          progress:
            input.complete && activeGen.progress
              ? {
                  ...activeGen.progress,
                  phase: "done",
                  topicsDone: activeGen.progress["topicsTotal"],
                  currentTopic: null,
                }
              : activeGen.progress,
          revisionIds: [...(activeGen.revisionIds ?? []), ...revIds],
          updatedAt: now,
          state: input.complete ? ("succeeded" as const) : activeGen.state,
          completedAt: input.complete ? now : activeGen.completedAt,
        },
      },
      projectRow?.setupReadiness,
      input.complete,
    );
    return selectRawSnapshotsIn(db, input.projectID);
  });
  return rawSnapshots ? decodeSnapshots(rawSnapshots, decodedBodies) : false;
}
