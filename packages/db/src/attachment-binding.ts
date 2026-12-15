import { and, asc, eq, inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { attachment, attachmentReference } from "#db/schema";
import { attachmentIDs } from "#domain/conversation";

export type AttachmentBindingDB = Pick<
  ReturnType<typeof createDatabase>["db"],
  "select" | "insert"
>;

export type AttachmentReferenceKind =
  | "ticket"
  | "requirement"
  | "knowledge"
  | "conversation"
  | "feedback"
  | "turn";

class AttachmentContextError extends Error {
  readonly code = "23514";

  constructor(message = "Attachment is unavailable in this document context") {
    super(message);
    this.name = "AttachmentContextError";
  }
}

export async function bindAttachmentReferencesIn(
  db: AttachmentBindingDB,
  input: {
    projectId: string;
    actorId: string | null;
    kind: AttachmentReferenceKind;
    referenceId: string;
    content: string | null | undefined;
    shared: boolean;
  },
): Promise<void> {
  const ids = attachmentIDs(input.content ?? "");
  if (!ids.length) return;
  const assets = await db
    .select({
      id: attachment.id,
      projectId: attachment.projectId,
      state: attachment.state,
      ownerId: attachment.ownerId,
    })
    .from(attachment)
    .where(inArray(attachment.id, ids))
    .orderBy(asc(attachment.id))
    .for("share");
  const byId = new Map(assets.map((a) => [a.id, a]));
  const needSharedCheck = ids.filter((id) => {
    const a = byId.get(id);
    return (
      a && a.projectId === input.projectId && a.state === "ready" && a.ownerId !== input.actorId
    );
  });
  const sharedIds = new Set(
    needSharedCheck.length
      ? (
          await db
            .select({ attachmentId: attachmentReference.attachmentId })
            .from(attachmentReference)
            .where(
              and(
                inArray(attachmentReference.attachmentId, needSharedCheck),
                eq(attachmentReference.shared, true),
              ),
            )
        ).map((r) => r.attachmentId)
      : [],
  );
  for (const id of ids) {
    const asset = byId.get(id);
    if (
      !asset ||
      asset.projectId !== input.projectId ||
      asset.state !== "ready" ||
      (asset.ownerId !== input.actorId && !sharedIds.has(asset.id))
    ) {
      throw new AttachmentContextError();
    }
  }
  await db
    .insert(attachmentReference)
    .values(
      ids.map((attachmentId) => ({
        attachmentId,
        kind: input.kind,
        referenceId: input.referenceId,
        shared: input.shared,
      })),
    )
    .onConflictDoNothing();
}
