import { and, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { attachment, attachmentReference } from "#db/schema";
import { attachmentIDs } from "#domain/conversation/attachments";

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
  for (const id of ids) {
    const [asset] = await db
      .select({
        id: attachment.id,
        projectId: attachment.projectId,
        state: attachment.state,
        ownerId: attachment.ownerId,
      })
      .from(attachment)
      .where(eq(attachment.id, id))
      .for("share");
    let sharedReference = false;
    if (
      asset &&
      asset.projectId === input.projectId &&
      asset.state === "ready" &&
      asset.ownerId !== input.actorId
    ) {
      const [existing] = await db
        .select({ attachmentId: attachmentReference.attachmentId })
        .from(attachmentReference)
        .where(
          and(eq(attachmentReference.attachmentId, asset.id), eq(attachmentReference.shared, true)),
        )
        .limit(1);
      sharedReference = Boolean(existing);
    }
    if (
      !asset ||
      asset.projectId !== input.projectId ||
      asset.state !== "ready" ||
      (asset.ownerId !== input.actorId && !sharedReference)
    ) {
      throw new AttachmentContextError();
    }
    await db
      .insert(attachmentReference)
      .values({
        attachmentId: asset.id,
        kind: input.kind,
        referenceId: input.referenceId,
        shared: input.shared,
      })
      .onConflictDoNothing();
  }
}
