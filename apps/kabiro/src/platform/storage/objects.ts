import { createHash } from "node:crypto";
import { CommandError } from "../../shared/command-error";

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

const storageError = (cause: unknown): never => {
  if (cause instanceof CommandError) throw cause;
  throw new CommandError(
    "unavailable",
    "The private file storage connection could not be confirmed.",
  );
};

export function createPrivateObjects(): PrivateObjects {
  const env = process.env;
  const [bucket, endpoint] = [env["KABIRO_OBJECT_S3_BUCKET"], env["KABIRO_OBJECT_S3_ENDPOINT"]];
  let client: InstanceType<typeof Bun.S3Client> | undefined;

  const storage = () => {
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
  };

  const put = async (key: string, data: Uint8Array, mediaType: string) => {
    await storage().file(key).write(data, { type: mediaType }).catch(storageError);
  };

  async function listPage(prefix: string, continuationToken?: string): Promise<ObjectListPage> {
    const res = await storage()
      .list({ prefix, maxKeys: 1000, ...(continuationToken ? { continuationToken } : {}) })
      .catch(storageError);
    return {
      entries: (res.contents ?? []).map((item) => {
        const parsed = item.lastModified ? new Date(item.lastModified) : undefined;
        return {
          key: item.key,
          lastModified: parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date(),
        };
      }),
      ...(res.isTruncated && res.nextContinuationToken
        ? { nextContinuationToken: res.nextContinuationToken }
        : {}),
    };
  }

  return {
    put,
    putNew: put,
    async putStream(key, body, opts) {
      const writer = storage().file(key).writer({ type: opts.mediaType });
      const reader = body.getReader();
      const onAbort = () => void reader.cancel().catch(() => {});
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      let ended = false;
      try {
        for (;;) {
          opts.signal?.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > 0) writer.write(value);
        }
        await writer.end();
        ended = true;
      } catch (cause) {
        await reader.cancel().catch(() => {});
        if (!ended) await Promise.resolve(writer.end(cause as Error)).catch(() => {});
        return storageError(cause);
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    async open(key, range) {
      try {
        const file = storage().file(key);
        if (!(await file.exists())) return new Response(null, { status: 404 });
        const source = range ? file.slice(range.start, range.end + 1) : file;
        return new Response(source.stream(), { status: range ? 206 : 200 });
      } catch (cause) {
        return storageError(cause);
      }
    },
    async read(key) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const file = storage().file(key);
        const bytes = await Promise.race([
          file.bytes(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Object storage read timed out")), 30_000);
          }),
        ]);
        if (bytes.byteLength > 125 * 1024 * 1024)
          throw new Error("Object storage read exceeded maximum allowed size");
        return bytes;
      } catch (cause) {
        return storageError(cause);
      } finally {
        clearTimeout(timer);
      }
    },
    async remove(key) {
      await storage()
        .file(key)
        .delete()
        .catch((cause) => {
          const code = (cause as { code?: string; status?: number } | undefined)?.code;
          if (code === "NoSuchKey" || code === "ERR_S3_NOT_FOUND") return;
          return storageError(cause);
        });
    },
    listPage,
    async list(prefix) {
      const results: Array<{ key: string; lastModified: Date }> = [];
      let token: string | undefined;
      for (let page = 0; page < 50; page++) {
        const cur = await listPage(prefix, token);
        results.push(...cur.entries);
        if (!cur.nextContinuationToken) break;
        token = cur.nextContinuationToken;
      }
      return results;
    },
  };
}
