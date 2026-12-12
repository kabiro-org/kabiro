import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { CommandError } from "../../shared/command-error";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const MAX_BLOB_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;

type ObjectListPage = {
  entries: Array<{ key: string; lastModified: Date }>;
  nextContinuationToken?: string;
};

export type PrivateObjects = {
  put(key: string, data: Uint8Array, mediaType: string): Promise<void>;
  putNew?(key: string, data: Uint8Array, mediaType: string): Promise<void>;
  read(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
  open(key: string, range?: { start: number; end: number }): Promise<Response>;
  list(prefix: string): Promise<Array<{ key: string; lastModified: Date }>>;
  listPage?(prefix: string, continuationToken?: string): Promise<ObjectListPage>;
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

function parseLastModified(raw: string | undefined): Date {
  if (!raw) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

async function listObjectPage(
  client: InstanceType<typeof Bun.S3Client>,
  prefix: string,
  continuationToken?: string,
) {
  try {
    return await client.list({
      prefix,
      maxKeys: 1000,
      ...(continuationToken ? { continuationToken } : {}),
    });
  } catch (cause) {
    if (cause instanceof CommandError) throw cause;
    throw new CommandError(
      "unavailable",
      "The private file storage connection could not be confirmed.",
    );
  }
}

function isAcceptableObjectResponse(method: "GET" | "PUT" | "DELETE", response: Response): boolean {
  return response.ok || response.status === 404 || (method === "PUT" && response.status === 412);
}

type S3ClientConfig = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

const S3_CLIENT_CACHE_MAX = 16;
const s3ClientCache = new Map<string, InstanceType<typeof Bun.S3Client>>();

export function resolveS3Client(config: S3ClientConfig): InstanceType<typeof Bun.S3Client> {
  const signature = JSON.stringify([
    config.endpoint,
    config.bucket,
    config.accessKeyId ?? "",
    config.secretAccessKey ?? "",
    config.region,
  ]);
  const cached = s3ClientCache.get(signature);
  if (cached) {
    s3ClientCache.delete(signature);
    s3ClientCache.set(signature, cached);
    return cached;
  }
  const client = new Bun.S3Client({
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: config.region,
    ...(config.accessKeyId ? { accessKeyId: config.accessKeyId } : {}),
    ...(config.secretAccessKey ? { secretAccessKey: config.secretAccessKey } : {}),
  });
  if (s3ClientCache.size >= S3_CLIENT_CACHE_MAX) {
    const oldestKey = s3ClientCache.keys().next().value;
    if (oldestKey !== undefined) s3ClientCache.delete(oldestKey);
  }
  s3ClientCache.set(signature, client);
  return client;
}

type CachedBlobEntry =
  | { kind: "text"; value: string; bytes: number }
  | { kind: "binary"; value: Uint8Array; bytes: number };

export type BlobLruCache = {
  get(key: string): CachedBlobEntry | undefined;
  set(key: string, entry: CachedBlobEntry): void;
  readonly size: number;
  readonly bytes: number;
};

const DEFAULT_BLOB_CACHE_MAX_ENTRIES = 256;
const DEFAULT_BLOB_CACHE_MAX_BYTES = 32 * 1024 * 1024;

export function createBlobLruCache(
  limits: { maxEntries?: number; maxBytes?: number } = {},
): BlobLruCache {
  const maxEntries = limits.maxEntries ?? DEFAULT_BLOB_CACHE_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? DEFAULT_BLOB_CACHE_MAX_BYTES;
  const entries = new Map<string, CachedBlobEntry>();
  let totalBytes = 0;

  function remove(key: string) {
    const existing = entries.get(key);
    if (!existing) return;
    entries.delete(key);
    totalBytes -= existing.bytes;
  }

  return {
    get(key) {
      const existing = entries.get(key);
      if (!existing) return undefined;
      entries.delete(key);
      entries.set(key, existing);
      return existing;
    },
    set(key, entry) {
      if (maxEntries <= 0 || maxBytes <= 0 || entry.bytes > maxBytes) return;
      if (entries.has(key)) remove(key);
      while (
        entries.size > 0 &&
        (entries.size >= maxEntries || totalBytes + entry.bytes > maxBytes)
      ) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        remove(oldestKey);
      }
      entries.set(key, entry);
      totalBytes += entry.bytes;
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return totalBytes;
    },
  };
}

const defaultBlobCache = createBlobLruCache();
const objectScopeKeys = new WeakMap<PrivateObjects, string>();
let customObjectScopeCounter = 0;

function resolveBlobScopeKey(objects: PrivateObjects): string {
  const existing = objectScopeKeys.get(objects);
  if (existing !== undefined) return existing;
  const created = `custom:${++customObjectScopeCounter}`;
  objectScopeKeys.set(objects, created);
  return created;
}

export function createPrivateObjects(): PrivateObjects {
  const env = process.env;
  const bucket = env["KABIRO_OBJECT_S3_BUCKET"];
  const endpoint = env["KABIRO_OBJECT_S3_ENDPOINT"];
  function storage() {
    if (!bucket || !endpoint)
      throw new CommandError(
        "unavailable",
        "Kabiro file storage is unavailable. Check the installation's object storage service.",
      );
    return resolveS3Client({
      endpoint,
      bucket,
      region: env["KABIRO_OBJECT_S3_REGION"] ?? "garage",
      ...(env["KABIRO_OBJECT_S3_ACCESS_KEY_ID"]
        ? { accessKeyId: env["KABIRO_OBJECT_S3_ACCESS_KEY_ID"] }
        : {}),
      ...(env["KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"]
        ? { secretAccessKey: env["KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"] }
        : {}),
    });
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
  const instance: PrivateObjects = {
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
    async putNew(key, data, mediaType) {
      // Fresh UUID keys never collide with existing objects; issue a single
      // conditional PUT without wasting a guaranteed-404 pre-read GET.
      const response = await request(key, "PUT", data, mediaType);
      await response.body?.cancel();
      if (!response.ok) throw new Error("File write could not be confirmed");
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
    async listPage(prefix, continuationToken) {
      const response = await listObjectPage(storage(), prefix, continuationToken);
      const entries = (response.contents ?? []).map((item) => ({
        key: item.key,
        lastModified: parseLastModified(item.lastModified),
      }));
      return {
        entries,
        ...(response.isTruncated && response.nextContinuationToken
          ? { nextContinuationToken: response.nextContinuationToken }
          : {}),
      };
    },
    async list(prefix) {
      const results: Array<{ key: string; lastModified: Date }> = [];
      let continuationToken: string | undefined;
      for (let page = 0; page < 50; page++) {
        const response = await listObjectPage(storage(), prefix, continuationToken);
        for (const item of response.contents ?? []) {
          results.push({ key: item.key, lastModified: parseLastModified(item.lastModified) });
        }
        if (!response.isTruncated || !response.nextContinuationToken) break;
        continuationToken = response.nextContinuationToken;
      }
      return results;
    },
  };
  objectScopeKeys.set(instance, `${endpoint ?? ""}|${bucket ?? ""}`);
  return instance;
}

export type BlobRef = {
  $blob: "s3";
  key: string;
  sha256: string;
  bytes: number;
  encoding: "gzip";
};

const TEXT_BLOB_PREFIX = "s3blob:v1:";
const TEXT_BLOB_ESCAPE = "s3esc:v1:";
const BINARY_BLOB_MAGIC = Buffer.from("KABIRO_S3BLOB_V1:");
const DEFAULT_BLOB_THRESHOLD = 512;
const DEFAULT_BINARY_BLOB_THRESHOLD = 4096;

export function escapeInlineTextBlob(text: string): string {
  if (text.startsWith(TEXT_BLOB_PREFIX) || text.startsWith(TEXT_BLOB_ESCAPE)) {
    return `${TEXT_BLOB_ESCAPE}${text}`;
  }
  return text;
}

function hasBinaryBlobMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < BINARY_BLOB_MAGIC.byteLength) return false;
  for (let i = 0; i < BINARY_BLOB_MAGIC.byteLength; i++) {
    if (bytes[i] !== BINARY_BLOB_MAGIC[i]) return false;
  }
  return true;
}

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
  const compressed = new Uint8Array(await gzipAsync(raw));
  const sha256 = objectDigest(compressed);
  // Unique UUID prefix ensures a new write never reuses a >24h key eligible for GC deletion.
  const key = `kabiro-blobs/v1/${namespace}/${crypto.randomUUID()}-${sha256.slice(0, 16)}.gz`;
  if (objects.putNew) {
    await objects.putNew(key, compressed, "application/gzip");
  } else {
    await objects.put(key, compressed, "application/gzip");
  }
  return { $blob: "s3", key, sha256, bytes: compressed.byteLength, encoding: "gzip" };
}

async function readCompressedBlob(ref: BlobRef, objects: PrivateObjects): Promise<Uint8Array> {
  const compressed = new Uint8Array(await objects.read(ref.key));
  if (compressed.byteLength !== ref.bytes || objectDigest(compressed) !== ref.sha256)
    throw new CommandError("unavailable", "The stored blob failed integrity verification.");
  return new Uint8Array(
    await gunzipAsync(compressed, { maxOutputLength: MAX_BLOB_UNCOMPRESSED_BYTES }),
  );
}

async function readDecodedTextBlob(
  ref: BlobRef,
  objects: PrivateObjects,
  cache: BlobLruCache = defaultBlobCache,
): Promise<string> {
  const key = `${resolveBlobScopeKey(objects)}|${ref.key}|${ref.sha256}|${ref.bytes}`;
  const cached = cache.get(key);
  if (cached?.kind === "text") return cached.value;
  const raw = await readCompressedBlob(ref, objects);
  const text = new TextDecoder().decode(raw);
  cache.set(key, { kind: "text", value: text, bytes: raw.byteLength });
  return text;
}

async function readCachedBinaryBlob(
  ref: BlobRef,
  objects: PrivateObjects,
  cache: BlobLruCache = defaultBlobCache,
): Promise<Uint8Array> {
  const key = `${resolveBlobScopeKey(objects)}|${ref.key}|${ref.sha256}|${ref.bytes}|binary`;
  const cached = cache.get(key);
  if (cached?.kind === "binary") return cached.value.slice();
  const raw = await readCompressedBlob(ref, objects);
  cache.set(key, { kind: "binary", value: raw.slice(), bytes: raw.byteLength });
  return raw;
}

export async function storeTextBlob(
  namespace: string,
  text: string,
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<string> {
  if (!text) return text;
  const raw = new TextEncoder().encode(text);
  const threshold = options?.minBytes ?? DEFAULT_BLOB_THRESHOLD;
  if (raw.byteLength < threshold) return escapeInlineTextBlob(text);
  const objects = options?.objects ?? (objectStorageConfigured() ? createPrivateObjects() : null);
  if (!objects) return escapeInlineTextBlob(text);
  const ref = await putCompressedBlob(namespace, raw, objects);
  return `${TEXT_BLOB_PREFIX}${JSON.stringify(ref)}`;
}

export async function readTextBlob(
  stored: string,
  options?: { objects?: PrivateObjects; cache?: BlobLruCache },
): Promise<string> {
  if (stored.startsWith(TEXT_BLOB_ESCAPE)) return stored.slice(TEXT_BLOB_ESCAPE.length);
  if (!stored.startsWith(TEXT_BLOB_PREFIX)) return stored;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored.slice(TEXT_BLOB_PREFIX.length));
  } catch {
    throw new CommandError("unavailable", "The stored blob reference is invalid.");
  }
  if (!isBlobRef(parsed))
    throw new CommandError("unavailable", "The stored blob reference is invalid.");
  const objects = options?.objects ?? createPrivateObjects();
  return readDecodedTextBlob(parsed, objects, options?.cache);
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
  options?: { objects?: PrivateObjects; cache?: BlobLruCache },
): Promise<T> {
  if (!isBlobRef(stored)) return stored;
  const objects = options?.objects ?? createPrivateObjects();
  return JSON.parse(await readDecodedTextBlob(stored, objects, options?.cache)) as T;
}

