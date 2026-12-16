import { sql as query } from "drizzle-orm";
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
  createDefaultModelConnections,
  type createModelConnections,
  type createModelSettingsController,
} from "../../agents/models/api";
import { installationPlanningConnection } from "../../agents/models/resolver";
import { projectAuthorityIn } from "../../platform/access/authority";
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

class WikiPublicationRetry extends Error {}

async function saveKnowledgeStateIn(
  db: ReturnType<typeof drizzleTransaction>,
  projectID: string,
  state: ReturnType<typeof parseKnowledgeState>,
  setupReadiness?: Record<string, ProjectSetupReadinessEntry> | null,
  settle = false,
  guard?: { generationID: string; attemptID: string; requireRunning?: boolean },
) {
  const settledWiki = settle
    ? settleWikiSetupReadiness(setupReadiness, state.generation, new Date().toISOString())?.["wiki"]
    : null;
  const rows = await db.execute<{ id: string }>(query`
    UPDATE kabiro.project
    SET knowledge_state =
      ${
        settle && state.lastSucceededCommitSha
          ? query`jsonb_set(jsonb_set(COALESCE(knowledge_state, '{}'::jsonb), ARRAY['generation'], ${JSON.stringify(state.generation)}::text::jsonb, true), ARRAY['lastSucceededCommitSha'], ${JSON.stringify(state.lastSucceededCommitSha)}::text::jsonb, true)`
          : query`jsonb_set(COALESCE(knowledge_state, '{}'::jsonb), ARRAY['generation'], ${JSON.stringify(state.generation)}::text::jsonb, true)`
      },
      setup_readiness =
      ${
        settledWiki
          ? query`jsonb_set(COALESCE(setup_readiness, '{}'::jsonb), ARRAY['wiki'], ${JSON.stringify(settledWiki)}::text::jsonb, true)`
          : query`setup_readiness`
      }
    WHERE id=${projectID}
      ${
        guard
          ? query`AND knowledge_state->'generation'->>'id' = ${guard.generationID}
                  AND knowledge_state->'generation'->>'attemptId' = ${guard.attemptID}
                  ${guard.requireRunning ? query`AND knowledge_state->'generation'->>'state' = 'running'` : query``}`
          : query``
      }
    RETURNING id`);
  if (guard && rows.length === 0)
    throw new WikiPublicationConflict("Wiki execution no longer owns publication");
  await notifyInvalidation(
    db,
    settledWiki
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
  modelConnections: ModelConnectionsController = createDefaultModelConnections(database),
) {
  const settings = await models.getInherited(generation.projectID, generation.userID);
  const modelId = generation.modelId ?? settings.projectEffective.planning.modelId;
  if (!settings.projectEffective.planning.models.includes(modelId))
    throw new Error("Wiki model is no longer approved");
  const ref = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [row] = await sql<{ knowledgeState: unknown }[]>`
      SELECT knowledge_state AS "knowledgeState" FROM kabiro.project WHERE id=${generation.projectID}`;
    const state = parseKnowledgeState(row?.knowledgeState);
    const cur = state.generation;
    if (!cur || cur.id !== generationID || cur.attemptId !== attemptId)
      throw new Error("Wiki execution changed");
    const pinned =
      cur.modelConnectionId && cur.modelConnectionVersion
        ? { connectionID: cur.modelConnectionId, version: cur.modelConnectionVersion }
        : await modelConnections.reference("planning", sql);
    await saveKnowledgeStateIn(
      db,
      generation.projectID,
      {
        ...state,
        generation: {
          ...cur,
          modelId,
          modelConnectionId: pinned?.connectionID ?? null,
          modelConnectionVersion: pinned?.version ?? null,
          updatedAt: new Date().toISOString(),
        },
      },
      undefined,
      false,
      { generationID, attemptID: attemptId },
    );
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

export const wikiPublicationSnapshotsIn = async (
  db: Pick<ReturnType<typeof createDatabase>["db"], "execute">,
  projectID: string,
) => selectRawSnapshotsIn(db, projectID);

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

async function preparePageBlobs(database: ReturnType<typeof createDatabase>, input: PublishInput) {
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
        const merged = mergeGeneratedDocument(prev.generatedBody, prev.body, page.body);
        if (merged.conflict) return void prepared.set(key, { conflict: true, ...expected });
        const snap = snapById.get(page.id);
        if (snap && snap.title === page.title && snap.body === merged.body)
          return void prepared.set(key, { conflict: false, unchanged: true, ...expected });
        [mergedBody, generatedBody] = [merged.body, merged.generatedBody];
      }
      const revisionID = crypto.randomUUID();
      const storedGeneratedBody = generatedBody;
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
        WHERE id=${page.id}
          AND version=${blobs.expectedVersion}
          AND current_revision_id IS NOT DISTINCT FROM ${blobs.expectedRevisionId ?? null}
          AND (icon IS NULL OR icon='knowledge')`);
    return null;
  }
  const citations = JSON.stringify(pageCitations(page.sources, input.commitSha));
  const updated = await db.execute<{ id: string }>(query`
    UPDATE kabiro.knowledge_page
    SET title=${page.title}, version=version+1, current_revision_id=${blobs.revisionID},
      current_body=${blobs.mergedBody}, generated_body=${blobs.storedGeneratedBody},
      source_commit_sha=${input.commitSha}, citations=${citations}::text::jsonb,
      icon=CASE WHEN ${icon}::text IS NOT NULL AND (icon IS NULL OR icon='knowledge') THEN ${icon}::text ELSE icon END,
      updated_at=now(), updated_by=${input.userID}
    WHERE id=${page.id}
      AND version=${blobs.expectedVersion}
      AND current_revision_id IS NOT DISTINCT FROM ${blobs.expectedRevisionId ?? null}
    RETURNING id`);
  if (updated.length === 0) throw new WikiPublicationRetry();
  await bindWikiAttachments(db, input, blobs.revisionID, blobs.mergedBody);
  return blobs.revisionID;
}

async function writePublishedPagesIn(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  prepared: ReadonlyMap<string, PreparedBlobs>,
): Promise<string[]> {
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
    if (!blobs) throw new WikiPublicationRetry();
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
      VALUES (${identity(page.slug)}, ${input.projectID}, ${page.slug}, ${page.title}, ${blobs.revisionID}, ${blobs.mergedBody}, ${blobs.storedGeneratedBody}, ${input.commitSha}, ${citations}::text::jsonb, ${input.userID}, ${input.userID}, ${input.pages.length + index}, ${page.icon ?? "knowledge"})`);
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
  const prepared = await preparePageBlobs(database, input);
  try {
    return await database.client.begin(async (tx) => {
      await projectAuthorityIn(tx, input.userID, input.projectID);
      const db = drizzleTransaction(tx);
      const [projectRow] = await tx<
        {
          knowledgeState: unknown;
          setupReadiness: Record<string, ProjectSetupReadinessEntry> | null;
        }[]
      >`SELECT knowledge_state AS "knowledgeState", setup_readiness AS "setupReadiness" FROM kabiro.project WHERE id=${input.projectID}`;
      const knowledgeState = parseKnowledgeState(projectRow?.knowledgeState);
      const activeGen = knowledgeState.generation;
      if (!activeGen || !isRunningGen(activeGen, input.generationID, input.attemptID))
        throw new WikiPublicationConflict("Wiki execution no longer owns publication");
      const locked = await tx<
        { id: string; version: number; revisionId: string | null; state: string }[]
      >`SELECT id, version::int AS version, current_revision_id AS "revisionId", state FROM kabiro.knowledge_page WHERE project_id=${input.projectID} ORDER BY id ASC`;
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
      if (!matches) throw new WikiPublicationRetry();

      const revIds = await writePublishedPagesIn(db, input, prepared);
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
        { generationID: input.generationID, attemptID: input.attemptID, requireRunning: true },
      );
      return selectRawSnapshotsIn(db, input.projectID);
    });
  } catch (cause) {
    if (cause instanceof WikiPublicationRetry) return false;
    throw cause;
  }
}
