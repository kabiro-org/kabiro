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
import { createIsolatedWorkerRunner } from "../isolated-worker";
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

const attachmentWorker = createIsolatedWorkerRunner({
  scriptURL: new URL("./conversion-worker.ts", import.meta.url).href,
  maxConcurrent: 2,
  timeoutMs: 60_000,
  busyError: () =>
    new Error("File processing is busy. Retry the upload explicitly after another file finishes."),
  timeoutError: () => new Error("File processing timed out. Attach a smaller document."),
  workerError: () => new Error("File processing failed. Check the document and try again."),
});

// Keep coordination in Kabiro; load native conversion engines only in the owned worker.
export function processAttachment(
  data: Uint8Array,
  mediaType: string,
): Promise<ConvertedAttachment> {
  return attachmentWorker.run<
    { result?: ConvertedAttachment; error?: string },
    ConvertedAttachment
  >({ data, mediaType }, (response) => {
    if (response.result) return response.result;
    throw new Error(response.error ?? "File processing failed.");
  });
}

function activeUploadWhere(id: string, token: string, checkExpiry = true) {
  return and(
    eq(attachment.id, id),
    eq(attachment.state, "uploading"),
    eq(attachment.uploadToken, token),
    checkExpiry ? gt(attachment.uploadExpiresAt, expression`clock_timestamp()`) : undefined,
  );
}

const UPLOAD_PART_CONCURRENCY = 5;
const SWEEP_DELETE_CONCURRENCY = 6;
const attachmentStorageIdCache = new WeakMap<AttachmentDatabase, Promise<string>>();

function attachmentStorageId(database: AttachmentDatabase): Promise<string> {
  const cached = attachmentStorageIdCache.get(database);
  if (cached) return cached;
  const pending = (async () => {
    const [storage] = await database.db
      .select({ key: installationSetting.key, payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, ATTACHMENT_STORAGE_SETTING_KEY));
    if (!storage) throw new Error("Attachment storage identity is unavailable");
    return typeof storage.payload["id"] === "string" && storage.payload["id"].length > 0
      ? storage.payload["id"]
      : storage.key;
  })();
  pending.catch(() => {
    if (attachmentStorageIdCache.get(database) === pending) {
      attachmentStorageIdCache.delete(database);
    }
  });
  attachmentStorageIdCache.set(database, pending);
  return pending;
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  work: (item: T, index: number) => Promise<void>,
) {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        const item = items[index];
        if (item === undefined) break;
        await work(item, index);
      }
    }),
  );
}

