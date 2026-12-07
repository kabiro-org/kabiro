import { and, asc, eq, sql as expression } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { knowledgePage, knowledgeRevision, operation, project } from "#db/schema";
import { mergeGeneratedDocument } from "#domain/knowledge/document-merge";
import type { WikiGenerationOutput, WikiPageSnapshot } from "#domain/knowledge/generation";
import { projectAuthorityIn } from "../access/authority";
import { WikiHumanEditConflict } from "./generation-failure";

export class WikiPublicationConflict extends Error {}

export type WikiPublicationSnapshot = WikiPageSnapshot & { generatedBody: string };

export async function wikiPublicationSnapshotsIn(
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

async function insertNewWikiPages(
  db: ReturnType<typeof drizzleTransaction>,
  input: PublishInput,
  identity: (slug: string) => string,
) {
  for (const page of input.output.pages) {
    if (page.id) continue;
    await db.insert(knowledgePage).values({
      id: identity(page.slug),
      projectId: input.projectID,
      slug: page.slug,
      title: page.title,
      currentBody: page.body,
      generatedBody: page.body,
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
}): Promise<boolean> {
  const { db, input, generated, locked, identity } = params;
  const page = input.pages.find((entry) => entry.id === generated.id);
  const previous = locked.find((entry) => entry.id === generated.id);
  const merged = mergePublicationPage(previous, generated.body);
  if (page && page.title === generated.title && page.body === merged.body) return false;
  const pageID = page?.id ?? identity(generated.slug);
  const revisionID = crypto.randomUUID();
  const citations = generated.sources.map((path) => ({ path, commitSha: input.commitSha }));
  await db.insert(knowledgeRevision).select(
    db
      .select({
        id: expression<string>`${revisionID}::uuid`.as("id"),
        pageId: expression<string>`${pageID}::uuid`.as("page_id"),
        ordinal: expression<number>`coalesce(max(${knowledgeRevision.ordinal}),0)+1`.as("ordinal"),
        kind: expression<"generated">`'generated'::kabiro.knowledge_revision_kind`.as("kind"),
        title: expression<string>`${generated.title}`.as("title"),
        body: expression<string>`${merged.body}`.as("body"),
        generatedBody: expression<string>`${merged.generatedBody}`.as("generated_body"),
        sourceCommitSha: expression<string>`${input.commitSha}`.as("source_commit_sha"),
        citations: expression<unknown>`${JSON.stringify(citations)}::jsonb`.as("citations"),
        generationId: expression<string>`${input.generationID}::uuid`.as("generation_id"),
        createdBy: expression<string>`${input.userID}::uuid`.as("created_by"),
        createdAt: expression<Date>`now()`.as("created_at"),
      })
      .from(knowledgeRevision)
      .where(eq(knowledgeRevision.pageId, pageID)),
  );
  await db
    .update(knowledgePage)
    .set({
      title: generated.title,
      version: expression`${knowledgePage.version}+${page ? 1 : 0}`,
      currentRevisionId: revisionID,
      currentBody: merged.body,
      generatedBody: merged.generatedBody,
      sourceCommitSha: input.commitSha,
      citations,
      updatedAt: expression`now()`,
    })
    .where(eq(knowledgePage.id, pageID));
  if (!page) {
    await db
      .update(knowledgePage)
      .set({ parentId: generated.parentSlug ? identity(generated.parentSlug) : null })
      .where(eq(knowledgePage.id, pageID));
    await db.insert(operation).values({
      id: crypto.randomUUID(),
      kind: "knowledge.page_alias",
      scopeType: "project",
      scopeId: input.projectID,
      idempotencyKey: `knowledge.page_alias:${input.projectID}:${generated.slug}`,
      state: "active",
      payload: {
        projectId: input.projectID,
        slug: generated.slug,
        pageId: pageID,
        createdAt: new Date().toISOString(),
      },
      createdBy: input.userID,
    });
  }
  return true;
}

export async function publishWikiPackage(
  database: ReturnType<typeof createDatabase>,
  input: PublishInput,
) {
  return database.client.begin(async (transaction) => {
    await projectAuthorityIn(transaction, input.userID, input.projectID);
    const db = drizzleTransaction(transaction);
    await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.id, input.projectID))
      .for("update");
    const [intent] = await db
      .select({ id: operation.id })
      .from(operation)
      .where(
        and(
          eq(operation.id, input.generationID),
          eq(operation.kind, "knowledge.generation"),
          eq(expression<string>`${operation.payload}->>'attemptId'`, input.attemptID),
          eq(operation.state, "running"),
        ),
      )
      .for("update");
    if (!intent) throw new WikiPublicationConflict("Wiki execution no longer owns publication");
    const locked = await db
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
    if (hasLockedSnapshotMismatch(locked, input.pages)) return false;
    const pageIds = new Map(input.pages.map((page) => [page.slug, page.id]));
    for (const page of input.output.pages)
      if (!page.id) pageIds.set(page.slug, crypto.randomUUID());
    const identity = (slug: string) => {
      const id = pageIds.get(slug);
      if (!id) throw new Error("Wiki page identity is missing");
      return id;
    };
    await insertNewWikiPages(db, input, identity);
    let count = 0;
    for (const generated of input.output.pages) {
      if (await publishGeneratedPage({ db, input, generated, locked, identity })) count++;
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
      .where(
        and(
          eq(operation.id, input.generationID),
          eq(operation.kind, "knowledge.generation"),
          eq(expression<string>`${operation.payload}->>'attemptId'`, input.attemptID),
          eq(operation.state, "running"),
        ),
      );
    return wikiPublicationSnapshotsIn(db, input.projectID);
  });
}
