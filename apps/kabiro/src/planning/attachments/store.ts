import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, asc, eq, sql as expression, getTableColumns, lt } from "drizzle-orm";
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

const metaFields = {
  id: attachment.id,
  projectId: attachment.projectId,
  ownerId: attachment.ownerId,
  shared: attachment.shared,
  name: attachment.name,
  mediaType: attachment.mediaType,
  bytes: attachment.byteLength,
  sha256: attachment.sha256,
  objects: attachment.objects,
};

export type AttachmentRow = Omit<
  typeof attachment.$inferSelect,
  "byteLength" | "textContent" | "createdAt"
> & { bytes: number; text: string };

const USER_VISIBLE_ERROR =
  /^(?:The file content|This (?:image|PDF|DOCX)|Text files|Extracted text|Image processing|File processing)/;
const localWorker = new URL("./conversion-worker.ts", import.meta.url);
const WORKER_URL =
  localWorker.protocol === "file:" && existsSync(localWorker)
    ? localWorker.href
    : pathToFileURL(resolve("apps/kabiro/dist/conversion-worker.js")).href;
const storageIdCache = new WeakMap<AttachmentDatabase, Promise<string>>();

export function configuredAttachmentLimits() {
  const read = (name: keyof typeof attachmentLimits) => {
    const env = `KABIRO_ATTACHMENT_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
    const bytes =
      process.env[env] === undefined ? attachmentLimits[name] : Number(process.env[env]);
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
  pages: Math.max(0, row.objects.length - 1),
});

async function readableAttachmentIn(
  db: DbExecutor,
  userID: string,
  id: string,
  includeText = false,
): Promise<AttachmentRow> {
  const [row] = await db
    .select(includeText ? { ...metaFields, text: attachment.textContent } : metaFields)
    .from(attachment)
    .where(eq(attachment.id, z.uuid().parse(id)));
  if (!row) throw new CommandError("not-found", "Attachment not found");
  await projectAuthorityIn(db, userID, row.projectId);
  if (row.ownerId !== userID && !row.shared)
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
  if (asset.projectId !== projectID) throw new CommandError(code, message);
  return asset;
}

let admittedUploads = 0;

export function processAttachment(
  data: Uint8Array,
  mediaType: string,
  signal?: AbortSignal,
): Promise<ConvertedAttachment> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const worker = new globalThis.Worker(WORKER_URL, { env: {}, preload: [] });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  return new Promise<ConvertedAttachment>((resolve, reject) => {
    onAbort = () => {
      worker.terminate();
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => reject(new Error("File processing timed out. Attach a smaller document.")),
      60_000,
    );
    timer.unref();
    worker.onmessage = (e: MessageEvent<{ result?: ConvertedAttachment; error?: string }>) =>
      e.data.result
        ? resolve(e.data.result)
        : reject(new Error(e.data.error ?? "File processing failed."));
    worker.onerror = () =>
      reject(new Error("File processing failed. Check the document and try again."));
    worker.postMessage({ data, mediaType });
  }).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    worker.terminate();
  });
}

function attachmentStorageId(database: AttachmentDatabase): Promise<string> {
  const hit = storageIdCache.get(database);
  if (hit) return hit;
  const pending = database.db
    .select({ key: installationSetting.key, payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, "attachment_storage"))
    .then(([s]) => {
      if (!s) throw new Error("Attachment storage identity is unavailable");
      return typeof s.payload["id"] === "string" && s.payload["id"] ? s.payload["id"] : s.key;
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
    async create(
      userID: string,
      raw: unknown,
      body: Uint8Array | (() => Promise<Uint8Array>),
    ): Promise<AttachmentSummary> {
      const parsed = attachmentInput.safeParse(raw);
      if (!parsed.success)
        throw new CommandError(
          "invalid",
          parsed.error.issues[0]?.message ?? "Invalid attachment metadata.",
        );
      const input = parsed.data;
      if (/[\\/\r\n\0]/.test(input.name))
        throw new CommandError("conflict", "Use a plain file name without path separators.");
      if (admittedUploads >= 2)
        throw new CommandError(
          "conflict",
          "File processing is busy. Retry the upload explicitly after another file finishes.",
        );
      admittedUploads++;
      let convertedDone = false;
      const uploadedKeys: string[] = [];
      try {
        await projectAuthorityIn(database.db, userID, input.projectId);
        const data = typeof body === "function" ? await body() : body;
        if (data.byteLength < 1)
          throw new CommandError("conflict", "Empty files cannot be attached.");
        if (data.byteLength > limits.fileBytes)
          throw new CommandError(
            "conflict",
            `Each file must be at most ${limits.fileBytes} bytes.`,
          );
        const id = crypto.randomUUID();
        const uploadDigest = objectDigest(data);
        const converted = await convert(data, input.mediaType);
        convertedDone = true;
        const parts = [
          { name: input.name, mediaType: input.mediaType, data },
          ...converted.previews,
        ];
        const storageId = await attachmentStorageId(database);
        const storedManifest = parts.map((p, i) => {
          const sha256 = i === 0 ? uploadDigest : objectDigest(p.data);
          return {
            key: `kabiro-attachments/${storageId}/${id}/${i}-${sha256}`,
            name: p.name,
            mediaType: p.mediaType,
            bytes: p.data.byteLength,
            sha256,
          };
        });
        await runBounded(parts, 16, async (part, i) => {
          const stored = storedManifest[i];
          if (!stored) return;
          uploadedKeys.push(stored.key);
          await objects.put(stored.key, part.data, part.mediaType);
        });
        await database.db.insert(attachment).values({
          id,
          projectId: input.projectId,
          ownerId: userID,
          name: input.name,
          mediaType: input.mediaType,
          sha256: uploadDigest,
          byteLength: data.byteLength,
          objects: storedManifest,
          textContent: converted.text,
        });
        return summaryOf({
          id,
          projectId: input.projectId,
          ownerId: userID,
          shared: false,
          name: input.name,
          mediaType: input.mediaType,
          bytes: data.byteLength,
          sha256: uploadDigest,
          objects: storedManifest,
          text: converted.text,
        });
      } catch (cause) {
        await runBounded(uploadedKeys, 16, (k) => objects.remove(k).catch(() => {}));
        if (cause instanceof CommandError) throw cause;
        const message =
          !convertedDone && cause instanceof Error && USER_VISIBLE_ERROR.test(cause.message)
            ? cause.message.slice(0, 500)
            : "File storage or processing is unavailable. Your document was not published. Retry the upload explicitly.";
        throw new CommandError("conflict", message);
      } finally {
        admittedUploads--;
      }
    },
    async read(userID: string, id: string, page?: number, ifNoneMatch?: string | null) {
      const asset = await readableAttachmentIn(database.db, userID, id);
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
        return new Response(opened.body, {
          status: 200,
          headers: { ...headers, "content-length": String(part.bytes) },
        });
      }
      const bytes = await objects.read(part.key);
      return new Response(new Uint8Array(bytes).buffer, {
        headers: { ...headers, "content-length": String(bytes.byteLength) },
      });
    },
    async modelReadAsset(asset: AttachmentRow, page = 0, offset = 0) {
      if (!Number.isInteger(page) || page < 0 || !Number.isInteger(offset) || offset < 0)
        throw new CommandError(
          "invalid",
          "Attachment page and offset must be non-negative integers",
        );
      const preview = asset.objects[page + 1];
      if (page > 0 && !preview) throw new CommandError("not-found", "Attachment page not found");
      if (offset > asset.text.length)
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
            eq(attachment.shared, false),
            lt(attachment.createdAt, expression`now()-interval '1 day'`),
          ),
        )
        .orderBy(asc(attachment.createdAt), asc(attachment.id))
        .limit(100);
      let swept = false;
      for (const c of candidates) {
        const claimed = await database.db.transaction(async (tx) => {
          const [claimed] = await tx
            .delete(attachment)
            .where(and(eq(attachment.id, c.id), eq(attachment.shared, false)))
            .returning(getTableColumns(attachment));
          return claimed;
        });
        if (!claimed) continue;
        try {
          await runBounded(claimed.objects, 16, (obj) => objects.remove(obj.key));
        } catch (cause) {
          // Preserve the manifest for the next sweep without holding a transaction over S3.
          await database.db
            .insert(attachment)
            .values(claimed)
            .catch((rollback) => {
              console.error("Attachment sweep manifest could not be restored", rollback);
            });
          throw cause;
        }
        swept = true;
      }
      return swept;
    },
  };
}
