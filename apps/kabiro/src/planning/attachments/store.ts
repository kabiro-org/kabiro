import {
  and,
  asc,
  eq,
  exists,
  sql as expression,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  not,
  or,
} from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { attachment, attachmentReference, installationSetting } from "#db/schema";
import { attachmentIDs, attachmentInput } from "#domain/conversation";
import { projectAuthorityIn } from "../../platform/access/authority";
import { readTextBlob, storeTextBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { ConvertedAttachment } from "./conversion";
import {
  ATTACHMENT_STORAGE_SETTING_KEY,
  type AttachmentConverter,
  type AttachmentDatabase,
  type AttachmentLimits,
  type AttachmentObjects,
  type AttachmentRow,
  attachmentDigest,
  attachmentFields,
  attachmentSummaryFromRow,
  configuredAttachmentLimits,
  createAttachmentObjects,
  readableAttachmentIn,
  readVerifiedAttachmentBytes,
  requireReadyProjectAttachmentIn,
  type StoredAttachmentObject,
} from "./store-context";

export {
  attachmentContextIn,
  configuredAttachmentLimits,
  freezeAttachmentContextIn,
  freezeFeedbackAttachmentsIn,
  readableAttachmentIn,
} from "./store-context";

const USER_VISIBLE_CONVERSION_ERROR =
  /^(?:The file content|This (?:image|PDF|DOCX)|Text files|Extracted text|Image processing|Use a regular DOCX|File processing)/;

const CONVERSION_WORKER_URL = new URL("./conversion-worker.ts", import.meta.url).href;
let activeConversions = 0;
const queuedConversions: Array<() => void> = [];

export async function processAttachment(
  data: Uint8Array,
  mediaType: string,
): Promise<ConvertedAttachment> {
  if (activeConversions >= 2) {
    if (queuedConversions.length >= 8)
      throw new Error(
        "File processing is busy. Retry the upload explicitly after another file finishes.",
      );
    await new Promise<void>((resolve) => queuedConversions.push(resolve));
  } else {
    activeConversions++;
  }
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    worker = new globalThis.Worker(CONVERSION_WORKER_URL, { env: {}, preload: [] });
    const running = worker;
    return await new Promise<ConvertedAttachment>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("File processing timed out. Attach a smaller document.")),
        60_000,
      );
      running.onmessage = (
        event: MessageEvent<{ result?: ConvertedAttachment; error?: string }>,
      ) => {
        if (event.data.result) resolve(event.data.result);
        else reject(new Error(event.data.error ?? "File processing failed."));
      };
      running.onerror = () =>
        reject(new Error("File processing failed. Check the document and try again."));
      running.postMessage({ data, mediaType });
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    worker?.terminate();
    const next = queuedConversions.shift();
    if (next) next();
    else activeConversions--;
  }
}

const activeUploadWhere = (id: string, token: string, checkExpiry = true) =>
  and(
    eq(attachment.id, id),
    eq(attachment.state, "uploading"),
    eq(attachment.uploadToken, token),
    checkExpiry ? gt(attachment.uploadExpiresAt, expression`clock_timestamp()`) : undefined,
  );

const storageIdCache = new WeakMap<AttachmentDatabase, Promise<string>>();
function attachmentStorageId(database: AttachmentDatabase): Promise<string> {
  const cached = storageIdCache.get(database);
  if (cached) return cached;
  const pending = (async () => {
    const [s] = await database.db
      .select({ key: installationSetting.key, payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, ATTACHMENT_STORAGE_SETTING_KEY));
    if (!s) throw new Error("Attachment storage identity is unavailable");
    return typeof s.payload["id"] === "string" && s.payload["id"].length > 0
      ? s.payload["id"]
      : s.key;
  })();
  pending.catch(() => storageIdCache.get(database) === pending && storageIdCache.delete(database));
  storageIdCache.set(database, pending);
  return pending;
}

