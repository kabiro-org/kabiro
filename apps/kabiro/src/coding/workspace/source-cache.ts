import { readBoundedRequestBody } from "../../platform/server/http";

const SOURCE_OPERATIONS = new Set([
  "stat",
  "list",
  "files",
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
  const result = await readBoundedRequestBody(request, {
    maxBytes: 4 << 20,
    timeoutMs: 10_000,
    signal,
  });
  if (result.ok) return result.bytes;
  if (result.reason === "missing") return new Uint8Array();
  if (result.reason === "too-large") throw new Error("Source request exceeds 4 MiB");
  throw new DOMException("The operation timed out.", "TimeoutError");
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
