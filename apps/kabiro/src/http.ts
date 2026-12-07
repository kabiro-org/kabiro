// Keep Bun's ordinary 128 MiB HTTP ingress ceiling explicit. Individual
// protocols can be narrower; a multimodal model history is not a text paste.
export const maximumHTTPRequestBytes = 128 * 1024 * 1024;

export function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, headers ? { status, headers } : { status });
}

export type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: "missing" | "too-large" | "timeout" };

export async function readBoundedRequestBody(
  request: Request,
  options: { readonly maxBytes: number; readonly timeoutMs?: number },
): Promise<BoundedBodyResult> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    return { ok: false, reason: "too-large" };
  }
  const reader = request.body?.getReader();
  if (!reader) return { ok: false, reason: "missing" };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timeout");
  const deadline =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => {
            void reader.cancel().catch(() => {});
            resolve(timedOut);
          }, options.timeoutMs);
        })
      : undefined;
  try {
    for (;;) {
      const next = deadline ? await Promise.race([reader.read(), deadline]) : await reader.read();
      if (next === timedOut) return { ok: false, reason: "timeout" };
      if (next.done) break;
      total += next.value.byteLength;
      if (total > options.maxBytes) return { ok: false, reason: "too-large" };
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

export type BoundedJSONResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string };

export async function readBoundedJSON(
  request: Request,
  options: { readonly maxBytes: number; readonly timeoutMs?: number },
): Promise<BoundedJSONResult> {
  const body = await readBoundedRequestBody(request, options);
  if (!body.ok) {
    if (body.reason === "too-large")
      return { ok: false, status: 413, error: "Request body is too large." };
    if (body.reason === "timeout")
      return { ok: false, status: 408, error: "Request body timed out." };
    return { ok: false, status: 400, error: "Request body is required." };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(body.bytes)) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request body." };
  }
}

export function sameKabiroOrigin(request: Request, kabiroOrigin?: string) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const actual = new URL(origin);
    const expected = new URL(
      kabiroOrigin ?? process.env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000",
    );
    if (actual.origin === expected.origin) return true;
    const loopback = (host: string) => host === "localhost" || host === "127.0.0.1";
    return (
      process.env["NODE_ENV"] !== "production" &&
      actual.protocol === expected.protocol &&
      actual.port === expected.port &&
      loopback(actual.hostname) &&
      loopback(expected.hostname)
    );
  } catch {
    return false;
  }
}
