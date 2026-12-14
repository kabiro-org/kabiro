import { z } from "zod";
import { SystemContractError } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { isolatedRuntimeOrigin, runtimeAppOriginRoute } from "../../shared/runtime-origins";
import { logFailure } from "./failure-log";

// Keep Bun's ordinary 128 MiB HTTP ingress ceiling explicit. Individual
// protocols can be narrower; a multimodal model history is not a text paste.
export const maximumHTTPRequestBytes = 128 * 1024 * 1024;

export function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, headers ? { status, headers } : { status });
}

export type ClassifiedCommandFailure = {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
};

export function classifyCommandFailure(cause: unknown): ClassifiedCommandFailure | undefined {
  if (cause instanceof CommandError)
    return { status: cause.status, message: cause.message, code: cause.code };
  if (cause instanceof z.ZodError)
    return { status: 400, message: "Invalid command. Check the entered values." };
  if (cause instanceof SystemContractError) return { status: 422, message: cause.message };
  return undefined;
}

export function protocolFailure(
  request: Request,
  cause: unknown,
  onUnclassified?: (request: Request, cause: unknown) => Response | undefined,
): Response {
  const classified = classifyCommandFailure(cause);
  if (classified && classified.status !== 422) {
    return json(
      classified.code
        ? { error: classified.message, code: classified.code }
        : { error: classified.message },
      classified.status,
    );
  }
  const custom = onUnclassified?.(request, cause);
  if (custom) return custom;
  if (!request.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError"))
    logFailure(`${request.method} ${new URL(request.url).pathname}`, cause);
  if (classified) return json({ error: classified.message }, classified.status);
  return json({ error: "Kabiro command failed" }, 500);
}

export type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: "missing" | "too-large" | "timeout" };

export async function readBoundedRequestBody(
  request: Pick<Request, "headers" | "body">,
  options: { readonly maxBytes: number; readonly timeoutMs?: number },
): Promise<BoundedBodyResult> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    await request.body?.cancel().catch(() => {});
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
  request: Pick<Request, "headers" | "body">,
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

export function maintenanceUnavailableResponse() {
  return json(
    {
      error: "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
    },
    503,
    { "retry-after": "30" },
  );
}

export function requireKabiroOrigin(
  request: Request,
  kabiroOrigin?: string,
  error = "Kabiro command origin is invalid",
): Response | undefined {
  return sameKabiroOrigin(request, kabiroOrigin) ? undefined : json({ error }, 403);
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

// TLS ends at the operator's Ingress. Restore only the configured public
// identities from its preserved Host, never a caller's forwarded headers.
// Internal Services and unrelated listeners retain their actual transport URL.
export function kabiroRequestURL(request: Request, kabiroOrigin?: string) {
  const received = new URL(request.url);
  if (!kabiroOrigin) return received;
  const configured = new URL(kabiroOrigin);
  if (
    !["http:", "https:"].includes(configured.protocol) ||
    configured.username ||
    configured.password ||
    configured.pathname !== "/" ||
    configured.search ||
    configured.hash
  )
    throw new Error("Kabiro public URL must be an HTTP(S) origin");
  if (received.protocol !== "http:" || configured.protocol !== "https:") return received;
  const publicURL = new URL(received);
  publicURL.protocol = configured.protocol;
  if (publicURL.host === configured.host) return publicURL;
  const runtimeSuffix = new URL(isolatedRuntimeOrigin(configured.origin, "request")).hostname.slice(
    "request".length,
  );
  const label = publicURL.hostname.slice(0, -runtimeSuffix.length);
  if (
    publicURL.port === configured.port &&
    publicURL.hostname.endsWith(runtimeSuffix) &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  )
    return publicURL;
  return received;
}

// An isolated App hostname owns its entire origin. Root-relative pages,
// framework commands, assets and sockets must never reach Kabiro's document
// or Server Function handler. The existing authenticated runtime protocol
// still owns admission and forwarding after this URL normalization.
export function runtimeAppRequest(request: Request, kabiroOrigin: string) {
  const url = kabiroRequestURL(request, kabiroOrigin);
  const app = runtimeAppOriginRoute(kabiroOrigin, url);
  if (!app) return request;
  const prefix = `/runtime/${app.attemptID}/preview/${app.channel}`;
  const existing =
    url.pathname === prefix ||
    url.pathname.startsWith(`${prefix}/`) ||
    (app.channel === "app" && url.pathname.startsWith(`/runtime/${app.attemptID}/app/`));
  if (!existing) url.pathname = `${prefix}${url.pathname}`;
  return new Request(url, request);
}
