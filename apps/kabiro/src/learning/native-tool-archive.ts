import type { PrivateObjects } from "../storage/objects";

export const archiveLimits = {
  bytes: 2 * 1024 ** 2,
  chunks: 2,
  manifestBytes: 64 * 1024,
  deadlineMS: 5_000,
};

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export class ArchiveReadLimit extends Error {
  constructor(readonly reason: "archive-size-limit" | "archive-time-limit") {
    super(reason);
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  void reader.cancel().catch(() => {});
}

async function awaitWithinDeadline<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) throw new ArchiveReadLimit("archive-time-limit");
  return new Promise<T>((resolve, reject) => {
    const expired = () => reject(new ArchiveReadLimit("archive-time-limit"));
    signal.addEventListener("abort", expired, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", expired);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", expired);
        reject(cause);
      },
    );
  });
}

async function openArchiveStream(
  objects: PrivateObjects,
  key: string,
  signal: AbortSignal,
  maximum: number,
): Promise<ReadableStream<Uint8Array>> {
  // Stream rather than calling read(), whose storage bound is 125 MiB.
  // The adapter bounds connection establishment at 30s and has no caller
  // abort input. Cancel late headers immediately after our deadline; never
  // continue downloading or begin another object after that deadline.
  const opened = objects.open(key).then((response) => {
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw new ArchiveReadLimit("archive-time-limit");
    }
    return response;
  });
  const response = await awaitWithinDeadline(signal, opened);
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maximum) {
    void response.body?.cancel().catch(() => {});
    throw new ArchiveReadLimit("archive-size-limit");
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Saved archive object is unavailable");
  }
  return response.body;
}

async function readStreamWithinLimit(
  body: ReadableStream<Uint8Array>,
  readers: Set<ReadableStreamDefaultReader<Uint8Array>>,
  signal: AbortSignal,
  maximum: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  readers.add(reader);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await awaitWithinDeadline(signal, reader.read());
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new ArchiveReadLimit("archive-size-limit");
      chunks.push(chunk.value);
    }
  } finally {
    readers.delete(reader);
    cancelReader(reader);
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function assertManifestWithinLimits(bytes: Uint8Array) {
  const value = asRecord(JSON.parse(new TextDecoder().decode(bytes)));
  const exceedsBytes = typeof value["bytes"] === "number" && value["bytes"] > archiveLimits.bytes;
  const exceedsChunks =
    Array.isArray(value["chunks"]) && value["chunks"].length > archiveLimits.chunks;
  if (exceedsBytes || exceedsChunks) throw new ArchiveReadLimit("archive-size-limit");
}

export function boundedArchiveObjects(objects: PrivateObjects) {
  const abort = new AbortController();
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  abort.signal.addEventListener("abort", () => {
    for (const reader of readers) cancelReader(reader);
  });
  const timer = setTimeout(() => abort.abort(), archiveLimits.deadlineMS);
  let reads = 0;
  let payloadBytes = 0;
  return {
    close() {
      clearTimeout(timer);
      abort.abort();
    },
    objects: {
      ...objects,
      async read(key: string) {
        if (abort.signal.aborted) throw new ArchiveReadLimit("archive-time-limit");
        const manifest = ++reads === 1;
        if (reads > archiveLimits.chunks + 1) throw new ArchiveReadLimit("archive-size-limit");
        const maximum = manifest
          ? archiveLimits.manifestBytes
          : Math.min(1024 ** 2, archiveLimits.bytes - payloadBytes);
        const body = await openArchiveStream(objects, key, abort.signal, maximum);
        const bytes = await readStreamWithinLimit(body, readers, abort.signal, maximum);
        if (manifest) assertManifestWithinLimits(bytes);
        else payloadBytes += bytes.byteLength;
        return bytes;
      },
    },
  };
}