async function beginAttachmentUpload(
  database: AttachmentDatabase,
  limits: AttachmentLimits,
  userID: string,
  raw: unknown,
) {
  const input = attachmentInput.parse(raw);
  if (input.bytes > limits.fileBytes)
    throw new CommandError("conflict", `Each file must be at most ${limits.fileBytes} bytes.`);
  if (/[\\/\r\n\0]/.test(input.name))
    throw new CommandError("conflict", "Use a plain file name without path separators.");
  return database.client.begin(async (sql) => {
    await projectAuthorityIn(sql, userID, input.projectId);
    const [inserted] = await drizzleTransaction(sql)
      .insert(attachment)
      .values({
        id: input.id,
        projectId: input.projectId,
        ownerId: userID,
        draftId: input.draftId ?? null,
        name: input.name,
        mediaType: input.mediaType,
        sha256: input.sha256,
        byteLength: input.bytes,
        reservedBytes: input.bytes,
        state: "uploading",
      })
      .onConflictDoNothing({ target: attachment.id })
      .returning({ id: attachment.id });
    const row = await readableAttachmentIn(sql, userID, input.id);
    if (
      !inserted &&
      (row.ownerId !== userID ||
        row.projectId !== input.projectId ||
        row.name !== input.name ||
        row.mediaType !== input.mediaType ||
        row.sha256 !== input.sha256 ||
        row.bytes !== input.bytes ||
        row.draftId !== (input.draftId ?? null))
    )
      throw new CommandError("conflict", "The upload identity was reused with different content.");
    return attachmentSummaryFromRow(row);
  });
}

async function uploadAttachmentData(
  database: AttachmentDatabase,
  objects: AttachmentObjects,
  convert: AttachmentConverter,
  userID: string,
  id: string,
  data: Uint8Array,
) {
  const token = crypto.randomUUID();
  let uploadDigest: string | undefined;
  const row = await database.client.begin(async (sql) => {
    const r = await readableAttachmentIn(sql, userID, id, true);
    if (r.ownerId !== userID) throw new CommandError("not-found", "Upload not found");
    if (r.bytes !== data.byteLength)
      throw new CommandError(
        "conflict",
        "The upload does not match its recorded size and content hash.",
      );
    uploadDigest = attachmentDigest(data);
    if (r.sha256 !== uploadDigest)
      throw new CommandError(
        "conflict",
        "The upload does not match its recorded size and content hash.",
      );
    if (r.state === "ready") return r;
    const [claimed] = await drizzleTransaction(sql)
      .update(attachment)
      .set({
        state: "uploading",
        failure: null,
        uploadToken: token,
        uploadExpiresAt: expression`now()+interval '90 seconds'`,
      })
      .where(
        and(
          eq(attachment.id, id),
          inArray(attachment.state, ["uploading", "failed"]),
          or(isNull(attachment.uploadToken), lt(attachment.uploadExpiresAt, expression`now()`)),
        ),
      )
      .returning({ id: attachment.id });
    if (!claimed)
      throw new CommandError(
        "conflict",
        "This file is already being processed. Check its status before retrying.",
      );
    return r;
  });
  if (row.state === "ready") return attachmentSummaryFromRow(row);
  let conversionComplete = false;
  try {
    const converted = await convert(data, row.mediaType);
    conversionComplete = true;
    const parts = [{ name: row.name, mediaType: row.mediaType, data }, ...converted.previews];
    const storageId = await attachmentStorageId(database);
    const manifest: StoredAttachmentObject[] = parts.map((p, i) => {
      const sha256 = i === 0 ? (uploadDigest ?? row.sha256) : attachmentDigest(p.data);
      return {
        key: `kabiro-attachments/${storageId}/${id}/${i}-${sha256}`,
        name: p.name,
        mediaType: p.mediaType,
        bytes: p.data.byteLength,
        sha256,
      };
    });
    const reserved =
      manifest.reduce((sum, i) => sum + i.bytes, 0) + Buffer.byteLength(converted.text);
    const storedText = await storeTextBlob("attachment-text", converted.text);
    if (
      row.objects.length > 0 &&
      ((await readTextBlob(row.text)) !== converted.text ||
        row.objects.length !== manifest.length ||
        !row.objects.every(
          (p, i) =>
            p.key === manifest[i]?.key &&
            p.sha256 === manifest[i]?.sha256 &&
            p.bytes === manifest[i]?.bytes &&
            p.mediaType === manifest[i]?.mediaType,
        ))
    )
      throw new CommandError(
        "conflict",
        "This upload already has a different recorded processing result. Choose the file again to start a new upload; the original intent is retained.",
      );
    await database.client.begin(async (sql) => {
      await projectAuthorityIn(sql, userID, row.projectId);
      const [updated] = await drizzleTransaction(sql)
        .update(attachment)
        .set({
          reservedBytes: reserved,
          objects: manifest,
          textContent: storedText,
          textCharacters: converted.text.length,
          uploadExpiresAt: expression`clock_timestamp()+interval '90 seconds'`,
        })
        .where(activeUploadWhere(id, token))
        .returning({ id: attachment.id });
      if (!updated) throw new CommandError("conflict", "This upload no longer owns publication.");
    });
    await runBounded(parts, 16, async (part, i) => {
      const stored = manifest[i];
      if (!stored) throw new Error("Attachment processing lost its recorded object");
      await objects.put(stored.key, part.data, part.mediaType);
    });
    return await database.client.begin(async (sql) => {
      await projectAuthorityIn(sql, userID, row.projectId);
      const [published] = await drizzleTransaction(sql)
        .update(attachment)
        .set({
          state: "ready",
          completedAt: expression`now()`,
          uploadToken: null,
          uploadExpiresAt: null,
        })
        .where(activeUploadWhere(id, token))
        .returning({ id: attachment.id });
      if (!published)
        throw new CommandError("conflict", "Attachment publication is no longer current.");
      return attachmentSummaryFromRow(await readableAttachmentIn(sql, userID, id));
    });
  } catch (cause) {
    const message =
      cause instanceof CommandError
        ? cause.message
        : !conversionComplete &&
            cause instanceof Error &&
            USER_VISIBLE_CONVERSION_ERROR.test(cause.message)
          ? cause.message.slice(0, 500)
          : "File storage or processing is unavailable. Your document was not published. Retry the upload explicitly.";
    await database.db
      .update(attachment)
      .set({ state: "failed", failure: message, uploadToken: null, uploadExpiresAt: null })
      .where(activeUploadWhere(id, token, false));
    if (cause instanceof CommandError) throw cause;
    throw new CommandError("conflict", message);
  }
}