function recordedManifestDiffers(
  current: { objects: StoredAttachmentObject[]; text: string },
  manifest: StoredAttachmentObject[],
  text: string,
) {
  return (
    current.objects.length > 0 &&
    (current.text !== text ||
      current.objects.length !== manifest.length ||
      !current.objects.every(
        (part, index) =>
          part.key === manifest[index]?.key &&
          part.sha256 === manifest[index]?.sha256 &&
          part.bytes === manifest[index]?.bytes &&
          part.mediaType === manifest[index]?.mediaType,
      ))
  );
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
    const db = drizzleTransaction(sql);
    const [inserted] = await db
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
    if (!inserted) {
      if (
        row.ownerId !== userID ||
        row.projectId !== input.projectId ||
        row.name !== input.name ||
        row.mediaType !== input.mediaType ||
        row.sha256 !== input.sha256 ||
        row.bytes !== input.bytes ||
        row.draftId !== (input.draftId ?? null)
      )
        throw new CommandError(
          "conflict",
          "The upload identity was reused with different content.",
        );
    }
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
  const row = await database.client.begin(async (sql) => {
    const row = await readableAttachmentIn(sql, userID, id, true);
    if (row.ownerId !== userID) throw new CommandError("not-found", "Upload not found");
    if (row.bytes !== data.byteLength || row.sha256 !== attachmentDigest(data))
      throw new CommandError(
        "conflict",
        "The upload does not match its recorded size and content hash.",
      );
    if (row.state === "ready") return row;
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
    return row;
  });
  if (row.state === "ready") return attachmentSummaryFromRow(row);
  let conversionComplete = false;
  try {
    const converted = await convert(data, row.mediaType);
    conversionComplete = true;
    const parts = [{ name: row.name, mediaType: row.mediaType, data }, ...converted.previews];
    const storageId = await attachmentStorageId(database);
    const manifest: StoredAttachmentObject[] = parts.map((part, index) => ({
      key: `kabiro-attachments/${storageId}/${id}/${index}-${attachmentDigest(part.data)}`,
      name: part.name,
      mediaType: part.mediaType,
      bytes: part.data.byteLength,
      sha256: attachmentDigest(part.data),
    }));
    const reserved =
      manifest.reduce((sum, item) => sum + item.bytes, 0) + Buffer.byteLength(converted.text);
    const storedText = await storeTextBlob("attachment-text", converted.text);
    // Pre-read any previously recorded text blob outside the PostgreSQL row lock
    // so S3 GET I/O never runs while holding FOR UPDATE on kabiro.attachment.
    let preReadRaw = row.text;
    let preReadText = row.objects.length > 0 ? await readTextBlob(row.text) : row.text;
    for (;;) {
      const retryRaw = await database.client.begin(async (sql) => {
        await projectAuthorityIn(sql, userID, row.projectId);
        const db = drizzleTransaction(sql);
        const [current] = await db
          .select({ objects: attachmentFields.objects, text: attachment.textContent })
          .from(attachment)
          .where(activeUploadWhere(id, token))
          .for("update");
        if (!current) throw new CommandError("conflict", "This upload no longer owns publication.");
        if (current.objects.length > 0 && current.text !== preReadRaw) {
          return current.text;
        }
        const currentText = current.objects.length > 0 ? preReadText : current.text;
        if (
          recordedManifestDiffers(
            { objects: current.objects, text: currentText },
            manifest,
            converted.text,
          )
        )
          throw new CommandError(
            "conflict",
            "This upload already has a different recorded processing result. Choose the file again to start a new upload; the original intent is retained.",
          );
        // Persist every key before the first external write, including previews, and refresh the upload lease.
        await db
          .update(attachment)
          .set({
            reservedBytes: reserved,
            objects: manifest,
            textContent: storedText,
            textCharacters: converted.text.length,
            uploadExpiresAt: expression`clock_timestamp()+interval '90 seconds'`,
          })
          .where(eq(attachment.id, id));
        return null;
      });
      if (retryRaw === null) break;
      preReadRaw = retryRaw;
      preReadText = await readTextBlob(retryRaw);
    }
    await runBounded(parts, UPLOAD_PART_CONCURRENCY, async (part, index) => {
      const stored = manifest[index];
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
  for (const id of attachmentIDs(content)) {
    const asset = await requireReadyProjectAttachmentIn(
      sql,
      userID,
      projectID,
      id,
      "conflict",
      "A message attachment is not ready in this Project.",
    );
    bytes += asset.bytes;
  }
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
  const asset = await database.client.begin((sql) => readableAttachmentIn(sql, userID, id));
  if (asset.state !== "ready") throw new CommandError("conflict", "The attachment is not ready.");
  const part = asset.objects[page === undefined ? 0 : page + 1];
  if (!part) throw new CommandError("not-found", "Attachment page not found");
  const bytes = await readVerifiedAttachmentBytes(objects, part);
  // Recheck after storage I/O, without holding an authority lock during it.
  await database.client.begin((sql) => readableAttachmentIn(sql, userID, id));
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
  if (asset.textCharacters !== null && offset > asset.textCharacters) {
    z.number().int().nonnegative().max(asset.textCharacters).parse(offset);
  }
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

async function readAttachmentForModel(
  database: AttachmentDatabase,
  objects: AttachmentObjects,
  userID: string,
  projectID: string,
  id: string,
  page = 0,
  offset = 0,
) {
  const asset = await database.client.begin((sql) =>
    requireReadyProjectAttachmentIn(
      sql,
      userID,
      projectID,
      id,
      "not-found",
      "Attachment is unavailable in this Project",
    ),
  );
  const content = await readAttachmentContentForModel(objects, asset, page, offset);
  await database.client.begin((sql) => readableAttachmentIn(sql, userID, id));
  return content;
}

async function sweepUnreferencedAttachments(
  database: AttachmentDatabase,
  objects: AttachmentObjects,
): Promise<boolean> {
  // Accounted bytes are released only after every recorded owned key is deleted.
  // Never expire a file referenced by a revision, chat or admitted turn.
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
  for (const candidate of candidates) {
    const row = await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [row] = await db
        .select({ objects: attachmentFields.objects })
        .from(attachment)
        .where(and(eq(attachment.id, candidate.id), ne(attachment.state, "deleted")))
        .for("update");
      const [reference] = await db
        .select({ attachmentId: attachmentReference.attachmentId })
        .from(attachmentReference)
        .where(eq(attachmentReference.attachmentId, candidate.id))
        .limit(1);
      if (!row || reference) return undefined;
      await db.update(attachment).set({ state: "deleting" }).where(eq(attachment.id, candidate.id));
      return row;
    });
    if (!row) continue;
    swept = true;
    await runBounded(row.objects, SWEEP_DELETE_CONCURRENCY, async (object) => {
      await objects.remove(object.key);
    });
    await database.db
      .update(attachment)
      .set({ state: "deleted", textContent: "", textCharacters: 0, deletedAt: expression`now()` })
      .where(and(eq(attachment.id, candidate.id), eq(attachment.state, "deleting")));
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
    begin(userID: string, raw: unknown) {
      return beginAttachmentUpload(database, limits, userID, raw);
    },
    upload(userID: string, id: string, data: Uint8Array) {
      return uploadAttachmentData(database, objects, convert, userID, id, data);
    },
    async metadata(userID: string, id: string) {
      return database.client.begin(async (sql) =>
        attachmentSummaryFromRow(await readableAttachmentIn(sql, userID, id)),
      );
    },
    read(userID: string, id: string, page?: number) {
      return readAttachmentResponse(database, objects, userID, id, page);
    },
    modelRead(userID: string, projectID: string, id: string, page = 0, offset = 0) {
      return readAttachmentForModel(database, objects, userID, projectID, id, page, offset);
    },
    modelReadAsset(asset: AttachmentRow, page = 0, offset = 0) {
      return readAttachmentContentForModel(objects, asset, page, offset);
    },
    sweep() {
      return sweepUnreferencedAttachments(database, objects);
    },
  };
}
