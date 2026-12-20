import { createHash } from "node:crypto";
import { CommandError } from "../../shared/command-error";
import { readBoundedRequestBody } from "../server/http";

type ObjectListPage = {
  entries: Array<{ key: string; lastModified: Date }>;
  nextContinuationToken?: string;
};

export type PrivateObjects = {
  put(key: string, data: Uint8Array, mediaType: string): Promise<void>;
  putStream?(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { mediaType: string; contentLength?: number; signal?: AbortSignal },
  ): Promise<void>;
  putNew?(key: string, data: Uint8Array, mediaType: string): Promise<void>;
  read(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
  open(key: string, range?: { start: number; end: number }): Promise<Response>;
  list(prefix: string): Promise<Array<{ key: string; lastModified: Date }>>;
  listPage?(prefix: string, continuationToken?: string): Promise<ObjectListPage>;
};

export const objectDigest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

export const objectStorageConfigured = () =>
  Boolean(process.env["KABIRO_OBJECT_S3_BUCKET"] && process.env["KABIRO_OBJECT_S3_ENDPOINT"]);

function toUploadBody(data: Uint8Array | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (!data) return undefined;
  return data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
    ? (data as Uint8Array<ArrayBuffer>)
    : new Uint8Array(data);
}

const storageError = (cause: unknown): never => {
  if (cause instanceof CommandError) throw cause;
  throw new CommandError(
    "unavailable",
    "The private file storage connection could not be confirmed.",
  );
};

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
      const url = storage().presign(key, {
        method,
        expiresIn: 60,
        ...(mediaType ? { type: mediaType } : {}),
      });
      const body = toUploadBody(data);
      const response = await fetch(url, {
        method,
        redirect: "error",
        signal: connection?.signal ?? AbortSignal.timeout(30_000),
        ...(body ? { body } : {}),
        headers: {
          ...(mediaType ? { "content-type": mediaType } : {}),
          ...(range ? { range: `bytes=${range.start}-${range.end}` } : {}),
        },
      });
      if (!response.ok && response.status !== 404) {
        await response.body?.cancel();
        throw new CommandError(
          "unavailable",
          `Private file storage returned ${response.status}. No file was published.`,
        );
      }
      return response;
    } catch (cause) {
      return storageError(cause);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function put(key: string, data: Uint8Array, mediaType: string) {
    const response = await request(key, "PUT", data, mediaType);
    await response.body?.cancel();
    if (!response.ok) throw new CommandError("unavailable", "File write could not be confirmed");
  }

  async function putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    opts: { mediaType: string; contentLength?: number; signal?: AbortSignal },
  ) {
    try {
      if (opts.contentLength !== undefined && Number.isFinite(opts.contentLength)) {
        const url = storage().presign(key, {
          method: "PUT",
          expiresIn: 120,
          type: opts.mediaType,
        });
        const response = await fetch(url, {
          method: "PUT",
          redirect: "error",
          headers: {
            "content-type": opts.mediaType,
            "content-length": String(opts.contentLength),
          },
          body,
          signal: opts.signal ?? AbortSignal.timeout(120_000),
        });
        await response.body?.cancel();
        if (!response.ok)
          throw new CommandError("unavailable", "File write could not be confirmed");
        return;
      }
      const writer = storage().file(key).writer({ type: opts.mediaType });
      const reader = body.getReader();
      const onAbort = () => void reader.cancel().catch(() => {});
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          opts.signal?.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > 0) writer.write(value);
        }
        await writer.end();
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch (cause) {
      await body.cancel().catch(() => {});
      return storageError(cause);
    }
  }

  async function listPage(prefix: string, continuationToken?: string): Promise<ObjectListPage> {
    const response = await storage()
      .list({ prefix, maxKeys: 1000, ...(continuationToken ? { continuationToken } : {}) })
      .catch(storageError);
    return {
      entries: (response.contents ?? []).map((item) => {
        const parsed = item.lastModified ? new Date(item.lastModified) : undefined;
        return {
          key: item.key,
          lastModified: parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date(),
        };
      }),
      ...(response.isTruncated && response.nextContinuationToken
        ? { nextContinuationToken: response.nextContinuationToken }
        : {}),
    };
  }

  return {
    open: (key, range) => request(key, "GET", undefined, undefined, range, true),
    put,
    putStream,
    putNew: put,
    async read(key) {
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
    },
    async remove(key) {
      await (await request(key, "DELETE")).body?.cancel();
    },
    listPage,
    async list(prefix) {
      const results: Array<{ key: string; lastModified: Date }> = [];
      let token: string | undefined;
      for (let page = 0; page < 50; page++) {
        const current = await listPage(prefix, token);
        results.push(...current.entries);
        if (!current.nextContinuationToken) break;
        token = current.nextContinuationToken;
      }
      return results;
    },
  };
}
