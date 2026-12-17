import { asc, inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { attachment } from "#db/schema";
import { attachmentIDs } from "#domain/conversation";

export type AttachmentBindingDB = Pick<
  ReturnType<typeof createDatabase>["db"],
  "select" | "update"
>;

export type AttachmentReferenceKind =
  "ticket" | "requirement" | "knowledge" | "conversation" | "feedback" | "turn";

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
      shared: attachment.shared,
    })
    .from(attachment)
    .where(inArray(attachment.id, ids))
    .orderBy(asc(attachment.id));
  const byId = new Map(assets.map((a) => [a.id, a]));
  for (const id of ids) {
    const asset = byId.get(id);
    if (
      !asset ||
      asset.projectId !== input.projectId ||
      asset.state !== "ready" ||
      (asset.ownerId !== input.actorId && !asset.shared)
    ) {
      throw new AttachmentContextError();
    }
  }
  if (input.shared) {
    await db.update(attachment).set({ shared: true }).where(inArray(attachment.id, ids));
  }
}
