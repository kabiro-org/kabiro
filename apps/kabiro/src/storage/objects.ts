import { createHash } from "node:crypto";
import { CommandError } from "../command-error";

export type PrivateObjects = {
  put(key: string, data: Uint8Array, mediaType: string): Promise<void>;
  read(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
  open(key: string, range?: { start: number; end: number }): Promise<Response>;
};
export function objectDigest(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export function objectStorageConfigured() {
  return Boolean(
    process.env["KABIRO_OBJECT_S3_BUCKET"] && process.env["KABIRO_OBJECT_S3_ENDPOINT"],
  );
}

function buildObjectHeaders(
  method: "GET" | "PUT" | "DELETE",
  mediaType?: string,
  range?: { start: number; end: number },
): Record<string, string> {
  return {
    ...(mediaType ? { "content-type": mediaType } : {}),
    ...(range ? { range: `bytes=${range.start}-${range.end}` } : {}),
    ...(method === "PUT" ? { "if-none-match": "*" } : {}),
  };
}

function isAcceptableObjectResponse(method: "GET" | "PUT" | "DELETE", response: Response): boolean {
  return response.ok || response.status === 404 || (method === "PUT" && response.status === 412);
}

export function createPrivateObjects(): PrivateObjects {
  const env = process.env;
  const bucket = env["KABIRO_OBJECT_S3_BUCKET"];
  const endpoint = env["KABIRO_OBJECT_S3_ENDPOINT"];
  let client: InstanceType<typeof Bun.S3Client> | undefined;
  function storage() {
    if (!bucket || !endpoint)
      throw new CommandError(
        "unavailable",
        "Kabiro file storage is unavailable. Check the installation's object storage service.",
      );
    client ??= new Bun.S3Client({
      bucket,
      endpoint,
      region: env["KABIRO_OBJECT_S3_REGION"] ?? "garage",
      ...(env["KABIRO_OBJECT_S3_ACCESS_KEY_ID"]
        ? { accessKeyId: env["KABIRO_OBJECT_S3_ACCESS_KEY_ID"] }
        : {}),
      ...(env["KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"]
        ? { secretAccessKey: env["KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"] }
        : {}),
    });
    return client;
  }
  async function request(
    key: string,
    method: "GET" | "PUT" | "DELETE",
    data?: Uint8Array,
    mediaType?: string,
    range?: { start: number; end: number },
    streaming = false,
  ) {
    const connection = streaming ? new AbortController() : undefined;
    const timer = connection ? setTimeout(() => connection.abort(), 30_000) : undefined;
    try {
      // Signed URLs remain server-local. Fetch supplies an actual cancellation
      // deadline instead of leaving a native upload alive after its authority expires.
      const url = storage().presign(key, {
        method,
        expiresIn: 60,
        ...(mediaType ? { type: mediaType } : {}),
      });
      const response = await fetch(url, {
        method,
        redirect: "error",
        signal: connection?.signal ?? AbortSignal.timeout(30_000),
        ...(data ? { body: new Uint8Array(data).buffer } : {}),
        headers: buildObjectHeaders(method, mediaType, range),
      });
      if (!isAcceptableObjectResponse(method, response)) {
        await response.body?.cancel();
        throw new CommandError(
          "unavailable",
          `Private file storage returned ${response.status}. No file was published.`,
        );
      }
      return response;
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      // Never relay SDK/network errors containing signed URLs to a browser or model.
      throw new CommandError(
        "unavailable",
        "The private file storage connection could not be confirmed.",
      );
    } finally {
      // Bound stream establishment, not a human's video playback time. Cancelling
      // the returned body still cancels the upstream read through native streams.
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  async function read(key: string, optional = false) {
    const response = await request(key, "GET");
    if (response.status === 404) {
      await response.body?.cancel();
      if (optional) return undefined;
      throw new CommandError("unavailable", "The stored file is unavailable.");
    }
    const maximum = 125 * 1024 * 1024;
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Private object body is missing");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maximum) {
          await reader.cancel();
          throw new Error("Stored object exceeds its read bound");
        }
        chunks.push(chunk.value);
      }
      return new Uint8Array(Buffer.concat(chunks));
    } catch {
      throw new CommandError(
        "unavailable",
        "The stored file could not be read within its storage bound.",
      );
    } finally {
      reader.releaseLock();
    }
  }
  return {
    open(key, range) {
      return request(key, "GET", undefined, undefined, range, true);
    },
    async put(key, data, mediaType) {
      // Callers record installation-scoped immutable file identities before I/O.
      // Reconciliation only accepts the same bytes, never a replacement identity.
      const previous = await read(key, true);
      if (previous) {
        if (objectDigest(previous) !== objectDigest(data))
          throw new Error("Stored file does not match its immutable content");
        return;
      }
      const response = await request(key, "PUT", data, mediaType);
      await response.body?.cancel();
      const observed = await read(key);
      if (observed && objectDigest(observed) !== objectDigest(data))
        throw new Error("Stored file does not match its immutable content");
      if (!response.ok && response.status !== 412)
        throw new Error("File write could not be confirmed");
    },
    async read(key) {
      const data = await read(key);
      if (!data) throw new CommandError("not-found", "The retained file is unavailable.");
      return data;
    },
    async remove(key) {
      const response = await request(key, "DELETE");
      await response.body?.cancel();
    },
  };
}

export type BlobRef = {
  $blob: "s3";
  key: string;
  sha256: string;
  bytes: number;
  encoding: "gzip";
};

const TEXT_BLOB_PREFIX = "s3blob:v1:";
const DEFAULT_BLOB_THRESHOLD = 512;

export function isBlobRef(value: unknown): value is BlobRef {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["$blob"] === "s3" &&
    typeof (value as Record<string, unknown>)["key"] === "string" &&
    typeof (value as Record<string, unknown>)["sha256"] === "string" &&
    typeof (value as Record<string, unknown>)["bytes"] === "number" &&
    (value as Record<string, unknown>)["encoding"] === "gzip"
  );
}

