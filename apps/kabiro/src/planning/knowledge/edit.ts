import { and, eq, sql as expression } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type KnowledgeRevisionRecord, knowledgePage } from "#db/schema";
import { knowledgeEditInput } from "#domain/knowledge";
import { projectAuthorityIn } from "../../platform/access/authority";
import {
  type BlobRef,
  type PrivateObjects,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";

export const MAX_KNOWLEDGE_REVISIONS = 10;

export async function storeKnowledgeRevisions(
  revisions: KnowledgeRevisionRecord[],
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<KnowledgeRevisionRecord[]> {
  // Drizzle types jsonb columns as their domain shape while runtime storage may
  // persist an S3 BlobRef envelope that readKnowledgeRevisions transparently decodes.
  const stored: BlobRef | KnowledgeRevisionRecord[] = await storeJsonBlob(
    "wiki-revisions",
    revisions,
    options,
  );
  return stored as unknown as KnowledgeRevisionRecord[];
}

export async function readKnowledgeRevisions(
  stored: KnowledgeRevisionRecord[] | BlobRef | null | undefined,
  options?: { objects?: PrivateObjects },
): Promise<KnowledgeRevisionRecord[]> {
  if (stored === null || stored === undefined) return [];
  const decoded = await readJsonBlob<KnowledgeRevisionRecord[]>(stored, options);
  return Array.isArray(decoded) ? decoded : [];
}

function nextKnowledgeRevisionOrdinal(revisions: readonly KnowledgeRevisionRecord[]): number {
  let max = 0;
  for (const revision of revisions) {
    if (revision.ordinal > max) max = revision.ordinal;
  }
  return max + 1;
}

export function appendKnowledgeRevision(
  revisions: readonly KnowledgeRevisionRecord[] | null | undefined,
  entry: Omit<KnowledgeRevisionRecord, "ordinal" | "createdAt"> & {
    ordinal?: number;
    createdAt?: string;
  },
): { record: KnowledgeRevisionRecord; revisions: KnowledgeRevisionRecord[] } {
  const existing = Array.isArray(revisions) ? revisions : [];
  const record: KnowledgeRevisionRecord = {
    ...entry,
    ordinal: entry.ordinal ?? nextKnowledgeRevisionOrdinal(existing),
    createdAt: entry.createdAt ?? new Date().toISOString(),
  };
  const combined = [...existing, record];
  const bounded =
    combined.length > MAX_KNOWLEDGE_REVISIONS ? combined.slice(-MAX_KNOWLEDGE_REVISIONS) : combined;
  return { record, revisions: bounded };
}

// One versioned write boundary for the editor, restoration and an explicitly
// accepted learning edit. The surrounding command owns its atomic receipt.
export async function editKnowledgeIn(
  sql: DatabaseTransaction,
  pageID: string,
  input: typeof knowledgeEditInput._output,
  userID: string,
  restoring = false,
  revisionID: string = crypto.randomUUID(),
  preStoredRevisions?: {
    expectedVersion: number;
    expectedRevisionId: string | null;
    stored: KnowledgeRevisionRecord[];
  },
) {
  knowledgeEditInput.parse(input);
  // Public commands already normalize authored input. A targeted learning edit
  // supplies the saved title verbatim and must not normalize unrelated text.
  const value = input;
  const db = drizzleTransaction(sql);
  const [scope] = await db
    .select({ projectId: knowledgePage.projectId })
    .from(knowledgePage)
    .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")));
  if (!scope) throw new CommandError("not-found", "Wiki page not found");
  await projectAuthorityIn(sql, userID, scope.projectId);
  const [page] = await db
    .select({
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      revisionId: knowledgePage.currentRevisionId,
      version: knowledgePage.version,
      commitSha: knowledgePage.sourceCommitSha,
      citations: knowledgePage.citations,
      revisions: knowledgePage.revisions,
    })
    .from(knowledgePage)
    .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")))
    .for("update");
  if (!page) throw new CommandError("not-found", "Wiki page not found");
  if (!restoring && page.title === value.title && page.body === value.body)
    return {
      id: pageID,
      version: page.version,
      title: page.title,
      body: page.body,
      revisionId: page.revisionId,
    };
  if (page.version !== value.expectedVersion)
    throw new CommandError("conflict", "Wiki Page changed. Reload it before saving.");
  let storedRevisions: KnowledgeRevisionRecord[];
  if (
    preStoredRevisions &&
    preStoredRevisions.expectedVersion === page.version &&
    preStoredRevisions.expectedRevisionId === page.revisionId
  ) {
    storedRevisions = preStoredRevisions.stored;
  } else {
    const existingRevisions = await readKnowledgeRevisions(page.revisions);
    const { revisions: nextRevisions } = appendKnowledgeRevision(existingRevisions, {
      id: revisionID,
      kind: "human",
      title: value.title,
      body: value.body,
      sourceCommitSha: page.commitSha,
      citations: page.citations,
      generationId: null,
      createdBy: userID,
    });
    storedRevisions = await storeKnowledgeRevisions(nextRevisions);
  }
  await bindAttachmentReferencesIn(db, {
    projectId: scope.projectId,
    actorId: userID,
    kind: "knowledge",
    referenceId: revisionID,
    content: value.body,
    shared: true,
  });
  await db
    .update(knowledgePage)
    .set({
      title: value.title,
      currentBody: value.body,
      currentRevisionId: revisionID,
      revisions: storedRevisions,
      version: expression`${knowledgePage.version}+1`,
      updatedAt: expression`now()`,
    })
    .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.version, value.expectedVersion)));
  await notifyInvalidation(db, { projectId: scope.projectId, scope: "knowledge" });
  return {
    id: pageID,
    version: page.version + 1,
    title: value.title,
    body: value.body,
    revisionId: revisionID,
  };
}
