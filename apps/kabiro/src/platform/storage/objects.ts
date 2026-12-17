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

function parseLastModified(raw: string | undefined): Date {
  if (!raw) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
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
    if (!client) {
      client = new Bun.S3Client({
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
    }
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
      const response = await fetch(url, {
        method,
        redirect: "error",
        signal: connection?.signal ?? AbortSignal.timeout(30_000),
        ...(data ? { body: new Uint8Array(data).buffer } : {}),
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
      if (cause instanceof CommandError) throw cause;
      throw new CommandError(
        "unavailable",
        "The private file storage connection could not be confirmed.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function put(key: string, data: Uint8Array, mediaType: string) {
    const response = await request(key, "PUT", data, mediaType);
    await response.body?.cancel();
    if (!response.ok) throw new Error("File write could not be confirmed");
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
    let response: Awaited<ReturnType<InstanceType<typeof Bun.S3Client>["list"]>>;
    try {
      response = await storage().list({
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
    return {
      entries: (response.contents ?? []).map((item) => ({
        key: item.key,
        lastModified: parseLastModified(item.lastModified),
      })),
      ...(response.isTruncated && response.nextContinuationToken
        ? { nextContinuationToken: response.nextContinuationToken }
        : {}),
    };
  }

  return {
    open: (key, range) => request(key, "GET", undefined, undefined, range, true),
    put,
    putNew: put,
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
}
