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
