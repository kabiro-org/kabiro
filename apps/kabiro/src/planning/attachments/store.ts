import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, asc, eq, sql as expression, inArray, lt, ne } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { attachment, installationSetting } from "#db/schema";
import {
  type AttachmentSummary,
  attachmentIDs,
  attachmentInput,
  attachmentLimits,
} from "#domain/conversation";
import { projectAuthorityIn } from "../../platform/access/authority";
import {
  createPrivateObjects,
  objectDigest,
  type PrivateObjects,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { ConvertedAttachment } from "./conversion";

type AttachmentDatabase = ReturnType<typeof createDatabase>;
type AttachmentObjects = Pick<PrivateObjects, "put" | "read" | "remove"> &
  Partial<Pick<PrivateObjects, "open">>;
type AttachmentConverter = (data: Uint8Array, mediaType: string) => Promise<ConvertedAttachment>;
type StoredAttachmentObject = (typeof attachment.$inferSelect)["objects"][number];

const metaFields = {
  id: attachment.id,
  projectId: attachment.projectId,
  ownerId: attachment.ownerId,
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
const attachmentFields = { ...metaFields, text: attachment.textContent };

export type AttachmentRow = {
  id: string;
  projectId: string;
  ownerId: string;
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

const USER_VISIBLE_ERROR =
  /^(?:The file content|This (?:image|PDF|DOCX)|Text files|Extracted text|Image processing|File processing)/;
const localWorker = new URL("./conversion-worker.ts", import.meta.url);
const WORKER_URL =
  localWorker.protocol === "file:" && existsSync(localWorker)
    ? localWorker.href
    : pathToFileURL(resolve("apps/kabiro/dist/conversion-worker.js")).href;
const activeUploads = new Set<string>();
const uploadingWhere = (id: string) =>
  and(eq(attachment.id, id), eq(attachment.state, "uploading"));
const storageIdCache = new WeakMap<AttachmentDatabase, Promise<string>>();

export function configuredAttachmentLimits() {
  const read = (name: keyof typeof attachmentLimits) => {
    const env = `KABIRO_ATTACHMENT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
    const raw = process.env[env];
    const bytes = raw === undefined ? attachmentLimits[name] : Number(raw);
    if (!Number.isSafeInteger(bytes) || bytes < 1)
      throw new Error(`${env} must be a positive safe integer number of bytes`);
    return bytes;
  };
  return { fileBytes: read("fileBytes"), messageBytes: read("messageBytes") };
}

const summaryOf = (row: AttachmentRow): AttachmentSummary => ({
  id: row.id,
  name: row.name,
  mediaType: row.mediaType,
  bytes: row.bytes,
  sha256: row.sha256,
  state: row.state,
  failure: row.failure,
  pages: Math.max(0, row.objects.length - 1),
});

async function readableAttachmentIn(
  db: DbExecutor,
  userID: string,
  id: string,
  includeText = false,
): Promise<AttachmentRow> {
  const [row] = await db
    .select(includeText ? attachmentFields : metaFields)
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
  includeText = false,
) {
  const asset = await readableAttachmentIn(db, userID, id, includeText);
  if (asset.projectId !== projectID || asset.state !== "ready")
    throw new CommandError(code, message);
  return asset;
}

const conversionGate = (() => {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (queue.length >= 8)
      throw new Error(
        "File processing is busy. Retry the upload explicitly after another file finishes.",
      );
    if (active >= 2) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await run();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
})();

export const processAttachment = (
  data: Uint8Array,
  mediaType: string,
): Promise<ConvertedAttachment> =>
  conversionGate(async () => {
    const worker = new globalThis.Worker(WORKER_URL, { env: {}, preload: [] });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<ConvertedAttachment>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("File processing timed out. Attach a smaller document.")),
          60_000,
        );
        worker.onmessage = (e: MessageEvent<{ result?: ConvertedAttachment; error?: string }>) =>
          e.data.result
            ? resolve(e.data.result)
            : reject(new Error(e.data.error ?? "File processing failed."));
        worker.onerror = () =>
          reject(new Error("File processing failed. Check the document and try again."));
        worker.postMessage({ data, mediaType });
      });
    } finally {
      clearTimeout(timer);
      worker.terminate();
    }
  });

function attachmentStorageId(database: AttachmentDatabase): Promise<string> {
  const hit = storageIdCache.get(database);
  if (hit) return hit;
  const pending = database.db
    .select({ key: installationSetting.key, payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, "attachment_storage"))
    .then(([s]) => {
      if (!s) throw new Error("Attachment storage identity is unavailable");
      return typeof s.payload["id"] === "string" && s.payload["id"].length > 0
        ? s.payload["id"]
        : s.key;
    });
  pending.catch(() => storageIdCache.get(database) === pending && storageIdCache.delete(database));
  storageIdCache.set(database, pending);
  return pending;
}

export async function assertMessageAttachmentsIn(
  db: DbExecutor,
  projectID: string,
  userID: string,
  content: string,
) {
  let bytes = 0;
  for (const id of attachmentIDs(content))
    bytes += (
      await requireReadyProjectAttachmentIn(
        db,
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

function sliceUtf16Safe(text: string, offset: number, maxChars = 16000) {
  if (offset > 0 && text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff)
    throw new CommandError(
      "conflict",
      "Use a returned nextOffset rather than splitting a Unicode character.",
    );
  let end = Math.min(text.length, offset + maxChars);
  if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff)
    end--;
  return { slice: text.slice(offset, end), nextOffset: text.length > end ? end : null };
}

export function createAttachmentStore(
  database: AttachmentDatabase,
  objects: AttachmentObjects = createPrivateObjects(),
  convert: AttachmentConverter = processAttachment,
) {
  const limits = configuredAttachmentLimits();

  return {
    limits,
    begin(userID: string, raw: unknown) {
      const input = attachmentInput.parse(raw);
      if (input.bytes > limits.fileBytes)
        throw new CommandError("conflict", `Each file must be at most ${limits.fileBytes} bytes.`);
      if (/[\\/\r\n\0]/.test(input.name))
        throw new CommandError("conflict", "Use a plain file name without path separators.");
      return database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, input.projectId);
        const [inserted] = await tx
          .insert(attachment)
          .values({
            id: input.id,
            projectId: input.projectId,
            ownerId: userID,
            name: input.name,
            mediaType: input.mediaType,
            sha256: input.sha256,
            byteLength: input.bytes,
            state: "uploading",
          })
          .onConflictDoNothing({ target: attachment.id })
          .returning({ id: attachment.id });
        const row = await readableAttachmentIn(tx, userID, input.id);
        if (
          !inserted &&
          (row.ownerId !== userID ||
            row.projectId !== input.projectId ||
            row.name !== input.name ||
            row.mediaType !== input.mediaType ||
            row.sha256 !== input.sha256 ||
            row.bytes !== input.bytes)
        )
          throw new CommandError(
            "conflict",
            "The upload identity was reused with different content.",
          );
        return summaryOf(row);
      });
    },
    async upload(userID: string, id: string, data: Uint8Array) {
      const uploadDigest = objectDigest(data);
      const row = await database.db.transaction(async (tx) => {
        const r = await readableAttachmentIn(tx, userID, id);
        if (r.ownerId !== userID) throw new CommandError("not-found", "Upload not found");
        if (r.bytes !== data.byteLength || r.sha256 !== uploadDigest)
          throw new CommandError(
            "conflict",
            "The upload does not match its recorded size and content hash.",
          );
        if (r.state === "ready") return r;
        if (activeUploads.has(id))
          throw new CommandError(
            "conflict",
            "This file is already being processed. Check its status before retrying.",
          );
        activeUploads.add(id);
        const [claimed] = await tx
          .update(attachment)
          .set({ state: "uploading", failure: null })
          .where(and(eq(attachment.id, id), inArray(attachment.state, ["uploading", "failed"])))
          .returning({ id: attachment.id });
        if (!claimed) {
          activeUploads.delete(id);
          throw new CommandError(
            "conflict",
            "This file is already being processed. Check its status before retrying.",
          );
        }
        return r;
      });
      if (row.state === "ready") return summaryOf(row);

      let convertedDone = false;
      let manifest: StoredAttachmentObject[] | undefined;
      try {
        const converted = await convert(data, row.mediaType);
        convertedDone = true;
        const parts = [{ name: row.name, mediaType: row.mediaType, data }, ...converted.previews];
        const storageId = await attachmentStorageId(database);
        manifest = parts.map((p, i) => {
          const sha256 = i === 0 ? uploadDigest : objectDigest(p.data);
          return {
            key: `kabiro-attachments/${storageId}/${id}/${i}-${sha256}`,
            name: p.name,
            mediaType: p.mediaType,
            bytes: p.data.byteLength,
            sha256,
          };
        });
        const storedManifest = manifest;
        await runBounded(parts, 16, async (part, i) => {
          const stored = storedManifest[i];
          if (stored) await objects.put(stored.key, part.data, part.mediaType);
        });
        const [published] = await database.db
          .update(attachment)
          .set({
            state: "ready",
            objects: storedManifest,
            textContent: converted.text,
            textCharacters: converted.text.length,
          })
          .where(uploadingWhere(id))
          .returning({ id: attachment.id });
        if (!published)
          throw new CommandError("conflict", "Attachment publication is no longer current.");
        return summaryOf({ ...row, state: "ready", objects: storedManifest });
      } catch (cause) {
        const message =
          cause instanceof CommandError
            ? cause.message
            : !convertedDone && cause instanceof Error && USER_VISIBLE_ERROR.test(cause.message)
              ? cause.message.slice(0, 500)
              : "File storage or processing is unavailable. Your document was not published. Retry the upload explicitly.";
        await database.db
          .update(attachment)
          .set({ state: "failed", failure: message, ...(manifest ? { objects: manifest } : {}) })
          .where(uploadingWhere(id));
        if (cause instanceof CommandError) throw cause;
        throw new CommandError("conflict", message);
      } finally {
        activeUploads.delete(id);
      }
    },
    metadata: async (userID: string, id: string) =>
      summaryOf(await readableAttachmentIn(database.db, userID, id)),
    async read(userID: string, id: string, page?: number, ifNoneMatch?: string | null) {
      const asset = await readableAttachmentIn(database.db, userID, id);
      if (asset.state !== "ready")
        throw new CommandError("conflict", "The attachment is not ready.");
      const part = asset.objects[page === undefined ? 0 : page + 1];
      if (!part) throw new CommandError("not-found", "Attachment page not found");
      const etag = `"${part.sha256}"`;
      const headers: Record<string, string> = {
        "content-type": part.mediaType,
        "content-disposition": `${part.mediaType.startsWith("image/") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(asset.name)}`,
        "cache-control": "private, max-age=31536000, immutable",
        etag,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      };
      if (
        ifNoneMatch
          ?.split(",")
          .some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === etag)
      )
        return new Response(null, { status: 304, headers });
      if (objects.open) {
        const opened = await objects.open(part.key);
        if (opened.status === 404) {
          await opened.body?.cancel();
          throw new CommandError("not-found", "Attachment object not found");
        }
        headers["content-length"] = String(part.bytes);
        return new Response(opened.body, { status: 200, headers });
      }
      const bytes = await objects.read(part.key);
      headers["content-length"] = String(bytes.byteLength);
      return new Response(new Uint8Array(bytes).buffer, { headers });
    },
    async modelReadAsset(asset: AttachmentRow, page = 0, offset = 0) {
      if (!Number.isInteger(page) || page < 0 || !Number.isInteger(offset) || offset < 0)
        throw new CommandError(
          "invalid",
          "Attachment page and offset must be non-negative integers",
        );
      const preview = asset.objects[page + 1];
      if (page > 0 && !preview) throw new CommandError("not-found", "Attachment page not found");
      if (offset > (asset.textCharacters ?? asset.text.length) || offset > asset.text.length)
        throw new CommandError("invalid", "Attachment offset exceeds text length");
      const image = preview && offset === 0 ? await objects.read(preview.key) : undefined;
      const { slice, nextOffset } = sliceUtf16Safe(asset.text, offset);
      return {
        id: asset.id,
        name: asset.name,
        sha256: asset.sha256,
        pages: asset.objects.length - 1,
        page: preview ? page : null,
        imageLabel: preview?.name ?? null,
        text: slice,
        nextOffset,
        ...(image && preview
          ? {
              image: Buffer.from(image).toString("base64"),
              mediaType: (preview.mediaType === "image/webp" ? "image/webp" : "image/jpeg") as
                | "image/jpeg"
                | "image/webp",
            }
          : {}),
      };
    },
    async sweep(): Promise<boolean> {
      const candidates = await database.db
        .select({ id: attachment.id })
        .from(attachment)
        .where(
          and(
            inArray(attachment.state, ["uploading", "failed", "ready", "deleting"]),
            eq(attachment.shared, false),
            lt(attachment.createdAt, expression`now()-interval '1 day'`),
          ),
        )
        .orderBy(asc(attachment.createdAt), asc(attachment.id))
        .limit(100);
      let swept = false;
      for (const c of candidates) {
        if (activeUploads.has(c.id)) continue;
        const [row] = await database.db
          .update(attachment)
          .set({ state: "deleting" })
          .where(
            and(
              eq(attachment.id, c.id),
              ne(attachment.state, "deleted"),
              eq(attachment.shared, false),
            ),
          )
          .returning({ objects: attachmentFields.objects });
        if (!row) continue;
        swept = true;
        await runBounded(row.objects, 16, (obj) => objects.remove(obj.key));
        await database.db
          .update(attachment)
          .set({
            state: "deleted",
            textContent: "",
            textCharacters: 0,
            deletedAt: expression`now()`,
          })
          .where(and(eq(attachment.id, c.id), eq(attachment.state, "deleting")));
      }
      return swept;
    },
  };
}
