import { and, eq, sql as expression } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage } from "#db/schema";
import { knowledgeEditInput } from "#domain/knowledge";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

const pageEditColumns = {
  projectId: knowledgePage.projectId,
  title: knowledgePage.title,
  body: knowledgePage.currentBody,
  revisionId: knowledgePage.currentRevisionId,
  version: knowledgePage.version,
};

// One versioned write boundary for the editor and an explicitly accepted
// learning edit. The surrounding command owns its atomic receipt.
export async function editKnowledgeIn(
  sql: DatabaseTransaction,
  pageID: string,
  input: typeof knowledgeEditInput._output,
  userID: string,
  revisionID: string = crypto.randomUUID(),
) {
  knowledgeEditInput.parse(input);
  const db = drizzleTransaction(sql);
  const activePage = and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active"));
  const [page] = await db.select(pageEditColumns).from(knowledgePage).where(activePage);
  if (!page) throw new CommandError("not-found", "Wiki page not found");
  await projectAuthorityIn(sql, userID, page.projectId);
  if (page.title === input.title && page.body === input.body)
    return {
      id: pageID,
      version: page.version,
      title: page.title,
      body: page.body,
      revisionId: page.revisionId,
    };
  if (page.version !== input.expectedVersion)
    throw new CommandError("conflict", "Wiki Page changed. Reload it before saving.");

  await bindAttachmentReferencesIn(db, {
    projectId: page.projectId,
    actorId: userID,
    kind: "knowledge",
    referenceId: revisionID,
    content: input.body,
    shared: true,
  });
  const [updated] = await db
    .update(knowledgePage)
    .set({
      title: input.title,
      currentBody: input.body,
      currentRevisionId: revisionID,
      version: expression`${knowledgePage.version}+1`,
      updatedAt: expression`now()`,
      updatedBy: userID,
    })
    .where(and(activePage, eq(knowledgePage.version, input.expectedVersion)))
    .returning({ id: knowledgePage.id });
  if (!updated) throw new CommandError("conflict", "Wiki Page changed. Reload it before saving.");
  await notifyInvalidation(db, { projectId: page.projectId, scope: "knowledge" });
  return {
    id: pageID,
    version: page.version + 1,
    title: input.title,
    body: input.body,
    revisionId: revisionID,
  };
}

export async function editKnowledge(
  database: ReturnType<typeof createDatabase>,
  pageID: string,
  input: typeof knowledgeEditInput._output,
  userID: string,
) {
  knowledgeEditInput.parse(input);
  return database.client.begin((sql) => editKnowledgeIn(sql, pageID, input, userID));
}
