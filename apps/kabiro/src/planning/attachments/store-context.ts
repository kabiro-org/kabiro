import { eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { attachment } from "#db/schema";
import { type AttachmentSummary, attachmentLimits } from "#domain/conversation";
import { projectAuthorityIn } from "../../platform/access/authority";
import type { PrivateObjects } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import type { ConvertedAttachment } from "./conversion";

export {
  createPrivateObjects as createAttachmentObjects,
  objectDigest as attachmentDigest,
} from "../../platform/storage/objects";

export type AttachmentObjects = Pick<PrivateObjects, "put" | "read" | "remove"> &
  Partial<Pick<PrivateObjects, "open">>;
export type AttachmentDatabase = ReturnType<typeof createDatabase>;
export type StoredAttachmentObject = (typeof attachment.$inferSelect)["objects"][number];
export type AttachmentConverter = (
  data: Uint8Array,
  mediaType: string,
) => Promise<ConvertedAttachment>;

export const ATTACHMENT_STORAGE_SETTING_KEY = "attachment_storage";
const attachmentMetaFields = {
  id: attachment.id,
  projectId: attachment.projectId,
  ownerId: attachment.ownerId,
  draftId: attachment.draftId,
  shared: attachment.shared,
  name: attachment.name,
  mediaType: attachment.mediaType,
  bytes: attachment.byteLength,
  sha256: attachment.sha256,
  state: attachment.state,
  failure: attachment.failure,
  textCharacters: attachment.textCharacters,
  objects: attachment.objects,
};
export const attachmentFields = {
  ...attachmentMetaFields,
  text: attachment.textContent,
};
export type AttachmentRow = {
  id: string;
  projectId: string;
  ownerId: string;
  draftId: string | null;
  shared: boolean;
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  state: (typeof attachment.$inferSelect)["state"];
  failure: string | null;
  text: string;
  textCharacters: number | null;
  objects: StoredAttachmentObject[];
};

export function configuredAttachmentLimits() {
  const value = (name: keyof typeof attachmentLimits) => {
    const env = `KABIRO_ATTACHMENT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
    const raw = process.env[env];
    const bytes = raw === undefined ? attachmentLimits[name] : Number(raw);
    if (!Number.isSafeInteger(bytes) || bytes < 1)
      throw new Error(`${env} must be a positive safe integer number of bytes`);
    return bytes;
  };
  return { fileBytes: value("fileBytes"), messageBytes: value("messageBytes") };
}

export const attachmentSummaryFromRow = (row: AttachmentRow): AttachmentSummary => ({
  id: row.id,
  name: row.name,
  mediaType: row.mediaType,
  bytes: row.bytes,
  sha256: row.sha256,
  state: row.state,
  failure: row.failure,
  pages: Math.max(0, row.objects.length - 1),
});

export async function readableAttachmentIn(
  db: DbExecutor,
  userID: string,
  id: string,
  options?: { readonly includeText?: boolean },
): Promise<AttachmentRow> {
  const [row] = await db
    .select(options?.includeText ? attachmentFields : attachmentMetaFields)
    .from(attachment)
    .where(eq(attachment.id, z.uuid().parse(id)));
  if (!row) throw new CommandError("not-found", "Attachment not found");
  await projectAuthorityIn(db, userID, row.projectId);
  if (
    row.state === "deleted" ||
    row.state === "deleting" ||
    (row.ownerId !== userID && !row.shared)
  )
    throw new CommandError("not-found", "Attachment not found");
  return { ...row, text: "text" in row && typeof row.text === "string" ? row.text : "" };
}

export async function requireReadyProjectAttachmentIn(
  db: DbExecutor,
  userID: string,
  projectID: string,
  id: string,
  code: "conflict" | "not-found",
  message: string,
  options?: { readonly includeText?: boolean },
) {
  const asset = await readableAttachmentIn(db, userID, id, options);
  if (asset.projectId !== projectID || asset.state !== "ready")
    throw new CommandError(code, message);
  return asset;
}
