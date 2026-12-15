import { createHash } from "node:crypto";
import { CommandError } from "../../shared/command-error";
import { readBoundedRequestBody } from "../server/http";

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

function resolveS3Client(config: S3ClientConfig): InstanceType<typeof Bun.S3Client> {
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
  async function read(key: string) {
    const response = await request(key, "GET");
    if (response.status === 404) {
      await response.body?.cancel();
      throw new CommandError("unavailable", "The stored file is unavailable.");
    }
    const result = await readBoundedRequestBody(response, { maxBytes: 125 * 1024 * 1024 });
    if (!result.ok)
      throw new CommandError(
        "unavailable",
        "The stored file could not be read within its storage bound.",
      );
    return result.bytes;
  }
  async function listPage(prefix: string, continuationToken?: string): Promise<ObjectListPage> {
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
  }
  const instance: PrivateObjects = {
    open(key, range) {
      return request(key, "GET", undefined, undefined, range, true);
    },
    async put(key, data, mediaType) {
      // Callers record installation-scoped immutable file identities before I/O.
      // Conditional PUT (If-None-Match: *) creates new objects in one round-trip;
      // on 412 precondition failed, verify the existing object has identical bytes.
      const response = await request(key, "PUT", data, mediaType);
      await response.body?.cancel();
      if (response.ok) return;
      if (response.status === 412) {
        const existing = await read(key);
        if (objectDigest(existing) !== objectDigest(data))
          throw new Error("Stored file does not match its immutable content");
        return;
      }
      throw new Error("File write could not be confirmed");
    },
    async putNew(key, data, mediaType) {
      // Fresh UUID keys never collide with existing objects; issue a single
      // conditional PUT without wasting a guaranteed-404 pre-read GET.
      const response = await request(key, "PUT", data, mediaType);
      await response.body?.cancel();
      if (!response.ok) throw new Error("File write could not be confirmed");
    },
    read,
    async remove(key) {
      const response = await request(key, "DELETE");
      await response.body?.cancel();
    },
    listPage,
    async list(prefix) {
      const results: Array<{ key: string; lastModified: Date }> = [];
      let continuationToken: string | undefined;
      for (let page = 0; page < 50; page++) {
        const current = await listPage(prefix, continuationToken);
        results.push(...current.entries);
        if (!current.nextContinuationToken) break;
        continuationToken = current.nextContinuationToken;
      }
      return results;
    },
  };
  return instance;
}