async function putCompressedBlob(
  namespace: string,
  raw: Uint8Array<ArrayBuffer>,
  objects: PrivateObjects,
): Promise<BlobRef> {
  const compressed = new Uint8Array(Bun.gzipSync(raw));
  const sha256 = objectDigest(compressed);
  const key = `kabiro-blobs/v1/${namespace}/${sha256}.gz`;
  await objects.put(key, compressed, "application/gzip");
  return { $blob: "s3", key, sha256, bytes: compressed.byteLength, encoding: "gzip" };
}

async function readCompressedBlob(ref: BlobRef, objects: PrivateObjects): Promise<Uint8Array> {
  const compressed = new Uint8Array(await objects.read(ref.key));
  if (compressed.byteLength !== ref.bytes || objectDigest(compressed) !== ref.sha256)
    throw new CommandError("unavailable", "The stored blob failed integrity verification.");
  return Bun.gunzipSync(compressed);
}

export async function storeTextBlob(
  namespace: string,
  text: string,
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<string> {
  if (!text || text.startsWith(TEXT_BLOB_PREFIX)) return text;
  const raw = new TextEncoder().encode(text);
  const threshold = options?.minBytes ?? DEFAULT_BLOB_THRESHOLD;
  if (raw.byteLength < threshold) return text;
  const objects = options?.objects ?? (objectStorageConfigured() ? createPrivateObjects() : null);
  if (!objects) return text;
  const ref = await putCompressedBlob(namespace, raw, objects);
  return `${TEXT_BLOB_PREFIX}${JSON.stringify(ref)}`;
}

export async function readTextBlob(
  stored: string,
  options?: { objects?: PrivateObjects },
): Promise<string> {
  if (!stored.startsWith(TEXT_BLOB_PREFIX)) return stored;
  const parsed: unknown = JSON.parse(stored.slice(TEXT_BLOB_PREFIX.length));
  if (!isBlobRef(parsed))
    throw new CommandError("unavailable", "The stored blob reference is invalid.");
  const objects = options?.objects ?? createPrivateObjects();
  return new TextDecoder().decode(await readCompressedBlob(parsed, objects));
}

export async function storeJsonBlob<T>(
  namespace: string,
  value: T,
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<BlobRef | T> {
  if (isBlobRef(value)) return value;
  const raw = new TextEncoder().encode(JSON.stringify(value));
  const threshold = options?.minBytes ?? DEFAULT_BLOB_THRESHOLD;
  if (raw.byteLength < threshold) return value;
  const objects = options?.objects ?? (objectStorageConfigured() ? createPrivateObjects() : null);
  if (!objects) return value;
  return putCompressedBlob(namespace, raw, objects);
}

export async function readJsonBlob<T>(
  stored: BlobRef | T,
  options?: { objects?: PrivateObjects },
): Promise<T> {
  if (!isBlobRef(stored)) return stored;
  const objects = options?.objects ?? createPrivateObjects();
  return JSON.parse(new TextDecoder().decode(await readCompressedBlob(stored, objects))) as T;
}