export async function storeBinaryBlob(
  namespace: string,
  data: Uint8Array,
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<Uint8Array> {
  if (data.byteLength === 0 || hasBinaryBlobMagic(data)) return data;
  const threshold = options?.minBytes ?? DEFAULT_BINARY_BLOB_THRESHOLD;
  if (data.byteLength < threshold) return data;
  const objects = options?.objects ?? (objectStorageConfigured() ? createPrivateObjects() : null);
  if (!objects) return data;
  const raw: Uint8Array<ArrayBuffer> = new Uint8Array(data);
  const ref = await putCompressedBlob(namespace, raw, objects);
  const payload = new TextEncoder().encode(JSON.stringify(ref));
  const sentinel = new Uint8Array(BINARY_BLOB_MAGIC.byteLength + payload.byteLength);
  sentinel.set(BINARY_BLOB_MAGIC, 0);
  sentinel.set(payload, BINARY_BLOB_MAGIC.byteLength);
  return sentinel;
}

export async function readBinaryBlob(
  stored: Uint8Array,
  options?: { objects?: PrivateObjects; cache?: BlobLruCache },
): Promise<Uint8Array> {
  if (!hasBinaryBlobMagic(stored)) return stored;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(stored.subarray(BINARY_BLOB_MAGIC.byteLength)));
  } catch {
    throw new CommandError("unavailable", "The stored blob reference is invalid.");
  }
  if (!isBlobRef(parsed))
    throw new CommandError("unavailable", "The stored blob reference is invalid.");
  const objects = options?.objects ?? createPrivateObjects();
  return readCachedBinaryBlob(parsed, objects, options?.cache);
}
