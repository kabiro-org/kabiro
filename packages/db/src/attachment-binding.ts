import { asc, inArray } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { attachment } from "#db/schema";
import { attachmentIDs } from "#domain/conversation";

export class AttachmentBindingError extends Error {
  readonly code = "conflict" as const;
  readonly status = 409 as const;
  constructor(message = "Attachment is unavailable in this document context") {
    super(message);
    this.name = "AttachmentBindingError";
  }
}

export async function bindAttachmentReferencesIn(
  db: DbExecutor,
  input: {
    projectId: string;
    actorId: string | null;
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
      (asset.ownerId !== input.actorId && !asset.shared)
    )
      throw new AttachmentBindingError();
  }
  if (input.shared) {
    const updated = await db
      .update(attachment)
      .set({ shared: true })
      .where(inArray(attachment.id, ids))
      .returning({ id: attachment.id });
    if (updated.length !== ids.length) throw new AttachmentBindingError();
  }
}