export async function assertMessageAttachmentsIn(
  sql: DatabaseTransaction,
  projectID: string,
  userID: string,
  content: string,
) {
  let bytes = 0;
  for (const id of attachmentIDs(content))
    bytes += (
      await requireReadyProjectAttachmentIn(
        sql,
        userID,
        projectID,
        id,
        "conflict",
        "A message attachment is not ready in this Project.",
      )
    ).bytes;
  if (bytes > configuredAttachmentLimits().messageBytes)
    throw new CommandError(
      "conflict",
      "The attachments in this message exceed the configured message size limit.",
    );
}

async function readAttachmentResponse(
  database: AttachmentDatabase,
  objects: AttachmentObjects,
  userID: string,
  id: string,
  page?: number,
) {
  const asset = await readableAttachmentIn(database.db, userID, id);
  if (asset.state !== "ready") throw new CommandError("conflict", "The attachment is not ready.");
  const part = asset.objects[page === undefined ? 0 : page + 1];
  if (!part) throw new CommandError("not-found", "Attachment page not found");
  const bytes = await readVerifiedAttachmentBytes(objects, part);
  return new Response(new Uint8Array(bytes).buffer, {
    headers: {
      "content-type": part.mediaType,
      "content-length": String(bytes.byteLength),
      "content-disposition": `${part.mediaType.startsWith("image/") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(asset.name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

async function readAttachmentContentForModel(
  objects: AttachmentObjects,
  asset: AttachmentRow,
  page = 0,
  offset = 0,
) {
  z.number().int().nonnegative().parse(page);
  z.number().int().nonnegative().parse(offset);
  const preview = asset.objects[page + 1];
  if (page > 0 && !preview) throw new CommandError("not-found", "Attachment page not found");
  if (asset.textCharacters !== null && offset > asset.textCharacters)
    z.number().int().nonnegative().max(asset.textCharacters).parse(offset);
  const [text, image] = await Promise.all([
    readTextBlob(asset.text),
    preview ? readVerifiedAttachmentBytes(objects, preview) : Promise.resolve(undefined),
  ]);
  z.number().int().nonnegative().max(text.length).parse(offset);
  if (offset > 0 && text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff)
    throw new CommandError(
      "conflict",
      "Use a returned nextOffset rather than splitting a Unicode character.",
    );
  let end = Math.min(text.length, offset + 16000);
  if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff)
    end--;
  return {
    id: asset.id,
    name: asset.name,
    sha256: asset.sha256,
    pages: asset.objects.length - 1,
    page: preview ? page : null,
    imageLabel: preview?.name ?? null,
    text: text.slice(offset, end),
    nextOffset: text.length > end ? end : null,
    ...(image
      ? { image: Buffer.from(image).toString("base64"), mediaType: "image/jpeg" as const }
      : {}),
  };
}

async function sweepUnreferencedAttachments(
  database: AttachmentDatabase,
  objects: AttachmentObjects,
): Promise<boolean> {
  const candidates = await database.db
    .select({ id: attachment.id })
    .from(attachment)
    .where(
      and(
        inArray(attachment.state, ["uploading", "failed", "ready", "deleting"]),
        lt(attachment.createdAt, expression`now()-interval '1 day'`),
        or(isNull(attachment.uploadExpiresAt), lt(attachment.uploadExpiresAt, expression`now()`)),
        not(
          exists(
            database.db
              .select({ id: attachmentReference.attachmentId })
              .from(attachmentReference)
              .where(eq(attachmentReference.attachmentId, attachment.id)),
          ),
        ),
      ),
    )
    .orderBy(asc(attachment.createdAt), asc(attachment.id))
    .limit(100);
  let swept = false;
  for (const c of candidates) {
    const row = await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [r] = await db
        .select({ objects: attachmentFields.objects })
        .from(attachment)
        .where(and(eq(attachment.id, c.id), ne(attachment.state, "deleted")))
        .for("update");
      const [ref] = await db
        .select({ attachmentId: attachmentReference.attachmentId })
        .from(attachmentReference)
        .where(eq(attachmentReference.attachmentId, c.id))
        .limit(1);
      if (!r || ref) return undefined;
      await db.update(attachment).set({ state: "deleting" }).where(eq(attachment.id, c.id));
      return r;
    });
    if (!row) continue;
    swept = true;
    await runBounded(row.objects, 16, (obj) => objects.remove(obj.key));
    await database.db
      .update(attachment)
      .set({ state: "deleted", textContent: "", textCharacters: 0, deletedAt: expression`now()` })
      .where(and(eq(attachment.id, c.id), eq(attachment.state, "deleting")));
  }
  return swept;
}

export function createAttachmentStore(
  database: AttachmentDatabase,
  objects: AttachmentObjects = createAttachmentObjects(),
  convert: AttachmentConverter = processAttachment,
) {
  const limits = configuredAttachmentLimits();
  return {
    limits,
    begin: (userID: string, raw: unknown) => beginAttachmentUpload(database, limits, userID, raw),
    upload: (userID: string, id: string, data: Uint8Array) =>
      uploadAttachmentData(database, objects, convert, userID, id, data),
    metadata: async (userID: string, id: string) =>
      attachmentSummaryFromRow(await readableAttachmentIn(database.db, userID, id)),
    read: (userID: string, id: string, page?: number) =>
      readAttachmentResponse(database, objects, userID, id, page),
    modelReadAsset: (asset: AttachmentRow, page = 0, offset = 0) =>
      readAttachmentContentForModel(objects, asset, page, offset),
    sweep: () => sweepUnreferencedAttachments(database, objects),
  };
}
