const SOURCE_OPERATIONS = new Set([
  "stat",
  "list",
  "read",
  "write",
  "mkdir",
  "rename",
  "delete",
  "search",
  "events",
]);

export const SOURCE_MUTATIONS = new Set(["write", "mkdir", "rename", "delete"]);

export function rejectInvalidSourceForward(
  operation: string,
  request: Request,
): Response | undefined {
  if (!SOURCE_OPERATIONS.has(operation)) return new Response(null, { status: 404 });
  const expectedMethod = operation === "events" ? "GET" : "POST";
  return request.method === expectedMethod ? undefined : new Response(null, { status: 405 });
}

export async function boundedSourceBody(
  request: Request,
  signal: AbortSignal = request.signal,
): Promise<Uint8Array<ArrayBuffer>> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  deadline.throwIfAborted();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  deadline.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      deadline.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 4 << 20) {
        void reader.cancel().catch(() => {});
        throw new Error("Source request exceeds 4 MiB");
      }
      chunks.push(chunk.value);
    }
    const content = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return content;
  } finally {
    deadline.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export function linkAbortSignal(source: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  source.addEventListener("abort", onAbort, { once: true });
  if (source.aborted) controller.abort();
  return {
    controller,
    unlink: () => source.removeEventListener("abort", onAbort),
  };
}

export function trackStreamingResponse(
  response: Response,
  controller: AbortController,
  finish: () => void,
  options?: { errorMessage?: string },
) {
  if (!response.body) {
    finish();
    return response;
  }
  const reader = response.body.getReader();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            target.close();
            finish();
          } else target.enqueue(chunk.value);
        } catch {
          if (options?.errorMessage) target.error(new Error(options.errorMessage));
          else target.close();
          finish();
        }
      },
      async cancel() {
        controller.abort();
        await reader.cancel().catch(() => {});
        finish();
      },
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
}

export type CachedSourceRead = {
  projectID: string;
  attemptID: string;
  expiresAt: number;
};

/**
 * Epoch-fenced in-memory cache for Source read routing.
 * Prevents parallel Theia stat/list/read bursts from hitting Postgres while guaranteeing
 * zero TOCTOU repopulation across access revocations.
 */
export function createSourceAccessCache(ttlMS = 5_000, maxEntries = 512) {
  const reads = new Map<string, CachedSourceRead>();
  let epoch = 0;
  const keyFor = (userID: string, workspaceID: string) => `${userID}:${workspaceID}`;

  return {
    epoch: () => epoch,
    getRead(userID: string, workspaceID: string): CachedSourceRead | undefined {
      const entry = reads.get(keyFor(userID, workspaceID));
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        reads.delete(keyFor(userID, workspaceID));
        return undefined;
      }
      return entry;
    },
    setRead(
      userID: string,
      workspaceID: string,
      target: { projectID: string; attemptID: string },
      observedEpoch: number,
    ) {
      if (epoch !== observedEpoch) return;
      if (reads.size >= maxEntries) {
        const now = Date.now();
        for (const [key, entry] of reads) {
          if (entry.expiresAt <= now) reads.delete(key);
        }
        if (reads.size >= maxEntries) {
          const oldest = reads.keys().next().value;
          if (oldest !== undefined) reads.delete(oldest);
        }
      }
      reads.set(keyFor(userID, workspaceID), {
        projectID: target.projectID,
        attemptID: target.attemptID,
        expiresAt: Date.now() + ttlMS,
      });
    },
    invalidateUser(userID: string) {
      epoch++;
      for (const key of reads.keys()) {
        if (key.startsWith(`${userID}:`)) reads.delete(key);
      }
    },
    invalidateWorkspace(workspaceID: string) {
      epoch++;
      for (const key of reads.keys()) {
        if (key.endsWith(`:${workspaceID}`)) reads.delete(key);
      }
    },
    invalidateAttempt(attemptID: string) {
      epoch++;
      for (const [key, entry] of reads) {
        if (entry.attemptID === attemptID) reads.delete(key);
      }
    },
    invalidateAll() {
      epoch++;
      reads.clear();
    },
  };
}
